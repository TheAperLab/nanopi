import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS, visibleWidth } from "@nanopi/pi-tui";
import { afterEach, describe, expect, test } from "vitest";
import type { Theme } from "../src/modes/interactive/theme/theme.ts";
import {
	createSubagentViewerBridge,
	detailLines,
	SubagentReportComponent,
	SubagentViewerComponent,
	viewEntries,
} from "../src/modules/pi-ui/src/subagent-viewer.ts";
import type { SubagentViewContent, SubagentViewEntry } from "../src/modules/shared-channels.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

const jobs: SubagentViewEntry[] = [
	{
		id: "sa-1",
		status: "completed",
		elapsed: "201s",
		scope: "Audit commits",
		detail: "cwd /workspace · tools read · attempt 1",
		report: "Result: found 3 issues",
		prompt: "GOAL: Audit commits\nCONTEXT: Inspect all three commits.",
		toolUses: 3,
		tokens: 2400,
	},
	{
		id: "sa-2",
		status: "running",
		elapsed: "183s",
		scope: "Search tasks",
		detail: "cwd /workspace · tools read · attempt 1",
		report: "",
		toolUses: 1,
		recentActivities: ["read src/tasks.ts"],
	},
];

const originalKeys = getKeybindings();
afterEach(() => setKeybindings(originalKeys));

function text(component: SubagentViewerComponent | SubagentReportComponent, width = 100): string {
	return component.render(width).map(stripAnsi).join("\n");
}

