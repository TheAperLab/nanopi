import * as vscode from "vscode";
import {
	acceptedContent,
	answerPendingChange,
	CHANGE_SCHEME,
	changeDocumentKey,
	changeSides,
	changeTitle,
	fetchFileChange,
	type OpenDiff,
	OpenDiffs,
	sendAcceptedContent,
} from "./change-diff.ts";
import { promptAround, requestCompletion } from "./completion.ts";
import { IDE_ENDPOINT_ENV, type IdeChannel, startIdeChannel } from "./ide-channel.ts";
import { buildIdeContext, type IdeContextSnapshot, type IdeCursor } from "./ide-context.ts";
import { buildPanelDocument, loadingDocument, OPEN_DIFF_MESSAGE } from "./panel-html.ts";
import { externalWebuiUrl, needsForwarding } from "./remote-url.ts";
import { startWebui } from "./supervisor.ts";
import { WorkspaceServers } from "./workspace-servers.ts";

// One `nanopi webui` child per workspace folder, shared by the webview panel,
// the side bar view and the inline completion provider. Opening the panel again
// reveals the same server instead of starting a second one on a second port;
// the child stops when neither the panel, the side bar nor an editor in that
// folder needs it.
//
// Every child is started with an IDE channel of its own: a loopback listener
// created here, whose URL and token go into that child's environment
// (`NANOPI_IDE_ENDPOINT`) and into this folder's integrated terminals, so a
// `nanopi` the user types there has the same editor state the panel's child
// has. The CLI pulls the snapshot once and then follows the channel's push
// stream; the listener dies with the child.

/**
 * One webview showing the webui: an editor-tab panel or the side bar view.
 *
 * Both are webviews with an HTML document and a message channel; they differ in
 * how they are revealed and torn down, which is all this wrapper covers.
 */
interface Surface {
	readonly webview: vscode.Webview;
	/** Bring it to the front; a side bar view takes no column. */
	reveal(viewColumn?: vscode.ViewColumn): void;
	/** Take it away: a panel tab closes, a side bar view is emptied instead. */
	dispose(): void;
	onDidDispose(listener: () => void): void;
}

function panelSurface(panel: vscode.WebviewPanel): Surface {
	return {
		webview: panel.webview,
		reveal: (viewColumn) => {
			if (viewColumn === undefined) panel.reveal();
			else panel.reveal(viewColumn);
		},
		dispose: () => panel.dispose(),
		onDidDispose: (listener) => panel.onDidDispose(listener),
	};
}

function viewSurface(view: vscode.WebviewView): Surface {
	return {
		webview: view.webview,
		reveal: () => {
			view.show?.(true);
		},
		// A view has no dispose of its own: emptying its document is what takes the
		// webui off the screen, and the release in `closeSession` stops the server.
		dispose: () => {
			view.webview.html = "";
		},
		onDidDispose: (listener) => view.onDidDispose(listener),
	};
}

interface WorkspaceSession {
	surface: Surface;
	/** This webview's owner id in `WorkspaceServers`. Unique per webview, not a shared
	 * constant: a panel closed while its child starts releases its own id, and a
	 * panel reopened in the same folder must keep the child it took over. */
	owner: string;
}

const sessions = new Map<string, WorkspaceSession>();
const COMPLETION_OWNER = "completion";
let nextPanelOwner = 0;
const servers = new WorkspaceServers((cwd) => startChild(cwd));
/** The text behind each side of the open change diff views. */
const changedTexts = new Map<string, string>();
/** The open diff views, for the accept and cancel commands. */
const openDiffs = new OpenDiffs();
/**
 * One editor channel per workspace folder, alive for as long as the folder is
 * open.
 *
 * The channel is what a `nanopi` reads its editor state from, and it is not
 * tied to the webui child: the endpoint is in this folder's integrated terminals
 * too, so a CLI the user types there has the same editor state the panel's child
 * has — which only works if the listener outlives a panel the user closed. The
 * token therefore belongs to the folder and the window, and dies with them.
 */
const ideChannels = new Map<string, Promise<IdeChannel | undefined>>();
/** The extension context: the integrated terminals' environment collection lives on it. */
let extensionContext: vscode.ExtensionContext | undefined;

