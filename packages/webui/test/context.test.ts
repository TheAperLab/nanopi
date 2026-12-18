import { describe, expect, it, vi } from "vitest";
import {
	fenceFor,
	formatContextItem,
	hasTerminalMention,
	normalizeContextItem,
	promptWithContext,
	stripTerminalMention,
	tailOf,
} from "@/lib/context";
import { prepareEditorPrompt, receiveEditorContext } from "@/lib/editor-plugin-client";
import { type HostPayload, isEmbedded, postToHost, requestHostTerminals, toTerminalContextItem } from "@/lib/host-bridge";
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

	// PR #84: mention removal must preserve whitespace in code and documents.
	it("keeps indentation and repeated spaces outside the mention", () => {
		const code = "    if ready:\n\t  print('a  b')\n";
		expect(stripTerminalMention(`${code}@terminal`)).toBe(code);
	});

	// PR #84: terminal mentions in quoted files are literal.
	it("keeps attachment text literal in an editor draft", () => {
		const text = "    print('a  b')\n@terminal";
		expect(prepareEditorPrompt("Explain this", [{ kind: "text", name: "note.txt", text }], [], true)).toContain(text);
	});

	it("requires a selected terminal snapshot in the editor and leaves a standalone mention literal", () => {
		const draft = "Explain @terminal";
		const snapshot = normalizeContextItem(toTerminalContextItem({ id: "t1", name: "zsh", output: "chosen output" }));
		if (!snapshot) throw new Error("invalid terminal fixture");
		expect(prepareEditorPrompt(draft, [], [], true)).toBeUndefined();
		expect(prepareEditorPrompt(draft, [], [], false)).toBe(draft);
		expect(prepareEditorPrompt(stripTerminalMention(draft), [], [snapshot], true)).toContain("chosen output");
	});

	// PR #84: a late or replayed annotation may only be acknowledged for its original draft.
	it("binds context delivery and acknowledgement to the receiving draft", () => {
		const payload: HostPayload = {
			type: "nanopi:add-context",
			requestId: "request",
			draftId: "original",
			item: { kind: "comment", path: "note.txt", startLine: 1, endLine: 1, text: "sample", comment: "review" },
		};
		const received = new Map<string, string>();
		expect(receiveEditorContext(payload, "next", received)).toMatchObject({ accepted: false, item: undefined });
		expect(receiveEditorContext(payload, "original", received)).toMatchObject({
			accepted: true, item: { kind: "comment", comment: "review" },
		});
		expect(receiveEditorContext(payload, "next", received)).toMatchObject({ accepted: true, item: undefined });
		expect(receiveEditorContext({ ...payload, draftId: "next" }, "next", received)).toMatchObject({
			accepted: false, item: undefined,
		});
	});

	it("keeps the editor bridge idle in a standalone webui page", async () => {
		expect(isEmbedded()).toBe(false);
		await expect(requestHostTerminals()).resolves.toEqual([]);
	});

	// PR #84: session and request IDs go only to the exact editor origin.
	it("restricts editor messages to a recognized parent origin", () => {
		const parent = { postMessage: vi.fn() };
		const location = { ancestorOrigins: ["https://example.com"] };
		vi.stubGlobal("window", { parent, location });
		vi.stubGlobal("document", { referrer: "" });
		try {
			expect(postToHost({ type: "nanopi:open-diff" })).toBe(false);
			expect(parent.postMessage).not.toHaveBeenCalled();
			location.ancestorOrigins = ["https://editor.vscode-cdn.net"];
			expect(postToHost({ type: "nanopi:open-diff" })).toBe(true);
			expect(parent.postMessage).toHaveBeenCalledWith({ type: "nanopi:open-diff" }, "https://editor.vscode-cdn.net");
		} finally {
			vi.unstubAllGlobals();
		}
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
		expect(toTerminalContextItem({ id: "t2", name: "zsh", output: "tail", truncated: true }).truncated).toBe(true);
	});
});
