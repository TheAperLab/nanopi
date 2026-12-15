import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// The panel must be created with `enableScripts: true`, even though this
// document holds no script of its own: VS Code writes the webview document
// into an iframe whose sandbox gets `allow-scripts` only when scripts are
// enabled, and a sandboxed frame's nested iframes inherit its tokens. With
// scripts off the webui's SPA loads but never runs, and the panel is blank.
// `extension.ts` imports `vscode`, so the check reads the source text instead
// of the module.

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