function targetFolder(): vscode.WorkspaceFolder | undefined {
	const active = vscode.window.activeTextEditor?.document.uri;
	const folder = active === undefined ? undefined : vscode.workspace.getWorkspaceFolder(active);
	return folder ?? vscode.workspace.workspaceFolders?.[0];
}

function executable(): string {
	return vscode.workspace.getConfiguration("nanopi").get<string>("executable") || "nanopi";
}

/**
 * The terminal environment collection for one folder, or the global one when
 * the folder is gone. Scoped per folder so two windows never fight over the
 * value: the variable names the channel of the window it belongs to.
 */
function terminalCollection(folderPath: string): vscode.EnvironmentVariableCollection | undefined {
	const folder = vscode.workspace.workspaceFolders?.find((entry) => entry.uri.fsPath === folderPath);
	const collection =
		folder === undefined
			? extensionContext?.environmentVariableCollection
			: extensionContext?.environmentVariableCollection.getScoped({ workspaceFolder: folder });
	// The endpoint names a port of this window: it dies with the listener, so the
	// value must not be cached against the workspace across a reload. With the
	// collection persistent (the default) the next window's terminals would
	// start with the previous window's dead port and token.
	if (collection !== undefined) collection.persistent = false;
	return collection;
}

/**
 * The editor channel of one folder, started on first use.
 *
 * The listener is up before any child that needs its URL exists, and it is
 * published to this folder's integrated terminals at the same time: the
 * environment variable is the only way a `nanopi` the user types there can know
 * the editor exists. Both `apply` flags are off by default, and the terminal is
 * the only consumer here — a process the extension host spawns itself gets the
 * endpoint in its own env instead.
 */
function ideChannel(folderPath: string): Promise<IdeChannel | undefined> {
	let channel = ideChannels.get(folderPath);
	if (channel === undefined) {
		channel = startIdeChannel({ snapshot: () => editorSnapshot(folderPath) }).then(
			(started) => {
				terminalCollection(folderPath)?.replace(IDE_ENDPOINT_ENV, started.endpoint, {
					applyAtProcessCreation: true,
					applyAtShellIntegration: true,
				});
				return started;
			},
			() => undefined,
		);
		ideChannels.set(folderPath, channel);
	}
	return channel;
}

/** Close one folder's channel and take its endpoint out of that folder's terminals. */
async function closeIdeChannel(folderPath: string): Promise<void> {
	const pending = ideChannels.get(folderPath);
	if (pending === undefined) return;
	ideChannels.delete(folderPath);
	terminalCollection(folderPath)?.delete(IDE_ENDPOINT_ENV);
	await (await pending)?.close();
}

/**
 * Start one CLI child, with the folder's editor channel in its environment.
 *
 * The channel outlives the child, so a `nanopi` typed in an integrated terminal
 * keeps its endpoint across a closed panel. It does not outlive a *replaced*
 * child: `closeSession` drops it once no child is left in that folder, so the
 * child that starts next gets a fresh listener instead of the dead port and
 * token of the one that went away with its predecessor.
 */
async function startChild(cwd: string) {
	const channel = await ideChannel(cwd);
	const child = await startWebui({
		command: executable(),
		cwd,
		env: channel === undefined ? { ...process.env } : { ...process.env, [IDE_ENDPOINT_ENV]: channel.endpoint },
	});
	return { url: child.url, pid: child.pid, stop: () => child.stop() };
}

/** The caret and selection of the active editor, in the shape the snapshot carries. */
function activeCursor(): IdeCursor | undefined {
	const editor = vscode.window.activeTextEditor;
	if (editor === undefined) return undefined;
	const position = { line: editor.selection.active.line, character: editor.selection.active.character };
	if (editor.selection.isEmpty) return { position };
	return {
		position,
		selection: {
			start: { line: editor.selection.start.line, character: editor.selection.start.character },
			end: { line: editor.selection.end.line, character: editor.selection.end.character },
			text: editor.document.getText(editor.selection),
			truncated: false,
		},
	};
}

