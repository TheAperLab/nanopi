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
const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as {
	contributes: {
		keybindings: Array<{ command: string; key: string; when?: string }>;
		menus: { "editor/title": Array<{ command: string; when?: string }> };
	};
};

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
	assert.match(source, /registerFileSystemProvider\(CHANGE_SCHEME/);
	assert.doesNotMatch(source, /setActiveEditorWriteableInSession/);
});

// Issue #1125: the IDE channel is built by the shell when it starts the CLI
// child, and its URL is handed to that child in the environment.
test("every CLI child is started with the folder's IDE channel in its environment", () => {
	assert.match(source, /IDE_ENDPOINT_ENV/);
	assert.match(source, /startIdeChannel\(/);
	// The channel outlives the child: the terminal endpoint it publishes has to
	// keep answering after a panel is closed, so it is closed with the folder and
	// with the extension, not with the child.
	assert.match(source, /closeIdeChannel\(/);
	assert.match(source, /channel\.endpoint/);
});

// Issue #1132: the manifest and the extension registration grew the pieces an
// editor shell is expected to have — a side bar view, restored panels, a log
// command, diff accept/cancel, and the terminal environment.
test("the extension restores panels, offers a side bar view and accepts diffs", () => {
	assert.match(source, /registerWebviewPanelSerializer\("nanopi\.webui"/);
	// PR #84: acknowledged context cards must survive hiding the sidebar.
	assert.match(
		source,
		/registerWebviewViewProvider\(\s*"nanopi\.webui\.sidebar",\s*sidebarProvider,\s*\{\s*webviewOptions: \{ retainContextWhenHidden: true \}/,
	);
	assert.match(source, /registerCommand\("nanopi\.showLogs"/);
	assert.match(source, /registerCommand\("nanopi\.diff\.accept"/);
	assert.match(source, /registerCommand\("nanopi\.diff\.cancel"/);
});

// PR #84: a new command can bind to the draft advertised after a failed child restarts.
test("panel failure invalidates the old draft and ignores further announcements from it", () => {
	const failure = source.slice(
		source.indexOf("function showPanelFailure"),
		source.indexOf("function postHostPayload"),
	);
	assert.match(failure, /session\.failed = true/);
	assert.match(failure, /session\.draftId = undefined/);
	assert.match(source, /if \(session\.failed\) return;\s*if \(data\.type === "nanopi:embed-ready"/);
});

test("a remote window forwards the webui port before it loads it", () => {
	assert.match(source, /asExternalUri\(/);
	assert.match(source, /needsForwarding\(vscode\.env\.remoteName\)/);
	assert.match(source, /externalWebuiUrl\(/);
});

test("the child's endpoint also lands in the integrated terminals", () => {
	assert.match(source, /environmentVariableCollection/);
	assert.match(source, /getScoped\(\{ workspaceFolder/);
	assert.match(source, /applyAtProcessCreation: true/);
});

// PR #1139 review: the endpoint names a port of this window, and a persistent
// collection hands the next window's terminals the previous window's dead port
// and token after a reload. Folders open at activation also need a channel, or
// a `nanopi` typed in the terminal after a reload never gets a live one.
test("the terminal endpoint is not cached across reloads and every open folder gets a channel", () => {
	assert.match(source, /persistent = false/);
	assert.match(source, /workspaceFolders \?\? \[\]/);
});

// PR #1139 review: `ctrl+shift+l` is VS Code's `editor.action.selectHighlights`,
// so the open command must not be a window-wide binding that swallows it.
test("the open-webui keybinding does not fire while an editor has the text focus", () => {
	const binding = manifest.contributes.keybindings.find((entry) => entry.command === "nanopi.openWebUi");
	assert.ok(binding, "the open-webui keybinding is declared");
	assert.match(binding.when ?? "", /!editorTextFocus/);
});

test("editor changes reach the running channels", () => {
	assert.match(source, /channel\?\.notify\(\)/);
	assert.match(source, /onDidChangeTextEditorSelection/);
	assert.match(source, /onDidChangeActiveTextEditor/);
});

test("the active editor's caret and selection go into the snapshot", () => {
	assert.match(source, /editor\.selection\.active/);
	assert.match(source, /editor\.document\.getText\(editor\.selection\)/);
});

// PR #1139 review: the accept keybinding must not take `ctrl+s` away from a real
// editor. `nanopi.diff.isVisible` was set when a diff opened and only cleared by
// an answer, so a diff tab the user closed by hand kept the binding alive, and
// the save of whatever file was in front of them was swallowed.
test("the accept keybinding is gated on the active tab being a change diff", () => {
	const binding = manifest.contributes.keybindings.find((entry) => entry.command === "nanopi.diff.accept");
	assert.ok(binding, "the accept keybinding is declared");
	assert.match(binding.when ?? "", /nanopi\.diff\.focused/);
	assert.match(binding.when ?? "", /editorTextFocus/);
	for (const menu of manifest.contributes.menus["editor/title"]) {
		assert.match(menu.when ?? "", /nanopi\.diff\.focused/);
	}
	assert.doesNotMatch(JSON.stringify(manifest.contributes), /nanopi\.diff\.isVisible/);
	// The key comes from the active tab, not from a flag the extension sets.
	assert.match(source, /nanopi\.diff\.focused/);
	assert.doesNotMatch(source, /setContext", "nanopi\.diff\.isVisible/);
});

// PR #1139 review: the channel outlived a replaced child. `closeSession` released
// the child and left the channel in `ideChannels`; the child started afterwards
// read that entry and published the dead listener's endpoint, so its permission
// endpoints (the diff view's two sides and its answer) went to a port nothing
// answered on. The channel is dropped with the last child in the folder.
test("releasing a Web UI child keeps the folder's terminal channel", () => {
	const release = source.slice(
		source.indexOf("async function closeSession("),
		source.indexOf("const WEBVIEW_OPTIONS"),
	);
	assert.match(release, /await servers\.release\(key, session\.owner\)/);
	assert.doesNotMatch(release, /closeIdeChannel\(/);
	assert.match(source, /closeIdeChannel\(folder\.uri\.fsPath, folder\)/);
});

// PR #1139 review: the four `answerDiff` call sites (title-bar buttons and the
// accept keybinding) all used `void answerDiff(...)`. A throw from the daemon
// call landed in an unobserved promise, the diff stayed in `openDiffs`, and the
// tab kept offering the same answer with no error shown. The commands now return
// the promise, and `answerDiff` reports a failure itself.
test("a failed answer is reported and the diff stays answerable", () => {
	assert.doesNotMatch(source, /void answerDiff\(/);
	assert.match(source, /async function answerDiff\(_?uri[\s\S]*?try \{[\s\S]*?catch \(error\)/);
	assert.match(source, /showErrorMessage\(\s*`NanoPi: could not answer the change:/);
	// Registration hands back the promise instead of swallowing it.
	assert.match(source, /registerCommand\("nanopi\.diff\.accept", \(uri\?: vscode\.Uri\) => answerDiff\(/);
	assert.match(source, /registerCommand\("nanopi\.diff\.cancel", \(uri\?: vscode\.Uri\) => answerDiff\(/);
	// The diff is forgotten only after the daemon answered: a failed send leaves
	// the tab in `openDiffs`, so the next click can try again.
	const answerBody = source.slice(
		source.indexOf("async function answerOneDiff("),
		source.indexOf("/** The opened diff a tab shows"),
	);
	assert.ok(answerBody.indexOf("answerPendingChange(") < answerBody.indexOf("forgetDiff(diff)"));
});

// PR #1139 review: one click raised several tab events (the diff tab closing is
// a tab event, an active-editor event and a group event), and each one sent its
// own `setContext`. Only a change of value is sent now.
test("setContext is sent only when the diff focus actually changed", () => {
	assert.match(source, /let diffContext = false;/);
	assert.match(source, /if \(focused === diffContext\) return;/);
	assert.match(source, /diffContext = focused;/);
});
