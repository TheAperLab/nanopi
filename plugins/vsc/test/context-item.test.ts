import assert from "node:assert/strict";
import test from "node:test";
import {
	commentContextItem,
	pickWorkspaceTerminal,
	selectionContextItem,
	selectionLineRange,
	tailOutput,
	terminalContextItem,
} from "../src/context-item.ts";

test("selection line ranges are one-based and include the end line", () => {
	assert.deepEqual(selectionLineRange({ line: 0, character: 4 }, { line: 2, character: 0 }), {
		startLine: 1,
		endLine: 2,
	});
	assert.deepEqual(selectionLineRange({ line: 0, character: 4 }, { line: 2, character: 3 }), {
		startLine: 1,
		endLine: 3,
	});
	assert.deepEqual(selectionLineRange({ line: 4, character: 0 }, { line: 4, character: 0 }), {
		startLine: 5,
		endLine: 5,
	});
});

test("selection and comment items keep the snippet and cap long text", () => {
	const selection = selectionContextItem({
		path: "src/a.ts",
		startLine: 1,
		endLine: 2,
		language: "typescript",
		text: "x".repeat(70_000),
	});
	assert.equal(selection.kind, "selection");
	assert.equal(selection.text.length, 60_000);
	assert.equal(selection.truncated, true);
	const comment = commentContextItem({
		path: "src/a.ts",
		startLine: 3,
		endLine: 3,
		text: "let x = 1;",
		comment: "rename this",
	});
	assert.equal(comment.kind, "comment");
	assert.equal(comment.comment, "rename this");
	assert.equal(comment.text, "let x = 1;");
});

test("terminal items keep the newest 8000 characters and metadata", () => {
	const output = tailOutput("a".repeat(20) + "b".repeat(9000));
	assert.equal(output.truncated, true);
	assert.equal(output.text.length, 8000);
	assert.equal(output.text.startsWith("b"), true);
	const item = terminalContextItem({
		name: "zsh",
		cwd: "/work",
		command: "pnpm test",
		exitCode: 1,
		output: "x".repeat(9000),
	});
	assert.equal(item.kind, "terminal");
	assert.equal(item.output.length, 8000);
	assert.equal(item.exitCode, 1);
	assert.equal(item.source, "output");
	assert.equal(item.truncated, true);
});

// PR #84: only confirmation in the editor's picker can release a workspace terminal snapshot.
test("terminal output is read for the confirmed choice and rechecked against the workspace", async () => {
	const local = { id: "local", name: "zsh", cwd: "/work/one", shellIntegration: true, output: "selected output" };
	const other = { id: "other", name: "pwsh", cwd: "/work/two", shellIntegration: true, output: "other output" };
	const unknown = { id: "unknown", name: "sh", output: "unknown output" };
	const terminals = [local, other, unknown];
	const inWorkspace = (cwd: string) => cwd === "/work/one";
	let reads = 0;
	const snapshot = () => {
		reads++;
		return terminals;
	};
	assert.equal(
		await pickWorkspaceTerminal(snapshot, inWorkspace, async (choices) => {
			assert.deepEqual(choices, [{ id: "local", label: "zsh", description: "/work/one" }]);
			return undefined;
		}),
		undefined,
	);
	assert.equal(reads, 1);

	const selected = await pickWorkspaceTerminal(snapshot, inWorkspace, async (choices) => choices[0]);
	assert.equal(selected?.output, "selected output");

	const moved = await pickWorkspaceTerminal(snapshot, inWorkspace, async (choices) => {
		local.cwd = other.cwd;
		return choices[0];
	});
	assert.equal(moved, undefined);
});