/** Open editors of one folder, active file first, as workspace-relative paths. */
function editorSnapshot(key: string): IdeContextSnapshot {
	const folder = vscode.workspace.workspaceFolders?.find((entry) => entry.uri.fsPath === key);
	if (folder === undefined) return buildIdeContext([], undefined);
	const paths: string[] = [];
	let active: string | undefined;
	const activeUri = vscode.window.activeTextEditor?.document.uri;
	for (const group of vscode.window.tabGroups.all) {
		for (const tab of group.tabs) {
			// Only text editors: a settings page or an image tab has no path to report,
			// and a diff tab (`TabInputTextDiff`) is a change being reviewed, not a file
			// the user has open.
			if (!(tab.input instanceof vscode.TabInputText)) continue;
			const uri = tab.input.uri;
			if (uri.scheme !== "file" || vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath !== key) continue;
			const relative = vscode.workspace.asRelativePath(uri, false);
			if (!paths.includes(relative)) paths.push(relative);
			if (activeUri !== undefined && uri.toString() === activeUri.toString()) active = relative;
		}
	}
	return buildIdeContext(paths, active, active === undefined ? undefined : activeCursor());
}

/**
 * Open one pending change in the editor's diff view: the file as it is on disk
 * on the left, the text the call would leave behind on the right.
 *
 * Both sides are virtual documents, so nothing is written to disk and the gate
 * keeps holding the change. The right-hand side is made writable for this
 * session, so the user can correct the change before accepting it; the text they
 * leave in that buffer is what `nanopi.diff.accept` sends back with the
 * approval, and `nanopi.diff.cancel` rejects the card. Both commands sit in the
 * diff tab's title bar, so the user does not have to go back to the panel.
 */
async function openChangeDiff(key: string, identity: { sessionId: string; requestId: number }): Promise<void> {
	// `peek`: the panel that posted the message owns a child, so nothing has to be
	// started; an absent one means the child went away and the card is stale.
	const server = servers.peek(key);
	if (server === undefined) return;
	const change = await fetchFileChange(server, identity);
	if (change === undefined) {
		void vscode.window.showInformationMessage("NanoPi: this change is no longer pending.");
		return;
	}
	const { left, right } = changeSides(change, identity.requestId);
	const leftKey = changeDocumentKey(left.path, left.query);
	const rightKey = changeDocumentKey(right.path, right.query);
	rememberChangeText(leftKey, change.before);
	rememberChangeText(rightKey, change.after);
	const diff: OpenDiff = {
		leftKey,
		rightKey,
		right,
		folder: key,
		identity,
		title: changeTitle(change.path),
		proposed: change.after,
		before: change.before,
		...(change.callId === undefined ? {} : { callId: change.callId }),
	};
	// Registered before the tab opens: the tab events the open raises resolve the
	// diff by its document keys, and a diff not yet in the map would look like a
	// tab that is not ours.
	openDiffs.add(diff);
	const leftUri = vscode.Uri.from({ scheme: CHANGE_SCHEME, path: left.path, query: left.query });
	const rightUri = vscode.Uri.from({ scheme: CHANGE_SCHEME, path: right.path, query: right.query });
	// `preserveFocus` keeps the caret in the webview panel: the diff is what the
	// user looks at while deciding, but the buttons are what they click.
	await vscode.commands.executeCommand("vscode.diff", leftUri, rightUri, diff.title, {
		viewColumn: vscode.ViewColumn.Beside,
		preserveFocus: true,
		preview: true,
	});
	// A virtual document opens read-only. Making the diff's editor writable for
	// this session is what lets the user fix the change; the text stays in the
	// editor's buffer until `nanopi.diff.accept` reads it, so the file on disk is
	// untouched either way.
	await vscode.commands.executeCommand("workbench.action.files.setActiveEditorWriteableInSession");
	// `vscode.diff` opened the tab: raise the key the accept/cancel commands read.
	syncDiffContext();
}

/**
 * Answer the card the active diff view belongs to, then forget the diff so the
 * same tab cannot answer a second time.
 *
 * An accept carries the text the user left in the right-hand side when they
 * edited it: the daemon substitutes it into the call's arguments, so what the
 * user approved is what the tool runs. A reject carries it too — the call is
 * refused either way, but the correction is filed under the call's id rather
 * than thrown away. A call the gate let through without a prompt has no card to
 * answer, and the text goes in by its call id instead — otherwise an edited
 * diff would be answered with a "no longer pending" notice and the model's
 * version would run.
 */
