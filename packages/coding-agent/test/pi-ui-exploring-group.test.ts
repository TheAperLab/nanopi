import { describe, expect, test } from "vitest";
import type { CustomMessage } from "../src/core/messages.ts";
import type { Theme } from "../src/modes/interactive/theme/theme.ts";
import {
	EXPLORING_MESSAGE_TYPE,
	exploringHeader,
	exploringHistoryRenderer,
	exploringRows,
	installExploringBlock,
} from "../src/modules/pi-ui/src/subagent-widget.ts";
import { exploreCallFor, exploringCalls } from "../src/modules/pi-ui/src/tools.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

/** Plain theme: no ANSI wrapping, so the output is the visible text. */
const theme = {
	getFgAnsi: () => "",
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

describe("pi-ui exploring group", () => {
	test("header reads Exploring while open, Explored once settled", () => {
		expect(stripAnsi(exploringHeader(theme, true))).toBe("• Exploring");
		expect(stripAnsi(exploringHeader(theme, false))).toBe("• Explored");
	});

	test("renders nothing without actions, so no empty group is left behind", () => {
		expect(exploringRows([], theme, 80)).toEqual([]);
	});

	test("groups consecutive reads and mirrors Codex's action vocabulary", () => {
		const rows = exploringRows(
			[
				exploreCallFor("read", "AGENTS.md"),
				exploreCallFor("read", "README.md"),
				exploreCallFor("grep", "spawnJob in src"),
				exploreCallFor("ls", "packages"),
			],
			theme,
			80,
		).map(stripAnsi);
		expect(rows).toEqual([
			"• Exploring",
			"  └ Read AGENTS.md, README.md",
			"    Search spawnJob in src",
			"    List packages",
		]);
	});

	test("a subagent contributes the tool calls its child made", () => {
		const calls = exploringCalls(
			{
				content: [],
				details: {
					results: [
						{
							messages: [
								{
									content: [
										{ type: "toolCall", name: "read", arguments: { path: "src/index.ts" } },
										{ type: "toolCall", name: "grep", arguments: { pattern: "spawn" } },
									],
								},
							],
						},
					],
				},
			} as never,
			false,
		);
		expect(calls).toEqual([
			{ action: "Read", detail: "src/index.ts" },
			{ action: "Search", detail: "spawn" },
		]);
	});

	test("finished exploration calls produce no next-turn replay rows", () => {
		// Regression for #931: `deliverAs: "nextTurn"` replayed finished exploration at
		// the start of the next prompt, so these rows landed between the user's new
		// message and the agent's answer — the purple `List /tmp` lines. Inline tool
		// rows drawn at call time are the only transcript record now.
		const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
		const delivered: unknown[] = [];
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
				handlers[event] = handler;
				return () => {};
			},
			sendMessage: (message: unknown, options: unknown) => {
				delivered.push({ message, options });
			},
		};
		installExploringBlock(pi as never);
		const ctx = { ui: { theme } } as never;
		const toolResult = (toolName: string, input: Record<string, unknown>, isError = false) => ({
			toolName,
			input,
			content: [],
			details: undefined,
			isError,
		});

		// No exploration tool registers a tool_result replay handler any more.
		expect(handlers.tool_result).toBeUndefined();
		for (const [name, input] of [
			["read", { path: "src/index.ts" }],
			["read", { file_path: "SKILL.md" }],
			["ls", { path: "/tmp" }],
			["grep", { pattern: "spawn", path: "src" }],
		] as const) {
			handlers.tool_result?.(toolResult(name, input), ctx);
		}
		expect(delivered).toEqual([]);
	});

	test("history rows render as flat rows, not the labeled [pi-ui-exploring] panel", () => {
		const row = stripAnsi(exploringRows([exploreCallFor("read", "AGENTS.md")], theme, 80)[1] ?? "");
		const message: CustomMessage = {
			role: "custom",
			customType: EXPLORING_MESSAGE_TYPE,
			content: row,
			display: true,
			timestamp: 0,
		};
		const component = exploringHistoryRenderer(message, { expanded: false, outputPad: 1 }, theme);
		const lines = (component?.render(60) ?? []).map((line) => stripAnsi(line).trimEnd());
		// One flat row at the transcript's outputPad: no box, no `[pi-ui-exploring]`
		// label, no extra blank line around it.
		expect(lines).toEqual([` ${row}`]);
	});
});
