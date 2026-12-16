import { describe, expect, test } from "vitest";
import { observeSubagentProgress, type SubagentProgress } from "../src/modules/pi-subagent-mini/src/progress.ts";

function empty(): SubagentProgress {
	return { toolUses: 0, recentActivities: [] };
}

describe("subagent display progress", () => {
	test("counts tool starts once and retains only three recent readable activities", () => {
		const progress = empty();
		for (let i = 0; i < 4; i++) {
			observeSubagentProgress(progress, {
				type: "tool_execution_start",
				toolName: "read",
				args: { path: `src/${i}.ts` },
			});
			observeSubagentProgress(progress, { type: "tool_execution_end", toolName: "read" });
		}
		expect(progress.toolUses).toBe(4);
		expect(progress.recentActivities).toEqual(["read src/1.ts", "read src/2.ts", "read src/3.ts"]);
		expect(progress.tokens).toBeUndefined();
	});

	test("observes paths, shell commands, searches and unnamed arguments without dumping JSON", () => {
		const progress = empty();
		observeSubagentProgress(progress, {
			type: "tool_execution_start",
			toolName: "bash",
			args: { command: "pnpm\n run check" },
		});
		observeSubagentProgress(progress, { type: "tool_execution_start", toolName: "grep", args: { pattern: "spawn" } });
		observeSubagentProgress(progress, { type: "tool_execution_start", toolName: "custom", args: null });
		expect(progress.recentActivities).toEqual(["bash pnpm run check", "grep spawn", "custom"]);
	});

	test("uses latest input/cache plus accumulated output, not tool-result usage", () => {
		const progress = empty();
		observeSubagentProgress(progress, {
			type: "message_end",
			message: { role: "assistant", usage: { input: 20, output: 5, cacheRead: 30, cacheWrite: 10 } },
		});
		observeSubagentProgress(progress, {
			type: "message_end",
			message: { role: "assistant", usage: { input: 4, output: 6 } },
		});
		observeSubagentProgress(progress, {
			type: "message_end",
			message: { role: "toolResult", usage: { input: 100 } },
		});
		expect(progress.tokens).toBe(15);
	});

	test("ignores unknown and malformed input instead of changing job outcome or inventing usage", () => {
		const progress = empty();
		for (const event of [
			undefined,
			null,
			1,
			[],
			{},
			{ type: "tool_execution_start", toolName: 3 },
			{ type: "message_end", message: null },
			{ type: "message_end", message: { role: "assistant", usage: { input: Number.NaN, output: -1 } } },
		]) {
			expect(() => observeSubagentProgress(progress, event)).not.toThrow();
		}
		expect(progress).toEqual(empty());
	});
});