async function answerDiff(uri: vscode.Uri | undefined, decision: "allow_once" | "deny"): Promise<void> {
	// Whoever answers — the title-bar buttons, ctrl+s and the palette all reach
	// this — the user must see a failure instead of a tab that keeps offering the
	// same answer. The diff is only forgotten after the daemon answered, so a
	// failed send leaves it open and answerable again.
	try {
		await answerOneDiff(uri, decision);
	} catch (error) {
		void vscode.window.showErrorMessage(
			`NanoPi: could not answer the change: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function answerOneDiff(uri: vscode.Uri | undefined, decision: "allow_once" | "deny"): Promise<void> {
	const documentKey =
		uri !== undefined && uri.scheme === CHANGE_SCHEME
			? changeDocumentKey(uri.path, uri.query)
			: activeChangeDocumentKey();
	const diff = documentKey === undefined ? undefined : openDiffs.find(documentKey);
	if (diff === undefined) return;
	const server = servers.peek(diff.folder);
	if (server === undefined) return;
	// The text goes with either answer: a user who fixed the change and then
	// pointed at reject wrote the one thing they wrote, and dropping it because
	// the call was refused loses work nothing else repeats. The call is refused
	// either way; the text is only filed under its id.
	const content = await editedRightText(diff);
	const answered = await answerPendingChange(
		server,
		diff.identity,
		content === undefined ? { decision } : { decision, content, shown: diff.before },
	);
	// No card is pending: the gate let the call through on its own (the tool was
	// allowed for the session, or the model judged its class), so there is no
	// prompt answer to carry the text. The call still has an id, and the daemon
	// files the accepted text under it — dropping it here would run the model's
	// version after the user approved a different one.
	if (!answered && content !== undefined && diff.callId !== undefined) {
		await sendAcceptedContent(server, diff.callId, content, diff.identity.sessionId, { shown: diff.before });
	} else if (!answered) {
		void vscode.window.showInformationMessage("NanoPi: this change is no longer pending.");
	}
	openDiffs.remove(diff);
	changedTexts.delete(diff.leftKey);
	changedTexts.delete(diff.rightKey);
	// Answered: the diff is out of the map, so the tab it is still shown in no
	// longer counts as one and the commands it raised fall with the diff.
	syncDiffContext();
}

/** The opened diff a tab shows, resolved by the document keys of its two sides. */
function changeDiffOf(input: unknown): OpenDiff | undefined {
	if (!(input instanceof vscode.TabInputTextDiff)) return undefined;
	for (const uri of [input.original, input.modified]) {
		if (uri.scheme !== CHANGE_SCHEME) continue;
		const diff = openDiffs.find(changeDocumentKey(uri.path, uri.query));
		if (diff !== undefined) return diff;
	}
	return undefined;
}

/**
 * Raise `nanopi.diff.focused`, the key the diff commands and the accept
 * keybinding are gated by.
 *
 * It is read from the active tab rather than from a flag an opening sets and an
 * answer clears: a flag stays true for a diff tab the user closed by hand, and
 * then the accept keybinding takes `ctrl+s` away from every editor in the
 * window while saving them does nothing.
 */
let diffContext = false;
function syncDiffContext(): void {
	const focused = changeDiffOf(vscode.window.tabGroups.activeTabGroup.activeTab?.input) !== undefined;
	// One click can raise several tab events at once (the diff tab closing is a
	// tab event, an editor event and a group event), and each of them would send
	// its own `setContext`. Only a change of value is worth sending.
	if (focused === diffContext) return;
	diffContext = focused;
	void vscode.commands.executeCommand("setContext", "nanopi.diff.focused", focused);
}

/**
 * The right-hand text as the user left it, when it differs from what the daemon
 * proposed. Undefined for an unedited diff and for a document the editor has
 * already closed: an unchanged approval approves the model's own call.
 */
async function editedRightText(diff: OpenDiff): Promise<string | undefined> {
	try {
		const document = await vscode.workspace.openTextDocument(
			vscode.Uri.from({ scheme: CHANGE_SCHEME, ...diff.right }),
		);
		return acceptedContent(diff.proposed, document.getText());
	} catch {
		return undefined;
	}
}

/** The change document the active editor shows, for a command called without a URI. */
function activeChangeDocumentKey(): string | undefined {
	const uri = vscode.window.activeTextEditor?.document.uri;
	if (uri === undefined || uri.scheme !== CHANGE_SCHEME) return undefined;
	return changeDocumentKey(uri.path, uri.query);
}

/** Store one side's text, dropping the oldest pairs once the map has grown past a few diffs. */
function rememberChangeText(key: string, text: string): void {
	changedTexts.set(key, text);
	// Two entries (one pair) per opened diff; preview tabs are reused, so a
	// handful of pairs cover what can still be on screen at once.
	while (changedTexts.size > MAX_CHANGE_TEXTS) {
		const oldest = changedTexts.keys().next().value;
		if (oldest === undefined) break;
		changedTexts.delete(oldest);
	}
}
const MAX_CHANGE_TEXTS = 16;

/** Serves the two sides of an opened change diff; nothing else is a valid document. */
const changeContentProvider: vscode.TextDocumentContentProvider = {
	provideTextDocumentContent(uri) {
		return changedTexts.get(changeDocumentKey(uri.path, uri.query)) ?? "";
	},
};

async function closeSession(key: string, surface?: Surface): Promise<void> {
	const session = sessions.get(key);
	if (session === undefined) return;
	// A webview that is already gone must not take a newer one's session with it.
	if (surface !== undefined && session.surface !== surface) return;
	sessions.delete(key);
	session.surface.dispose();
	await servers.release(key, session.owner);
	// The channel was serving that child: once the child is gone, its endpoint
	// names a dead port. Keep it only if something still needs the folder's
	// channel — another owner, or a terminal that will be handed the endpoint
	// again — and otherwise take it down, so the next child starts a listener of
	// its own instead of inheriting a URL that no longer answers.
	if (servers.peek(key) === undefined) await closeIdeChannel(key);
}

/**
 * The webview options every surface uses: scripts on, because VS Code puts
 * `allow-scripts` into the sandbox of the frame it writes the webview document
 * into only when this is true, and the nested webui iframe inherits its
 * parent's sandbox tokens. With scripts off the webui's SPA loads and never
 * runs, and the panel is blank.
 */
const WEBVIEW_OPTIONS: vscode.WebviewOptions = { enableScripts: true };

/**
 * Show the webui in `surface`, which is a new editor tab or the side bar view.
 *
 * The child starts under an owner id of its own, so a webview closed during the
 * cold start releases only what it claimed. While the child is starting the
 * webview shows the loading document; a URL only the client can reach (a remote
 * window) is resolved through `asExternalUri` before it goes into the iframe,
 * and a forwarded URL that would leak the launch token is refused.
 */
async function showPanel(surface: Surface, key: string, kind: "editor" | "sidebar"): Promise<void> {
	const existing = sessions.get(key);
	if (existing !== undefined) {
		if (existing.surface === surface) {
			existing.surface.reveal();
			return;
		}
		if (kind === "editor") {
			// The webui is already on screen somewhere it can be revealed.
			existing.surface.reveal();
			return;
		}
		// The side bar has one view per window, so a view resolved for the same
		// folder replaces whichever one held it: drop the old claim first.
		await closeSession(key, existing.surface);
	}

	surface.webview.options = WEBVIEW_OPTIONS;
	surface.webview.html = loadingDocument().html;
	const owner = `panel:${kind}:${++nextPanelOwner}`;
	// Claimed before the child starts: a second `Open Web UI` during the CLI
	// cold start would otherwise pass the lookup above and spawn a second server.
	// The placeholder reveals the loading panel instead.
	sessions.set(key, { surface, owner });

	// Registered before the child starts: closing the webview during startup has
	// to stop the server too, not leak it until the window exits.
	let disposed = false;
	surface.onDidDispose(() => {
		disposed = true;
		void closeSession(key, surface);
	});
	surface.webview.onDidReceiveMessage((message: unknown) => {
		if (!message || typeof message !== "object") return;
		const data = message as { type?: unknown; sessionId?: unknown; requestId?: unknown };
		if (data.type !== OPEN_DIFF_MESSAGE) return;
		if (typeof data.sessionId !== "string" || typeof data.requestId !== "number") return;
		void openChangeDiff(key, { sessionId: data.sessionId, requestId: data.requestId });
	});

	const server = await servers.acquire(key, owner);
	if (server === undefined && !disposed) {
		void vscode.window.showErrorMessage(`NanoPi: could not start \`${executable()} webui\` in ${key}.`);
	}
	if (server === undefined || disposed || sessions.get(key)?.surface !== surface) {
		// Failed, or the webview was closed / replaced while the child was starting.
		if (sessions.get(key)?.surface === surface) sessions.delete(key);
		await servers.release(key, owner);
		if (!disposed) surface.dispose();
		return;
	}

	surface.webview.html = buildPanelDocument(await panelUrl(server.url)).html;
}