describe("pi-ui subagent viewer", () => {
	test("validates display snapshots, including optional progress fields", () => {
		const content: SubagentViewContent = { label: "subagent views", kind: "view", jobs };
		expect(viewEntries(content)).toEqual(jobs);
		for (const invalid of [
			{ id: "x" },
			{ ...jobs[0], tokens: -1 },
			{ ...jobs[0], toolUses: Number.NaN },
			{ ...jobs[0], recentActivities: [7] },
		]) {
			expect(viewEntries({ ...content, jobs: [invalid] })).toEqual([]);
		}
		expect(viewEntries(undefined)).toEqual([]);
	});

	test("renders a single-column background-task list instead of a command center", () => {
		const viewer = new SubagentViewerComponent(jobs, { theme, onClose: () => undefined });
		const rendered = text(viewer);
		expect(rendered).toContain("Background tasks");
		expect(rendered).toContain("Local agents (2)");
		expect(rendered).toContain("› ● Agent (Search tasks)");
		expect(rendered).toContain("✓ Agent (Audit commits)");
		expect(rendered).toContain("3 tool uses · 2.4k tokens");
		expect(rendered).not.toContain("Agent command center");
		expect(rendered).not.toContain("Prompt");
		expect(viewer.selected).toBe(1);
	});

	test("opens progress, full prompt and result in the same overlay, with Escape returning to the list", () => {
		let closed = false;
		const viewer = new SubagentViewerComponent(jobs, {
			theme,
			onClose: () => {
				closed = true;
			},
		});
		viewer.handleInput("\x1b[A");
		viewer.handleInput("\r");
		expect(text(viewer)).toContain("Agent › Audit commits");
		expect(text(viewer)).toContain("CONTEXT: Inspect all three commits.");
		expect(text(viewer)).toContain("found 3 issues");
		viewer.handleInput("\x1b");
		expect(text(viewer)).toContain("Background tasks");
		expect(viewer.selected).toBe(0);
		expect(closed).toBe(false);
		viewer.handleInput("\x1b[B");
		viewer.handleInput("\r");
		expect(text(viewer)).toContain("Progress");
		expect(text(viewer)).toContain("› read src/tasks.ts");
		viewer.handleInput("\x1b");
		viewer.handleInput("\x1b");
		expect(closed).toBe(true);
	});

	test("keeps the selected id and an open detail view up to date", () => {
		let paints = 0;
		const viewer = new SubagentViewerComponent(jobs, {
			theme,
			onClose: () => undefined,
			invalidate: () => {
				paints++;
			},
		});
		viewer.handleInput("\r");
		viewer.updateJobs([
			{ ...jobs[1]!, status: "completed", elapsed: "190s", report: "Search finished", tokens: 900 },
			jobs[0]!,
		]);
		expect(viewer.selectedJob?.id).toBe("sa-2");
		expect(text(viewer)).toContain("✓ Done · 190s");
		expect(text(viewer)).toContain("Search finished");
		expect(paints).toBeGreaterThan(0);
	});

	test.each([1, 2, 12, 40, 80, 120])("bounds list and detail rows at width %i, including CJK and ANSI", (width) => {
		const international = {
			...jobs[0]!,
			scope: "检查子代理任务界面".repeat(8),
			prompt: "全文提示词\n".repeat(10),
			report: `\x1b[31m${"完整报告末尾".repeat(50)}\x1b[0m`,
		};
		const viewer = new SubagentViewerComponent([international], { theme, onClose: () => undefined });
		viewer.setHeight(12);
		const list = viewer.render(width);
		viewer.handleInput("\r");
		const detail = viewer.render(width);
		for (const rows of [list, detail]) {
			expect(rows.length).toBeLessThanOrEqual(12);
			expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true);
		}
	});

	test("wraps full report lines and pages to the end without losing the tail", () => {
		const report =
			Array.from({ length: 50 }, (_, i) => `line-${i} ${"long-report ".repeat(4)}`).join("\n") +
			"\nFINAL-CONCLUSION";
		const component = new SubagentReportComponent({ ...jobs[0]!, report }, theme, () => undefined);
		component.setHeight(12);
		component.handleInput("\x1b[6~");
		expect(text(component, 40)).not.toContain("Prompt");
		component.handleInput("\x1b[F");
		expect(text(component, 40)).toContain("FINAL-CONCLUSION");
		component.handleInput("\x1b[H");
		expect(text(component, 40)).toContain("Prompt");
		const wrapped = detailLines({ ...jobs[0]!, report: `${"x".repeat(120)} end` }, theme, 24, 40);
		expect(wrapped.join("\n")).toContain("end");
		expect(wrapped.every((line) => visibleWidth(line) <= 24)).toBe(true);
	});

	test("scrolls a long task list and maps mouse rows to the visible page", () => {
		const many = Array.from({ length: 20 }, (_, i) => ({ ...jobs[0]!, id: `sa-${i + 1}`, scope: `Task ${i + 1}` }));
		const viewer = new SubagentViewerComponent(many, { theme, onClose: () => undefined });
		viewer.setHeight(12);
		expect(text(viewer)).toContain("Task 20");
		viewer.handleMouse({ type: "click", y: 4 } as never);
		expect(viewer.selected).toBe(17);
		viewer.handleInput("\x1b[5~");
		expect(viewer.selected).toBe(14);
		viewer.setHeight(8);
		expect(viewer.render(40).length).toBeLessThanOrEqual(8);
	});

	test("shows empty, queued and failed states without inventing counters", () => {
		expect(text(new SubagentViewerComponent([], { theme, onClose: () => undefined }))).toContain(
			"No subagents in this session.",
		);
		const queued = { ...jobs[1]!, status: "queued", toolUses: undefined, recentActivities: [] };
		expect(detailLines(queued, theme, 80, 30).join("\n")).toContain("Waiting for dependencies");
		const failed = { ...jobs[0]!, status: "failed", report: "child failed with exit 1" };
		expect(text(new SubagentReportComponent(failed, theme, () => undefined))).toContain("child failed with exit 1");
		expect(text(new SubagentViewerComponent([queued], { theme, onClose: () => undefined }))).not.toContain(
			"0 tokens",
		);
	});

	test("navigation and hints follow configured keybindings", () => {
		setKeybindings(
			new KeybindingsManager(TUI_KEYBINDINGS, {
				"tui.select.up": "k",
				"tui.select.down": "j",
				"tui.select.confirm": "v",
				"tui.select.cancel": "q",
			}),
		);
		const viewer = new SubagentViewerComponent(jobs, { theme, onClose: () => undefined });
		viewer.handleInput("k");
		expect(viewer.selected).toBe(0);
		expect(text(viewer)).toContain("k/j select · v view · q close");
		viewer.handleInput("v");
		expect(text(viewer)).toContain("Agent › Audit commits");
		viewer.handleInput("q");
		expect(text(viewer)).toContain("Background tasks");
	});

	test("bridge preserves drafts, opens once, updates the overlay and unsubscribes", () => {
		setKeybindings(originalKeys);
		let editor = "draft";
		let listener: ((value: readonly SubagentViewEntry[]) => void) | undefined;
		let overlay: SubagentViewerComponent | undefined;
		let opens = 0;
		let closes = 0;
		let unsubscribed = false;
		const bridge = createSubagentViewerBridge({
			theme,
			onClose: () => undefined,
			getEditorText: () => editor,
			subscribe: (receive) => {
				listener = receive;
				receive(jobs);
				return () => {
					unsubscribed = true;
				};
			},
			open: (factory) => {
				opens++;
				overlay = factory(() => {
					closes++;
				}, 24);
			},
		});
		const editorContext = { isEditorFocused: () => true };
		expect(bridge.onInput("\x1b[B", editorContext)).toBeUndefined();
		expect(editor).toBe("draft");
		editor = "";
		expect(bridge.onInput("\x1b[B", editorContext)).toEqual({ consume: true });
		bridge.open();
		expect(opens).toBe(1);
		overlay!.handleInput("\r");
		listener!([{ ...jobs[1]!, status: "completed", report: "Live result" }]);
		expect(text(overlay!)).toContain("Live result");
		overlay!.handleInput("\x1b");
		expect(closes).toBe(0);
		overlay!.handleInput("\x1b");
		expect(closes).toBe(1);
		bridge.open();
		expect(opens).toBe(2);
		bridge.dispose();
		expect(unsubscribed).toBe(true);
	});

	test("bridge leaves Down alone when there are no jobs and respects remapped editor navigation", () => {
		setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.editor.cursorDown": "ctrl+n" }));
		let receive: ((value: readonly SubagentViewEntry[]) => void) | undefined;
		const bridge = createSubagentViewerBridge({
			theme,
			onClose: () => undefined,
			getEditorText: () => "",
			subscribe: (listener) => {
				receive = listener;
				return () => undefined;
			},
			open: () => undefined,
		});
		const context = { isEditorFocused: () => true };
		expect(bridge.onInput("\x0e", context)).toBeUndefined();
		receive!(jobs);
		expect(bridge.onInput("\x1b[B", context)).toBeUndefined();
		expect(bridge.onInput("\x0e", context)).toEqual({ consume: true });
		bridge.dispose();
	});

	test("bridge leaves Down to a focused dialog over an empty editor", () => {
		setKeybindings(originalKeys);
		let receive: ((value: readonly SubagentViewEntry[]) => void) | undefined;
		let opens = 0;
		const bridge = createSubagentViewerBridge({
			theme,
			onClose: () => undefined,
			getEditorText: () => "",
			subscribe: (listener) => {
				receive = listener;
				return () => undefined;
			},
			open: () => {
				opens++;
			},
		});
		receive!(jobs);
		const dialogContext = { isEditorFocused: () => false };
		expect(bridge.onInput("\x1b[B", dialogContext)).toBeUndefined();
		expect(opens).toBe(0);
		const editorContext = { isEditorFocused: () => true };
		expect(bridge.onInput("\x1b[B", editorContext)).toEqual({ consume: true });
		expect(opens).toBe(1);
		bridge.dispose();
	});
});
