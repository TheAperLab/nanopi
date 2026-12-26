import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Editor } from "../src/components/editor.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { stripTerminalSequences } from "../src/utils.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

describe("editor layout cache", () => {
	// Regression for upstream #8029: Up and render used to rewrap every line several times.
	it("reuses the wrapped prompt for repeated vertical movement and rendering", () => {
		const editor = new Editor(new TuiMainScreen(new VirtualTerminal(80, 24)), defaultEditorTheme);
		const text = Array.from({ length: 1000 }, (_, i) => String(i).padStart(4, "0") + "x".repeat(166)).join("\n");
		editor.setText(text);
		editor.render(80);

		const started = performance.now();
		for (let i = 0; i < 20; i++) {
			editor.handleInput("\x1b[A");
			editor.render(80);
		}
		assert.ok(performance.now() - started < 1500, "cursor movement rewrapped unchanged lines");
		assert.equal(editor.getCursor().line, 993);
	});

	it("rewraps the same text after paste IDs disappear, edits, or a resize", () => {
		const editor = new Editor(new TuiMainScreen(new VirtualTerminal(30, 24)), defaultEditorTheme);
		editor.handleInput("A");
		editor.handleInput(`\x1b[200~${"x".repeat(1234)}\x1b[201~`);
		const text = editor.getText();
		const rows = (width: number) =>
			editor
				.render(width)
				.slice(1, -1)
				.map((row) => stripTerminalSequences(row).trimEnd());

		assert.deepEqual(rows(22), ["A", text.slice(1)]);
		editor.setText(text);
		assert.deepEqual(rows(22), ["A[paste #1 1234", "chars]"]);
		assert.deepEqual(rows(30), [text]);
		editor.insertTextAtCursor("\nafter");
		assert.deepEqual(rows(30), [text, "after"]);
	});
});