/**
 * The URL the iframe loads.
 *
 * In a local window that is the loopback launch URL. In a remote window (SSH,
 * Dev Container, WSL, tunnels) the webview renders on the client machine while
 * the child listens on the remote loopback, and the raw address would point the
 * iframe at the client's own port; `asExternalUri` asks the editor to forward
 * the port. The forwarded URL carries the launch token, so it is checked before
 * it is used, and a URL that fails the check falls back to the loopback one: the
 * editor host can still reach it, and a relay origin never receives the token.
 */
async function panelUrl(loopback: string): Promise<string> {
	if (!needsForwarding(vscode.env.remoteName)) return loopback;
	try {
		const forwarded = await vscode.env.asExternalUri(vscode.Uri.parse(loopback));
		return externalWebuiUrl(forwarded.toString(true), loopback);
	} catch (error) {
		void vscode.window.showErrorMessage(
			`NanoPi: ${error instanceof Error ? error.message : String(error)} The panel shows the loopback address, which a remote window may not reach.`,
		);
		return loopback;
	}
}

async function openWebUi(viewColumn: vscode.ViewColumn = vscode.ViewColumn.Active): Promise<void> {
	const folder = targetFolder();
	if (folder === undefined) {
		void vscode.window.showErrorMessage("NanoPi needs an open workspace folder.");
		return;
	}
	const key = folder.uri.fsPath;
	const existing = sessions.get(key);
	if (existing !== undefined) {
		existing.surface.reveal(viewColumn);
		return;
	}
	const panel = vscode.window.createWebviewPanel("nanopi.webui", "NanoPi", viewColumn, {
		...WEBVIEW_OPTIONS,
		retainContextWhenHidden: true,
	});
	await showPanel(panelSurface(panel), key, "editor");
}

