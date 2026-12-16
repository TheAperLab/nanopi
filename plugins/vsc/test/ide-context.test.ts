import assert from "node:assert/strict";
import test from "node:test";
import { buildIdeContext, MAX_IDE_CONTEXT_FILES, MAX_IDE_SELECTION_CHARS } from "../src/ide-context.ts";

// The shell answers the CLI child's `GET /ide/context` with the editor's open
// files, computed per request. These cases cover the snapshot shape; the HTTP
// half is in ide-channel.test.ts.

test("the active file comes first and duplicates collapse", () => {
	assert.deepEqual(buildIdeContext(["src/a.ts", "src/b.ts"], "src/b.ts"), {
		files: ["src/b.ts", "src/a.ts"],
		active: "src/b.ts",
	});
	assert.deepEqual(buildIdeContext(["src/a.ts", "src/a.ts"], undefined), { files: ["src/a.ts"] });
});

// An empty list is a snapshot too: the CLI asks on every run and an empty list
// is what leaves its prompt without the `<ide_context>` section.
test("closing every editor answers an empty list", () => {
	assert.deepEqual(buildIdeContext([], undefined), { files: [] });
	assert.deepEqual(buildIdeContext([], "src/gone.ts"), { files: [] });
	// An active file the list does not carry is dropped, not sent as a dangling name.
	assert.deepEqual(buildIdeContext(["src/a.ts"], "src/gone.ts"), { files: ["src/a.ts"] });
});

test("the list is capped at what the CLI accepts", () => {
	const files = Array.from({ length: MAX_IDE_CONTEXT_FILES + 5 }, (_, index) => `f${index}.ts`);
	assert.equal(buildIdeContext(files, undefined).files.length, MAX_IDE_CONTEXT_FILES);
});

// Issue #1132: the snapshot carries the caret and the selection of the active
// editor, not just the open file list. The caret belongs to the active file: a
// cursor for a file that is not open names a place the snapshot does not.
test("the caret and selection of the active editor ride along with the list", () => {
	const snapshot = buildIdeContext(["src/a.ts", "src/b.ts"], "src/b.ts", {
		position: { line: 4, character: 12 },
		selection: {
			start: { line: 4, character: 0 },
			end: { line: 4, character: 12 },
			text: "const a = 1;",
			truncated: false,
		},
	});
	assert.deepEqual(snapshot, {
		active: "src/b.ts",
		files: ["src/b.ts", "src/a.ts"],
		cursor: {
			position: { line: 4, character: 12 },
			selection: {
				start: { line: 4, character: 0 },
				end: { line: 4, character: 12 },
				text: "const a = 1;",
				truncated: false,
			},
		},
	});
});

test("a caret with no active file is dropped, and an empty selection is no selection", () => {
	assert.equal(buildIdeContext(["src/a.ts"], undefined, { position: { line: 0, character: 0 } }).cursor, undefined);
	const collapsed = buildIdeContext(["src/a.ts"], "src/a.ts", {
		position: { line: 1, character: 2 },
		selection: { start: { line: 1, character: 2 }, end: { line: 1, character: 2 }, text: "", truncated: false },
	});
	assert.deepEqual(collapsed.cursor, { position: { line: 1, character: 2 } });
});

test("the selection text is cut at the cap and says so", () => {
	const long = "x".repeat(MAX_IDE_SELECTION_CHARS + 10);
	const snapshot = buildIdeContext(["src/a.ts"], "src/a.ts", {
		position: { line: 0, character: 0 },
		selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 }, text: long, truncated: false },
	});
	assert.equal(snapshot.cursor?.selection?.text.length, MAX_IDE_SELECTION_CHARS);
	assert.equal(snapshot.cursor?.selection?.truncated, true);
});

test("a position that is not a whole non-negative number is no caret at all", () => {
	assert.equal(buildIdeContext(["src/a.ts"], "src/a.ts", { position: { line: -1, character: 0 } }).cursor, undefined);
	assert.equal(buildIdeContext(["src/a.ts"], "src/a.ts", { position: { line: 1.5, character: 0 } }).cursor, undefined);
});
