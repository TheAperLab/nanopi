import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { ModuleApi, ModuleToolContext, ToolDefinition } from "../../../src/core/modules/types.ts";
import { WidgetChannelHost } from "../../../src/core/modules/widget-channels.ts";
import subagentMini from "../../../src/modules/pi-subagent-mini/src/index.ts";
import {
	SUBAGENT_CHANNEL,
	SUBAGENT_VIEW_CHANNEL,
	type SubagentViewEntry,
} from "../../../src/modules/shared-channels.ts";
import { createHarness, createTestUiContext } from "../harness.ts";

describe("subagent display snapshots", () => {
	test("observes a fake child's progress and clears live jobs without changing its report", async () => {
		const childDir = mkdtempSync(join(tmpdir(), "nanopi-subagent-display-"));
		const childPath = join(childDir, "child.cjs");
		writeFileSync(
			childPath,
			`
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "src/index.ts" } });
emit({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [], usage: { input: 20, output: 5, cacheRead: 30, cacheWrite: 10 } } });
setTimeout(() => {
  emit({ type: "message_end", message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: "Original child report" }], usage: { input: 4, output: 6 } } });
}, 1400);
`,
		);
		let tool: ToolDefinition<never, unknown, never> | undefined;
		const harness = await createHarness({
			modules: [
				{
					name: "pi-subagent-mini",
					factory: (pi: ModuleApi) => {
						const register = pi.registerTool.bind(pi);
						pi.registerTool = (definition) => {
							if (definition.name === "subagent")
								tool = definition as unknown as ToolDefinition<never, unknown, never>;
							register(definition);
						};
						subagentMini(pi);
					},
				},
			],
		});
		const liveWrites: unknown[] = [];
		const base = createTestUiContext({
			setWidget: (key, content) => {
				if (key === "channel:subagent") liveWrites.push(content);
			},
		});
		const host = new WidgetChannelHost();
		host.bind(base);
		const snapshots: Array<readonly SubagentViewEntry[]> = [];
		host.context(SUBAGENT_VIEW_CHANNEL).transform((content) => {
			snapshots.push(content.jobs);
			return undefined;
		});
		host.context(SUBAGENT_CHANNEL).transform((content) => ({ lines: content.jobs.map((job) => job.id) }));
		const ctx = {
			cwd: harness.tempDir,
			ui: host.forContext(base),
			model: harness.getModel(),
			sessionManager: harness.sessionManager,
			getAgentDir: () => join(harness.tempDir, "agent"),
			resolveHostEntry: () => ({ cmd: process.execPath, args: [childPath] }),
		} as unknown as ModuleToolContext;
		try {
			expect(tool).toBeDefined();
			await tool!.execute(
				"spawn",
				{
					action: "spawn",
					task: "GOAL: Inspect source\nCONTEXT: Keep the full brief.",
					description: "Inspect source",
					tools: "read",
				} as never,
				undefined,
				undefined,
				ctx,
			);
			await tool!.execute("wait", { action: "wait", jobId: "sa-1", waitSec: 5 } as never, undefined, undefined, ctx);
			const running = snapshots.flat().find((job) => job.status === "running" && job.toolUses === 1);
			expect(running).toMatchObject({
				scope: "Inspect source",
				toolUses: 1,
				tokens: 65,
				recentActivities: ["read src/index.ts"],
			});
			expect(running?.prompt).toContain("CONTEXT: Keep the full brief.");
			const completed = snapshots.at(-1)?.[0];
			expect(completed).toMatchObject({
				status: "completed",
				report: "Original child report",
				toolUses: 1,
				tokens: 15,
			});
			expect(liveWrites.at(-1)).toBeUndefined();
			const archived = harness.sessionManager
				.getEntries()
				.findLast((entry) => entry.type === "custom" && entry.customType === "subagent-job");
			expect(archived).toMatchObject({ data: { report: "Original child report", usage: { input: 4, output: 6 } } });
		} finally {
			harness.cleanup();
			rmSync(childDir, { recursive: true, force: true });
		}
	});
});