/**
 * Inline completion: builds (prefix, suffix) around the cursor and asks the
 * workspace's webui server. VS Code calls this after every pause in typing, so
 * a failed or empty answer produces nothing rather than an error notification.
 */
function inlineCompletionProvider(): vscode.InlineCompletionItemProvider {
	return {
		async provideInlineCompletionItems(document, position, _context, token) {
			if (!vscode.workspace.getConfiguration("nanopi").get<boolean>("inlineCompletion", true)) return undefined;
			const folder = vscode.workspace.getWorkspaceFolder(document.uri);
			if (folder === undefined) return undefined;
			const offset = document.offsetAt(position);
			const server = await servers.acquire(folder.uri.fsPath, COMPLETION_OWNER);
			if (server === undefined) return undefined;
			const prompt = {
				...promptAround(document.getText(), offset),
				// Relative to the folder the server runs in: the provider that wants a
				// file name (Kiro's CodeWhisperer route) gets one, and no absolute path
				// leaves the machine.
				filename: vscode.workspace.asRelativePath(document.uri, false),
				language: document.languageId,
			};
			const controller = new AbortController();
			const cancel = token.onCancellationRequested(() => controller.abort());
			try {
				const result = await requestCompletion(server, prompt, { signal: controller.signal });
				if (result.error) completionOutput?.appendLine(`completion failed: ${result.error}`);
				if (!result.text) return undefined;
				// The insert range must stay on one line; the suggestion's own newlines
				// are part of `insertText`.
				return [new vscode.InlineCompletionItem(result.text, new vscode.Range(position, position))];
			} finally {
				cancel.dispose();
			}
		},
	};
}

