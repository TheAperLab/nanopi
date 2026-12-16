import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// The panel must be created with `enableScripts: true`, even though this
// document's own script only exists for the diff bridge: VS Code writes the
// webview document into an iframe whose sandbox gets `allow-scripts` only when
// scripts are enabled, and a sandboxed frame's nested iframes inherit its
// tokens. With scripts off the webui's SPA loads but never runs, and the panel
// is blank. `extension.ts` imports `vscode`, so the check reads the source text
// instead of the module.

const source = readFileSync(join(import.meta.dirname, "..", "src", "extension.ts"), "utf8");

test("the webview panel allows scripts so the nested webui iframe can run", () => {
	assert.match(source, /enableScripts: true/);
	assert.doesNotMatch(source, /enableScripts: false/);
});

// PR #1113 review: the panel's owner id must identify that panel. With one
// shared `"panel"` constant, a panel closed during the CLI cold start releases
// that constant after the reopened panel has claimed the folder, emptying the
// owner set and stopping the child the second panel just started.
test("each panel owns the workspace server under its own id", () => {
	assert.match(source, /owner: string/);
	assert.match(source, /`panel:\$\{/);
	assert.doesNotMatch(source, /PANEL_OWNER/);
	assert.doesNotMatch(source, /acquire\(key, "panel"\)/);
});

test("the extension registers an inline completion provider", () => {
	assert.match(source, /registerInlineCompletionItemProvider/);
	assert.match(source, /getConfiguration\("nanopi"\)\.get<boolean>\("inlineCompletion"/);
});

// Issue #1125: the panel forwards one message from the webui's card to the
// extension host, and opens the pending change in the editor's diff view.
test("the panel forwards the open-diff message and opens a diff view", () => {
	assert.match(source, /onDidReceiveMessage/);
	assert.match(source, /OPEN_DIFF_MESSAGE/);
	assert.match(source, /executeCommand\("vscode\.diff"/);
	assert.match(source, /registerTextDocumentContentProvider\(CHANGE_SCHEME/);
});

// Issue #1125: the IDE channel is built by the shell when it starts the CLI
// child, and its URL is handed to that child in the environment.
test("every CLI child is started with an IDE channel of its own", () => {
	assert.match(source, /IDE_ENDPOINT_ENV/);
	assert.match(source, /startIdeChannel\(/);
	assert.match(source, /channel\.close\(\)/);
});
