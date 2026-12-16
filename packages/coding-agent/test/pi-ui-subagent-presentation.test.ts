import { tmpdir } from "node:os";
import { visibleWidth } from "@nanopi/pi-tui";
import { describe, expect, test } from "vitest";
import { loadModules } from "../src/core/modules/registry.ts";
import type { ToolRowRenderContext } from "../src/core/modules/types.ts";
import { WidgetChannelHost } from "../src/core/modules/widget-channels.ts";
import type { Theme } from "../src/modes/interactive/theme/theme.ts";
import { statusColor, subagentProgressRows } from "../src/modules/pi-ui/src/subagent-presentation.ts";
import { skinSubagentWidget } from "../src/modules/pi-ui/src/subagent-widget.ts";
import { installExternalToolRenderers } from "../src/modules/pi-ui/src/tools.ts";
import { SUBAGENT_CHANNEL, type SubagentViewEntry } from "../src/modules/shared-channels.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createTestUiContext } from "./suite/harness.ts";

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
const job: SubagentViewEntry = {
	id: "sa-1",
	status: "running",
	elapsed: "28s",
	scope: "Audit rendering",
	detail: "cwd /repo",
	report: "",
	toolUses: 3,
	tokens: 1200,
	recentActivities: ["read src/index.ts"],
};

describe("subagent presentation", () => {
	test("renders agent branches, real counters and latest activity rather than Search rows", () => {
		const rows = subagentProgressRows(
			[
				job,
				{
					...job,
					id: "sa-2",
					scope: "Inspect tests",
					status: "queued",
					toolUses: undefined,
					tokens: undefined,
					recentActivities: undefined,
				},
			],
			theme,
			120,
		).join("\n");
		expect(rows).toContain("● Running 1 agent… · 1 waiting");
		expect(rows).toContain("├─ Agent (Audit rendering) · sa-1 · 28s · 3 tool uses · 1.2k tokens");
		expect(rows).toContain("│  ⎿  read src/index.ts");
		expect(rows).toContain("└─ Agent (Inspect tests)");
		expect(rows).toContain("Waiting for dependencies");
		expect(rows).toContain("/subagents");
		expect(rows).not.toContain("Exploring");
		expect(rows).not.toContain("Search Audit");
		expect(rows).not.toContain("0 tokens");
	});

	test.each([1, 2, 12, 40, 80, 120])("bounds progress rows at %i columns", (width) => {
		const rows = subagentProgressRows(
			[{ ...job, scope: "检查运行样式".repeat(30), recentActivities: ["read 任务文件".repeat(40)] }],
			theme,
			width,
		);
		expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true);
	});

	test("keeps narrow-screen counters and the viewer hint readable", () => {
		const rows = subagentProgressRows([job], theme, 40).join("\n");
		expect(rows).toContain("3 tools · 1.2k tok");
		expect(rows).toContain("↓ to view · /subagents");
		expect(subagentProgressRows([{ ...job, toolUses: 1 }], theme, 40).join("\n")).toContain("1 tool · 1.2k tok");
	});

	test("compresses progress in short terminals and points to jobs that do not fit", () => {
		const many = Array.from({ length: 4 }, (_, index) => ({ ...job, id: `sa-${index + 1}` }));
		const rows = subagentProgressRows(many, theme, 100, 6);
		expect(rows).toHaveLength(6);
		for (const pending of many) expect(rows.join("\n")).toContain(pending.id);
		expect(rows.join("\n")).not.toContain("⎿");
		const tiny = subagentProgressRows(many, theme, 100, 3);
		expect(tiny).toHaveLength(3);
		expect(tiny.join("\n")).toContain("+3 more");
	});

	test("handles no jobs, initialization and all status colours", () => {
		expect(subagentProgressRows([], theme, 80)).toEqual([]);
		expect(subagentProgressRows([{ ...job, recentActivities: [] }], theme, 120).join("\n")).toContain("Initializing");
		expect(statusColor("running")).toBe("accent");
		expect(statusColor("completed")).toBe("success");
		expect(statusColor("queued")).toBe("muted");
		for (const state of ["failed", "killed", "timeout", "blocked", "interrupted"])
			expect(statusColor(state)).toBe("error");
	});

	test("skins the typed channel without parsing coloured text or registering twice", () => {
		const writes: unknown[] = [];
		const base = createTestUiContext({
			setWidget: (_key, content) => {
				writes.push(content);
			},
		});
		const host = new WidgetChannelHost();
		host.bind(base);
		const ui = host.forContext(base);
		skinSubagentWidget(ui);
		skinSubagentWidget(ui);
		ui.channel(SUBAGENT_CHANNEL).update({ label: "subagent jobs", kind: "jobs", jobs: [job] });
		const factory = writes.at(-1) as (tui: unknown, theme: Theme) => { render(width: number): string[] };
		expect(
			factory({ terminal: { rows: 24 } }, theme)
				.render(120)
				.join("\n"),
		).toContain("Agent (Audit rendering)");
		ui.channel(SUBAGENT_CHANNEL).update(undefined);
		expect(writes.at(-1)).toBeUndefined();
	});

	test("spawn previews stay visible and completed calls keep a compact status with expandable output", async () => {
		const loaded = await loadModules(
			[{ name: "subagent-rows-test", factory: (pi) => installExternalToolRenderers(pi) }],
			tmpdir(),
		);
		const renderers = loaded.modules[0]!.toolRowRenderers![0]!("subagent", () => undefined)!;
		let hidden = false;
		const context = {
			isPartial: false,
			isError: false,
			state: {},
			hide: () => {
				hidden = true;
			},
		} as unknown as ToolRowRenderContext;
		const call = renderers.renderCall!({ action: "spawn", description: "Audit rendering" }, theme, context);
		expect(call.render(100).map(stripAnsi).join("\n")).toContain("Agent (Audit rendering)");
		expect(hidden).toBe(false);
		const result = {
			content: [
				{
					type: "text" as const,
					text: "subagent sa-1: running (cwd: /repo, tools: read).\nFull diagnostic output",
				},
			],
			details: {},
		};
		const collapsed = renderers.renderResult!(result, { isPartial: false, expanded: false }, theme, context);
		expect(collapsed.render(100).join("\n")).toContain("⎿  Running · sa-1");
		expect(collapsed.render(100).join("\n")).not.toContain("Full diagnostic");
		const expanded = renderers.renderResult!(result, { isPartial: false, expanded: true }, theme, context);
		expect(expanded.render(100).join("\n")).toContain("Full diagnostic output");
		const error = renderers.renderResult!(
			{ content: [{ type: "text", text: "spawn requires 'task'" }], details: {} },
			{ isPartial: false, expanded: false },
			theme,
			context,
		);
		expect(error.render(100).join("\n")).toContain("spawn requires 'task'");
	});
});