let completionOutput: vscode.OutputChannel | undefined;

/** The side bar view: the same webui the panel shows, in an Activity Bar container. */
const sidebarProvider: vscode.WebviewViewProvider = {
	resolveWebviewView(view) {
		const folder = targetFolder();
		if (folder === undefined) {
			view.webview.options = WEBVIEW_OPTIONS;
			view.webview.html = loadingDocument().html;
			return;
		}
		void showPanel(viewSurface(view), folder.uri.fsPath, "sidebar");
	},
};

/**
 * Tell every running child's channel that the editor changed, so the CLI
 * sessions following it get the new snapshot without polling.
 *
 * The events are the ones the snapshot is built from: a file opened or closed
 * (a new tab), the active editor (which tab, and its caret) and the selection.
 */
function watchEditor(): vscode.Disposable[] {
	const notify = () => {
		for (const pending of ideChannels.values()) {
			void pending.then((channel) => channel?.notify());
		}
	};
	// The diff context key comes from the same events: the active tab decides
	// whether the user is looking at a change being reviewed.
	const follow = () => {
		notify();
		syncDiffContext();
	};
	return [
		vscode.window.onDidChangeActiveTextEditor(follow),
		vscode.window.onDidChangeTextEditorSelection(notify),
		vscode.window.tabGroups.onDidChangeTabs(follow),
		vscode.window.tabGroups.onDidChangeTabGroups(syncDiffContext),
		vscode.window.onDidChangeVisibleTextEditors(follow),
	];
}

export function activate(context: vscode.ExtensionContext): void {
	extensionContext = context;
	completionOutput = vscode.window.createOutputChannel("NanoPi");
	context.subscriptions.push(completionOutput);
	context.subscriptions.push(
		vscode.commands.registerCommand("nanopi.openWebUi", () => {
			void openWebUi();
		}),
		vscode.commands.registerCommand("nanopi.openWebUiSidebar", async () => {
			await vscode.commands.executeCommand("workbench.view.extension.nanopi-sidebar");
		}),
		vscode.commands.registerCommand("nanopi.showLogs", () => {
			completionOutput?.show(true);
		}),
		vscode.commands.registerCommand("nanopi.diff.accept", (uri?: vscode.Uri) => answerDiff(uri, "allow_once")),
		vscode.commands.registerCommand("nanopi.diff.cancel", (uri?: vscode.Uri) => answerDiff(uri, "deny")),
		vscode.window.registerWebviewViewProvider("nanopi.webui.sidebar", sidebarProvider),
		// A panel restored after a window reload comes back as a bare panel: it
		// gets the same startup a fresh `Open Web UI` does, instead of an empty tab.
		vscode.window.registerWebviewPanelSerializer("nanopi.webui", {
			async deserializeWebviewPanel(panel) {
				const folder = targetFolder();
				if (folder === undefined) return;
				await showPanel(panelSurface(panel), folder.uri.fsPath, "editor");
			},
		}),
		vscode.languages.registerInlineCompletionItemProvider({ pattern: "**" }, inlineCompletionProvider()),
		vscode.workspace.registerTextDocumentContentProvider(CHANGE_SCHEME, changeContentProvider),
		vscode.workspace.onDidChangeWorkspaceFolders((event) => {
			for (const folder of event.removed) {
				void closeSession(folder.uri.fsPath);
				void servers.release(folder.uri.fsPath, COMPLETION_OWNER);
				void closeIdeChannel(folder.uri.fsPath);
			}
			for (const folder of event.added) void ideChannel(folder.uri.fsPath);
		}),
		...watchEditor(),
	);
	// A folder that is already open at activation needs its channel too: the only
	// consumer may be a `nanopi` typed in the integrated terminal, which starts
	// nothing that would open one.
	for (const folder of vscode.workspace.workspaceFolders ?? []) void ideChannel(folder.uri.fsPath);
}

export async function deactivate(): Promise<void> {
	await Promise.all([...sessions.keys()].map((key) => closeSession(key)));
	await servers.stopAll();
	for (const folder of [...ideChannels.keys()]) await closeIdeChannel(folder);
	extensionContext?.environmentVariableCollection.clear();
	extensionContext = undefined;
}
