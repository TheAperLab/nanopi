import { describe, expect, it } from "vitest";
import {
	fenceFor,
	formatContextItem,
	hasTerminalMention,
	normalizeContextItem,
	promptWithContext,
	stripTerminalMention,
	tailOf,
} from "@/lib/context";
import { isEmbedded, requestHostTerminals, toTerminalContextItem } from "@/lib/host-bridge";
import { setLocale } from "@/lib/i18n";

setLocale("en");

describe("context formatting", () => {
	it("keeps the newest 8000 characters of terminal output", () => {
		const tail = tailOf("a".repeat(100) + "b".repeat(20), 30);
		expect(tail.truncated).toBe(true);
		expect(tail.text).toBe(`${"a".repeat(10)}${"b".repeat(20)}`);
		expect(tailOf("short", 30)).toEqual({ text: "short", truncated: false });
	});

	it("picks a fence longer than any backtick run in the code", () => {
		expect(fenceFor("plain code")).toBe("````");
		expect(fenceFor("code with ```` fence")).toBe("`````");
	});

	it("quotes a selection with its file and line range", () => {
		const prompt = promptWithContext("Explain this", [
			{
				id: "1",
				kind: "selection",
				path: "src/a.ts",
				startLine: 4,
				endLine: 6,
				language: "typescript",
				text: "const x = 1;",
			},
		]);
		expect(prompt.startsWith("Explain this")).toBe(true);
		expect(prompt).toContain("Selected code (src/a.ts:4-6)");
		expect(prompt).toContain("````typescript\nconst x = 1;\n````");
	});

	it("includes comment instruction and code", () => {
		const text = formatContextItem({
			id: "1",
			kind: "comment",
			path: "src/a.ts",
			startLine: 7,
			endLine: 7,
			text: "if (x) return;",
			comment: "Handle the empty case",
		});
		expect(text).toContain("Code comment (src/a.ts:7)");
		expect(text).toContain("Instruction: Handle the empty case");
		expect(text).toContain("if (x) return;");
	});

	it("carries terminal metadata and output", () => {
		const item = normalizeContextItem({
			kind: "terminal",
			name: "zsh",
			cwd: "/work/repo",
			command: "pnpm test",
			exitCode: 1,
			output: "failed",
		});
		expect(item?.kind).toBe("terminal");
		if (!item) return;
		const text = formatContextItem(item);
		expect(text).toContain("Terminal output (zsh)");
		expect(text).toContain("Working directory: /work/repo");
		expect(text).toContain("Last command: pnpm test");
		expect(text).toContain("exit code: 1");
		expect(text).toContain("failed");
	});

	it("rejects malformed host items", () => {
		expect(normalizeContextItem(null)).toBeUndefined();
		expect(normalizeContextItem({ kind: "selection", path: "a" })).toBeUndefined();
		expect(normalizeContextItem({ kind: "terminal", name: 4 })).toBeUndefined();
	});

	it("detects and strips @terminal mentions only as a standalone token", () => {
		expect(hasTerminalMention("why did @terminal fail?")).toBe(true);
		expect(hasTerminalMention("mail me at a@terminal.dev")).toBe(false);
		expect(stripTerminalMention("why did @terminal fail?")).toBe("why did fail?");
	});

	it("keeps the editor bridge idle in a standalone webui page", async () => {
		expect(isEmbedded()).toBe(false);
		await expect(requestHostTerminals()).resolves.toEqual([]);
	});

	it("builds a tail-limited terminal context item", () => {
		const item = toTerminalContextItem({
			id: "t1",
			name: "zsh",
			cwd: "/repo",
			command: "pnpm test",
			exitCode: 2,
			output: "x".repeat(9000),
			active: true,
		});
		expect(item.kind).toBe("terminal");
		if (item.kind !== "terminal") return;
		expect(item.output).toHaveLength(8000);
		expect(item.truncated).toBe(true);
		expect(item.exitCode).toBe(2);
	});
});
