import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import {
	acceptedContent,
	answerPendingChange,
	CHANGE_SCHEME,
	type ChangeIdentity,
	changeDocumentKey,
	changeSides,
	changeStillPending,
	changeTitle,
	fetchFileChange,
	type OpenDiff,
	OpenDiffs,
	UPDATE_FOR_SNAPSHOT_APPROVAL,
} from "./change-diff.ts";
import { UTF8_BOM } from "./change-document-encoding.ts";
import { ChangeDocuments } from "./change-documents.ts";
import { type CompletionProvider, promptAround, requestCompletion } from "./completion.ts";
import {
	type ContextItem,
	commentContextItem,
	pickWorkspaceTerminal,
	selectionContextItem,
	selectionLineRange,
	terminalContextItem,
} from "./context-item.ts";
import { IDE_ENDPOINT_ENV, type IdeChannel, startIdeChannel } from "./ide-channel.ts";
import { buildIdeContext, type IdeContextSnapshot, type IdeCursor } from "./ide-context.ts";
import { buildPanelDocument, loadingDocument, OPEN_DIFF_MESSAGE, statusDocument } from "./panel-html.ts";
import { externalWebuiUrl, needsForwarding } from "./remote-url.ts";
import { startWebui, type WebuiServer } from "./supervisor.ts";
import { startTerminalTracker, type TerminalTracker, terminalSelectionText } from "./terminal-tracker.ts";
import { WorkspaceServers } from "./workspace-servers.ts";

// One `nanopi webui` child per workspace folder, shared by the webview panel,
// the side bar view and the inline completion provider. Opening the panel again
// reveals the same server instead of starting a second one on a second port;
// the child stops when neither the panel, the side bar nor an editor in that
// folder needs it.
//
// Each workspace folder owns a loopback IDE channel. Its child and integrated
// terminals both receive the same NANOPI_IDE_ENDPOINT until the folder closes.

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
	onDidDispose(listener: () => void): vscode.Disposable;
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
	kind: "editor" | "sidebar";
	folderUri: string;
	/** This webview's owner id in `WorkspaceServers`. Unique per webview, not a shared
	 * constant: a panel closed while its child starts releases its own id, and a
	 * panel reopened in the same folder must keep the child it took over. */
	owner: string;
	subscriptions: vscode.Disposable[];
	failed?: boolean;
	server?: WebuiServer;
	startup?: Promise<void>;
	/** The webui SPA inside the iframe has announced it is listening. */
	webuiReady?: boolean;
	draftId?: string;
	terminalPicker?: vscode.CancellationTokenSource;
	/** Keep context across view reloads until the composer acknowledges it. */
	pendingContext: Map<string, { item: ContextItem; draftId?: string; finish: (added: boolean) => void }>;
}

const sessions = new Map<string, WorkspaceSession>();
const COMPLETION_OWNER = "completion";
let nextPanelOwner = 0;
const servers = new WorkspaceServers(startChild, (cwd, server) => {
	const session = sessions.get(cwd);
	if (session?.server === server) showPanelFailure(session, "The NanoPi Web UI process stopped.");
});
const changeDocuments = new ChangeDocuments();
/** The open diff views, for the accept and cancel commands. */
const openDiffs = new OpenDiffs();
const answeringDiffs = new Set<OpenDiff>();
let diffPoll: ReturnType<typeof setTimeout> | undefined;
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
/** The integrated terminals' last shell-integration execution. */
let terminalTracker: TerminalTracker | undefined;
/** Gutter "+" comment threads feed the chat composer through this controller. */
let commentController: vscode.CommentController | undefined;
/** The extension context: the integrated terminals' environment collection lives on it. */
let extensionContext: vscode.ExtensionContext | undefined;

function targetFolder(): vscode.WorkspaceFolder | undefined {
	const active = vscode.window.activeTextEditor?.document.uri;
	const folder = active === undefined ? undefined : vscode.workspace.getWorkspaceFolder(active);
	return folder ?? vscode.workspace.workspaceFolders?.[0];
}

/** The plugin-SKU bundle shipped inside the VSIX, when this installation carries one. */
function bundledExecutable(): string | undefined {
	if (extensionContext === undefined) return undefined;
	const candidate = join(extensionContext.extensionUri.fsPath, "dist", "nanopi.js");
	return existsSync(candidate) ? candidate : undefined;
}

/**
 * How to start the CLI: an explicit `nanopi.executable` setting wins, then the
 * bundle shipped in the VSIX (run through node), then the setting's default on
 * PATH.
 */
function launchCommand(): { command: string; commandArgs?: string[] } {
	const configuration = vscode.workspace.getConfiguration("nanopi");
	const explicit = configuration.inspect<string>("executable");
	const configured = explicit?.workspaceValue ?? explicit?.globalValue;
	if (configured) return { command: configured };
	const bundled = bundledExecutable();
	if (bundled !== undefined) return { command: "node", commandArgs: [bundled] };
	return { command: configuration.get<string>("executable") || "nanopi" };
}

/** The environment changes for this workspace folder's integrated terminals. */
function terminalCollection(folder: vscode.WorkspaceFolder): vscode.EnvironmentVariableCollection | undefined {
	const collection = extensionContext?.environmentVariableCollection.getScoped({ workspaceFolder: folder });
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
 * environment variable tells a hand-started CLI how to find the editor.
 */
function ideChannel(folderPath: string): Promise<IdeChannel | undefined> {
	let channel = ideChannels.get(folderPath);
	if (channel === undefined) {
		const folder = vscode.workspace.workspaceFolders?.find((entry) => entry.uri.fsPath === folderPath);
		if (!folder) return Promise.resolve(undefined);
		const pending = startIdeChannel({ snapshot: () => editorSnapshot(folderPath) }).then(
			async (started) => {
				if (ideChannels.get(folderPath) !== pending) {
					await started.close();
					return undefined;
				}
				terminalCollection(folder)?.replace(IDE_ENDPOINT_ENV, started.endpoint, {
					applyAtProcessCreation: true,
					applyAtShellIntegration: true,
				});
				return started;
			},
			() => {
				if (ideChannels.get(folderPath) === pending) ideChannels.delete(folderPath);
				return undefined;
			},
		);
		ideChannels.set(folderPath, pending);
		channel = pending;
	}
	return channel;
}

/** Close one folder's channel and take its endpoint out of that folder's terminals. */
async function closeIdeChannel(folderPath: string, removedFolder?: vscode.WorkspaceFolder): Promise<void> {
	const pending = ideChannels.get(folderPath);
	if (pending === undefined) return;
	ideChannels.delete(folderPath);
	const folder = removedFolder ?? vscode.workspace.workspaceFolders?.find((entry) => entry.uri.fsPath === folderPath);
	if (folder) terminalCollection(folder)?.delete(IDE_ENDPOINT_ENV);
	await (await pending)?.close();
}

/** Start a CLI child with the same editor channel the integrated terminals use. */
async function startChild(cwd: string) {
	const channel = await ideChannel(cwd);
	return startWebui({
		...launchCommand(),
		cwd,
		env: channel === undefined ? { ...process.env } : { ...process.env, [IDE_ENDPOINT_ENV]: channel.endpoint },
	});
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

/** Open the pending card's snapshot and a writable in-memory draft. */
async function openChangeDiff(key: string, server: WebuiServer, identity: ChangeIdentity): Promise<void> {
	if (servers.peek(key) !== server) return;
	const change = await fetchFileChange(server, identity);
	if (change === undefined) {
		void vscode.window.showInformationMessage("NanoPi: this change is no longer pending.");
		return;
	}
	if (servers.peek(key) !== server) return;
	const existing = [...openDiffs.values()].find(
		(item) =>
			item.server === server &&
			item.identity.sessionId === identity.sessionId &&
			item.identity.requestId === identity.requestId,
	);
	if (existing) {
		await showChangeDiff(existing);
		return;
	}
	const { left, right } = changeSides(change, randomUUID());
	const leftKey = changeDocumentKey(left.path, left.query);
	const rightKey = changeDocumentKey(right.path, right.query);
	const leftUri = changeUri(left);
	const rightUri = changeUri(right);
	changeDocuments.add(leftUri, change.before, true);
	changeDocuments.add(rightUri, change.after, false);
	const diff: OpenDiff = {
		leftKey,
		rightKey,
		left,
		right,
		folder: key,
		server,
		identity: { ...identity, snapshotApproval: change.snapshotApproval },
		title: changeTitle(change.path),
		initialText: "",
		bom: change.after.startsWith(UTF8_BOM) ? UTF8_BOM : "",
	};
	// Registered before the tab opens: the tab events the open raises resolve the
	// diff by its document keys, and a diff not yet in the map would look like a
	// tab that is not ours.
	openDiffs.add(diff);
	try {
		const document = await vscode.workspace.openTextDocument(rightUri);
		diff.initialText = document.getText();
		await showChangeDiff(diff);
		if (change.snapshotApproval) scheduleDiffPoll();
		else void vscode.window.showInformationMessage(`NanoPi: ${UPDATE_FOR_SNAPSHOT_APPROVAL}`);
	} catch (error) {
		forgetDiff(diff);
		throw error;
	}
}

function changeUri(side: { path: string; query: string }): vscode.Uri {
	return vscode.Uri.from({ scheme: CHANGE_SCHEME, ...side });
}

async function showChangeDiff(diff: OpenDiff): Promise<void> {
	await vscode.commands.executeCommand("vscode.diff", changeUri(diff.left), changeUri(diff.right), diff.title, {
		viewColumn: vscode.ViewColumn.Beside,
		preserveFocus: true,
		preview: true,
	});
	syncDiffContext();
}

/** A failed send leaves the card answerable. A settled card detaches the draft. */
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
	if (!diff || answeringDiffs.has(diff)) return;
	answeringDiffs.add(diff);
	try {
		if (servers.peek(diff.folder) !== diff.server) throw new Error("the original Web UI process has stopped");
		const document = await vscode.workspace.openTextDocument(changeUri(diff.right));
		const content = acceptedContent(diff.initialText, document.getText(), diff.bom);
		const result = await answerPendingChange(diff.server, diff.identity, {
			decision,
			...(decision === "allow_once" && content !== undefined ? { content } : {}),
		});
		forgetDiff(diff);
		if (result === "stale") {
			void vscode.window.showInformationMessage(
				"NanoPi: this change is no longer pending. The diff is still available as a draft.",
			);
		} else if (decision === "deny" && content !== undefined) {
			const draft = await vscode.workspace.openTextDocument({ content, language: document.languageId });
			await vscode.window.showTextDocument(draft, { preview: false });
		}
	} finally {
		answeringDiffs.delete(diff);
	}
}

function forgetDiff(diff: OpenDiff): void {
	openDiffs.remove(diff);
	for (const uri of [changeUri(diff.left), changeUri(diff.right)]) forgetClosedDocument(uri);
	syncDiffContext();
}

function tabDocuments(input: unknown): vscode.Uri[] {
	if (input instanceof vscode.TabInputTextDiff) return [input.original, input.modified];
	if (input instanceof vscode.TabInputText) return [input.uri];
	return [];
}

function forgetClosedDocument(uri: vscode.Uri): void {
	if (uri.scheme !== CHANGE_SCHEME) return;
	const openTab = vscode.window.tabGroups.all.some((group) =>
		group.tabs.some((tab) => tabDocuments(tab.input).some((document) => document.toString() === uri.toString())),
	);
	if (openTab) return;
	const diff = openDiffs.find(changeDocumentKey(uri.path, uri.query));
	if (diff) forgetDiff(diff);
	changeDocuments.remove(uri);
}

function scheduleDiffPoll(): void {
	if (diffPoll !== undefined || ![...openDiffs.values()].some((diff) => diff.identity.snapshotApproval)) return;
	diffPoll = setTimeout(async () => {
		await Promise.all(
			[...openDiffs.values()].map(async (diff) => {
				if (!diff.identity.snapshotApproval || answeringDiffs.has(diff)) return;
				const pending =
					servers.peek(diff.folder) === diff.server &&
					(await changeStillPending(diff.server, diff.identity).catch(() => true));
				if (!pending && !answeringDiffs.has(diff)) forgetDiff(diff);
			}),
		);
		diffPoll = undefined;
		scheduleDiffPoll();
	}, 2_000);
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
	const focused =
		changeDiffOf(vscode.window.tabGroups.activeTabGroup.activeTab?.input)?.identity.snapshotApproval === true;
	// One click can raise several tab events at once (the diff tab closing is a
	// tab event, an editor event and a group event), and each of them would send
	// its own `setContext`. Only a change of value is worth sending.
	if (focused === diffContext) return;
	diffContext = focused;
	void vscode.commands.executeCommand("setContext", "nanopi.diff.focused", focused);
}

/** The change document the active editor shows, for a command called without a URI. */
function activeChangeDocumentKey(): string | undefined {
	return changeDiffOf(vscode.window.tabGroups.activeTabGroup.activeTab?.input)?.rightKey;
}

async function closeSession(key: string, surface?: Surface): Promise<void> {
	const session = sessions.get(key);
	if (session === undefined) return;
	// A webview that is already gone must not take a newer one's session with it.
	if (surface !== undefined && session.surface !== surface) return;
	sessions.delete(key);
	await releaseSession(key, session, true);
}

async function releaseSession(key: string, session: WorkspaceSession, disposeSurface: boolean): Promise<void> {
	session.terminalPicker?.cancel();
	for (const delivery of session.pendingContext.values()) delivery.finish(false);
	for (const subscription of session.subscriptions) subscription.dispose();
	if (disposeSurface) session.surface.dispose();
	await servers.release(key, session.owner);
}

/**
 * The webview options every surface uses: scripts on, because VS Code puts
 * `allow-scripts` into the sandbox of the frame it writes the webview document
 * into only when this is true, and the nested webui iframe inherits its
 * parent's sandbox tokens. With scripts off the webui's SPA loads and never
 * runs, and the panel is blank.
 */
const WEBVIEW_OPTIONS: vscode.WebviewOptions = { enableScripts: true };

function showPanelFailure(session: WorkspaceSession, message: string): void {
	session.failed = true;
	session.webuiReady = false;
	session.draftId = undefined;
	session.terminalPicker?.cancel();
	for (const delivery of session.pendingContext.values()) delivery.finish(false);
	session.surface.webview.html = statusDocument(message, { folderUri: session.folderUri, retry: true }).html;
}

/** Wrap a host payload for the panel document's bridge to forward into the webui iframe. */
function postHostPayload(session: WorkspaceSession, payload: unknown): void {
	void session.surface.webview.postMessage({ source: "nanopi-host", payload });
}

function flushContext(session: WorkspaceSession): void {
	const draftId = session.draftId;
	if (!session.webuiReady || !draftId) return;
	for (const [requestId, entry] of session.pendingContext) {
		entry.draftId ??= draftId;
		if (entry.draftId !== draftId) {
			entry.finish(false);
			continue;
		}
		postHostPayload(session, { type: "nanopi:add-context", requestId, draftId, item: entry.item });
	}
}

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
		if (existing.surface === surface && !existing.failed) return;
		if (existing.surface !== surface && kind === "editor") {
			// The webui is already on screen somewhere it can be revealed.
			existing.surface.reveal();
			return;
		}
	}

	const folderUri = vscode.workspace.workspaceFolders?.find((folder) => folder.uri.fsPath === key)?.uri.toString();
	if (folderUri === undefined) return;
	surface.webview.options = WEBVIEW_OPTIONS;
	surface.webview.html = loadingDocument({ folderUri }).html;
	const owner = `panel:${kind}:${++nextPanelOwner}`;
	// Claimed before the child starts: a second `Open Web UI` during the CLI
	// cold start would otherwise pass the lookup above and spawn a second server.
	// The placeholder reveals the loading panel instead.
	const session: WorkspaceSession = { surface, owner, kind, folderUri, subscriptions: [], pendingContext: new Map() };
	sessions.set(key, session);
	const startup = servers.acquire(key, owner);
	if (existing) void releaseSession(key, existing, existing.surface !== surface);

	session.subscriptions.push(surface.onDidDispose(() => void closeSession(key, surface)));
	session.subscriptions.push(
		surface.webview.onDidReceiveMessage((message: unknown) => {
			if (!message || typeof message !== "object") return;
			const data = message as {
				type?: unknown;
				sessionId?: unknown;
				requestId?: unknown;
				draftId?: unknown;
				accepted?: unknown;
			};
			if (data.type === "retry" && kind === "editor" && session.failed) {
				void showPanel(surface, key, kind);
				return;
			}
			if (session.failed) return;
			if (data.type === "nanopi:embed-ready" && typeof data.draftId === "string") {
				if (session.draftId !== data.draftId) session.terminalPicker?.cancel();
				session.draftId = data.draftId;
				session.webuiReady = true;
				postHostPayload(session, { type: "nanopi:host-ready", draftId: data.draftId });
				flushContext(session);
				return;
			}
			if (data.type === "nanopi:context-received" && typeof data.requestId === "string") {
				const entry = session.pendingContext.get(data.requestId);
				if (entry?.draftId && entry.draftId === data.draftId) entry.finish(data.accepted === true);
				return;
			}
			if (data.type === "nanopi:pick-terminal") {
				if (typeof data.requestId !== "string" || typeof data.draftId !== "string") return;
				void pickTerminalForDraft(session, data.requestId, data.draftId).catch((error: unknown) => {
					void vscode.window.showErrorMessage(`NanoPi: could not choose a terminal: ${String(error)}`);
				});
				return;
			}
			if (data.type !== OPEN_DIFF_MESSAGE) return;
			if (!session.server || typeof data.sessionId !== "string" || typeof data.requestId !== "number") return;
			void openChangeDiff(key, session.server, { sessionId: data.sessionId, requestId: data.requestId }).catch(
				(error: unknown) => {
					void vscode.window.showErrorMessage(`NanoPi: ${error instanceof Error ? error.message : String(error)}`);
				},
			);
		}),
	);

	session.startup = startup.then(async (server) => {
		if (sessions.get(key) !== session) return;
		if (!server?.running) {
			showPanelFailure(session, "Could not start NanoPi. Check the nanopi.executable setting and try again.");
			return;
		}

		session.server = server;
		const url = await panelUrl(server.url);
		if (sessions.get(key) !== session || !server.running) return;
		if (url === undefined) {
			showPanelFailure(session, "VS Code could not forward the NanoPi Web UI port.");
			return;
		}
		surface.webview.html = buildPanelDocument(url, { folderUri }).html;
	});
	await session.startup;
}

/**
 * The URL the iframe loads.
 *
 * In a local window that is the loopback launch URL. In a remote window (SSH,
 * Dev Container, WSL, tunnels) the webview renders on the client machine while
 * the child listens on the remote loopback, and the raw address would point the
 * iframe at the client's own port; `asExternalUri` asks the editor to forward
 * the port. Validate the forwarded URL before rendering an iframe with the token.
 */
async function panelUrl(loopback: string): Promise<string | undefined> {
	if (!needsForwarding(vscode.env.remoteName)) return loopback;
	try {
		const forwarded = await vscode.env.asExternalUri(vscode.Uri.parse(loopback));
		return externalWebuiUrl(forwarded.toString(true), loopback);
	} catch {
		return undefined;
	}
}

async function openWebUiForFolder(
	folder: vscode.WorkspaceFolder,
	viewColumn: vscode.ViewColumn = vscode.ViewColumn.Active,
): Promise<WorkspaceSession | undefined> {
	const key = folder.uri.fsPath;
	const existing = sessions.get(key);
	if (existing !== undefined) {
		existing.surface.reveal(viewColumn);
		if (existing.failed) await showPanel(existing.surface, key, existing.kind);
		else await existing.startup;
		return sessions.get(key);
	}
	const panel = vscode.window.createWebviewPanel("nanopi.webui", "NanoPi", viewColumn, {
		...WEBVIEW_OPTIONS,
		retainContextWhenHidden: true,
	});
	await showPanel(panelSurface(panel), key, "editor");
	return sessions.get(key);
}

async function openWebUi(viewColumn: vscode.ViewColumn = vscode.ViewColumn.Active): Promise<void> {
	const folder = targetFolder();
	if (folder === undefined) {
		void vscode.window.showErrorMessage("NanoPi needs an open workspace folder.");
		return;
	}
	await openWebUiForFolder(folder, viewColumn);
}

function workspaceFolderForTerminal(terminal: vscode.Terminal): vscode.WorkspaceFolder | undefined {
	const cwd = (terminal.creationOptions as { cwd?: unknown }).cwd;
	if (typeof cwd === "string") {
		const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(cwd));
		if (folder !== undefined) return folder;
	} else if (cwd instanceof vscode.Uri) {
		const folder = vscode.workspace.getWorkspaceFolder(cwd);
		if (folder !== undefined) return folder;
	}
	return targetFolder();
}

function workspaceFolderForCwd(cwd: string): vscode.WorkspaceFolder | undefined {
	const uri = /^[a-z][a-z\d+.-]*:\/\//i.test(cwd) ? vscode.Uri.parse(cwd) : vscode.Uri.file(cwd);
	return vscode.workspace.getWorkspaceFolder(uri);
}

async function pickTerminalForDraft(session: WorkspaceSession, requestId: string, draftId: string): Promise<void> {
	if (!session.webuiReady || session.draftId !== draftId || session.failed) return;
	session.terminalPicker?.cancel();
	const picker = new vscode.CancellationTokenSource();
	session.terminalPicker = picker;
	let item: ContextItem | undefined;
	try {
		item = await pickWorkspaceTerminal(
			() => terminalTracker?.snapshot() ?? [],
			(cwd) => workspaceFolderForCwd(cwd)?.uri.toString() === session.folderUri,
			(choices) => {
				if (choices.length) {
					return vscode.window.showQuickPick(
						choices,
						{ placeHolder: "NanoPi: choose a terminal to attach" },
						picker.token,
					);
				}
				void vscode.window.showInformationMessage("NanoPi: no terminal output is available in this workspace.");
				return Promise.resolve(undefined);
			},
		);
	} finally {
		if (session.terminalPicker === picker) session.terminalPicker = undefined;
		if (!picker.token.isCancellationRequested && session.draftId === draftId && session.webuiReady) {
			postHostPayload(session, { type: "nanopi:terminal-picked", requestId, draftId, item });
		}
		picker.dispose();
	}
}

async function pushContextToChat(
	folder: vscode.WorkspaceFolder,
	item: ContextItem,
	target = { draftId: sessions.get(folder.uri.fsPath)?.draftId },
): Promise<boolean> {
	const session = await openWebUiForFolder(folder, vscode.ViewColumn.Beside);
	if (session === undefined) {
		void vscode.window.showErrorMessage("NanoPi needs an open workspace folder.");
		return false;
	}
	if (session.failed || !session.server?.running) {
		void vscode.window.showErrorMessage("NanoPi: the Web UI failed to start. Retry it from the panel.");
		return false;
	}
	const requestId = randomUUID();
	const added = await new Promise<boolean>((resolve) => {
		const finish = (received: boolean) => {
			clearTimeout(timer);
			session.pendingContext.delete(requestId);
			resolve(received);
		};
		const timer = setTimeout(() => finish(false), 5_000);
		session.pendingContext.set(requestId, { item, finish, draftId: target.draftId });
		flushContext(session);
	});
	if (!added)
		void vscode.window.showWarningMessage(
			"NanoPi: the Web UI did not receive the context. Try again from the editor.",
		);
	return added;
}

async function addSelectionToChat(): Promise<void> {
	const active = vscode.window.activeTextEditor;
	if (active === undefined) {
		void vscode.window.showInformationMessage("NanoPi: open a text editor and select code first.");
		return;
	}
	if (active.selection.isEmpty) {
		void vscode.window.showInformationMessage("NanoPi: select code to add to chat.");
		return;
	}
	const folder = vscode.workspace.getWorkspaceFolder(active.document.uri) ?? targetFolder();
	if (folder === undefined) {
		void vscode.window.showErrorMessage("NanoPi needs an open workspace folder.");
		return;
	}
	const range = new vscode.Range(active.selection.start, active.selection.end);
	const lines = selectionLineRange(range.start, range.end);
	const item = selectionContextItem({
		path: vscode.workspace.asRelativePath(active.document.uri, false),
		...lines,
		language: active.document.languageId,
		text: active.document.getText(range),
	});
	await pushContextToChat(folder, item);
}

async function addTerminalSelectionToChat(): Promise<void> {
	const terminal = vscode.window.activeTerminal;
	if (terminal === undefined) {
		void vscode.window.showInformationMessage("NanoPi: focus a terminal first.");
		return;
	}
	const snapshot = terminalTracker?.snapshotFor(terminal);
	const folder =
		(snapshot?.cwd ? workspaceFolderForCwd(snapshot.cwd) : undefined) ?? workspaceFolderForTerminal(terminal);
	if (folder === undefined) {
		void vscode.window.showErrorMessage("NanoPi needs an open workspace folder.");
		return;
	}
	const target = { draftId: sessions.get(folder.uri.fsPath)?.draftId };
	let selection = terminalSelectionText(terminal);
	let fromClipboard = false;
	if (selection === undefined && !("selection" in terminal)) {
		// Older hosts provide no read-only terminal selection API. The user can
		// copy it themselves and explicitly choose to attach the clipboard text.
		const takeClipboard = "Attach Clipboard Text";
		const choice = await vscode.window.showInformationMessage(
			"NanoPi: copy terminal text first to attach it from the clipboard.",
			takeClipboard,
			...(snapshot?.shellIntegration ? ["Attach Latest Output"] : []),
		);
		if (!choice) return;
		if (choice === takeClipboard) {
			selection = await Promise.resolve(vscode.env.clipboard.readText()).catch(() => "");
			if (!selection) {
				void vscode.window.showWarningMessage("NanoPi: the clipboard has no text to attach.");
				return;
			}
			fromClipboard = true;
		}
	}
	if (selection === undefined && !snapshot?.shellIntegration) {
		void vscode.window.showWarningMessage(
			"NanoPi: terminal shell integration is not available in this terminal, so its output cannot be captured. Select terminal text to attach it instead.",
		);
		return;
	}
	const item = terminalContextItem({
		name: fromClipboard ? "Clipboard" : terminal.name,
		cwd: fromClipboard ? undefined : snapshot?.cwd,
		command: fromClipboard ? undefined : snapshot?.command,
		exitCode: fromClipboard ? undefined : snapshot?.exitCode,
		output: selection ?? snapshot?.output ?? "",
		running: fromClipboard ? undefined : snapshot?.running,
		truncated: selection === undefined && snapshot?.truncated === true,
		source: selection === undefined ? "output" : "selection",
	});
	await pushContextToChat(folder, item, target);
}

function commentForSelection(): void {
	const editor = vscode.window.activeTextEditor;
	if (editor === undefined) {
		void vscode.window.showInformationMessage("NanoPi: open a text editor first.");
		return;
	}
	if (commentController === undefined) return;
	const range = editor.selection.isEmpty
		? editor.document.lineAt(editor.selection.active.line).range
		: new vscode.Range(editor.selection.start, editor.selection.end);
	const thread = commentController.createCommentThread(editor.document.uri, range, []);
	thread.canReply = true;
	thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
	thread.contextValue = "nanopi.comment";
}

async function addCommentToChat(reply: vscode.CommentReply | undefined): Promise<void> {
	if (reply === undefined) return;
	const instruction = reply.text.trim();
	if (!instruction) {
		void vscode.window.showInformationMessage("NanoPi: type a comment before adding it to chat.");
		return;
	}
	const folder = vscode.workspace.getWorkspaceFolder(reply.thread.uri) ?? targetFolder();
	if (folder === undefined) {
		void vscode.window.showErrorMessage("NanoPi needs an open workspace folder.");
		return;
	}
	const target = { draftId: sessions.get(folder.uri.fsPath)?.draftId };
	let document: vscode.TextDocument;
	try {
		document = await vscode.workspace.openTextDocument(reply.thread.uri);
	} catch (error) {
		void vscode.window.showErrorMessage(
			`NanoPi: could not open the commented file: ${error instanceof Error ? error.message : String(error)}`,
		);
		return;
	}
	let range = reply.thread.range;
	if (range.isEmpty) {
		const lineIndex = Math.max(0, Math.min(range.start.line, Math.max(0, document.lineCount - 1)));
		range = document.lineAt(lineIndex).range;
	}
	const lines = selectionLineRange(range.start, range.end);
	const item = commentContextItem({
		path: vscode.workspace.asRelativePath(reply.thread.uri, false),
		...lines,
		language: document.languageId,
		text: document.getText(range),
		comment: instruction,
	});
	if (await pushContextToChat(folder, item, target)) {
		try {
			reply.thread.dispose();
		} catch {
			// The thread may already have been closed from the editor.
		}
	}
}

/**
 * Inline completion: builds (prefix, suffix) around the cursor and asks the
 * workspace's webui server. VS Code calls this after every pause in typing, so
 * a failed or empty answer produces nothing rather than an error notification.
 */
function inlineCompletionProvider(): vscode.InlineCompletionItemProvider {
	return {
		async provideInlineCompletionItems(document, position, _context, token) {
			if (token.isCancellationRequested || /^(1|true|yes)$/i.test(process.env.NANOPI_OFFLINE ?? ""))
				return undefined;
			if (!vscode.workspace.getConfiguration("nanopi").get<boolean>("inlineCompletion", true)) return undefined;
			const folder = vscode.workspace.getWorkspaceFolder(document.uri);
			if (folder === undefined) return undefined;
			const offset = document.offsetAt(position);
			const controller = new AbortController();
			const cancel = token.onCancellationRequested(() => controller.abort());
			const settingsChanged = vscode.workspace.onDidChangeConfiguration((event) => {
				if (
					event.affectsConfiguration("nanopi.inlineCompletion") ||
					event.affectsConfiguration("nanopi.inlineCompletionProvider")
				) {
					controller.abort();
				}
			});
			try {
				const server = await servers.acquire(folder.uri.fsPath, COMPLETION_OWNER);
				if (server === undefined || controller.signal.aborted || token.isCancellationRequested) return undefined;
				const provider = vscode.workspace
					.getConfiguration("nanopi")
					.get<CompletionProvider | "settings">("inlineCompletionProvider", "settings");
				const prompt = {
					...promptAround(document.getText(), offset),
					// Keep the filename relative to the workspace folder the server runs in.
					filename: vscode.workspace.asRelativePath(document.uri, false),
					language: document.languageId,
				};
				const result = await requestCompletion(server, prompt, {
					provider: provider === "settings" ? undefined : provider,
					signal: controller.signal,
				});
				if (controller.signal.aborted) return undefined;
				if (result.error) completionOutput?.appendLine(`completion failed: ${result.error}`);
				if (!result.text) return undefined;
				// The insert range must stay on one line; the suggestion's own newlines
				// are part of `insertText`.
				return [new vscode.InlineCompletionItem(result.text, new vscode.Range(position, position))];
			} finally {
				cancel.dispose();
				settingsChanged.dispose();
			}
		},
	};
}

let completionOutput: vscode.OutputChannel | undefined;

let sidebar: { view: vscode.WebviewView; surface: Surface } | undefined;

function showSidebar(): void {
	if (!sidebar) return;
	const { surface } = sidebar;
	const existing = [...sessions].find(([, session]) => session.surface === surface);
	if (!sidebar.view.visible) {
		if (existing) {
			existing[1].webuiReady = false;
			existing[1].terminalPicker?.cancel();
		}
		return;
	}
	if (existing && !existing[1].failed) postHostPayload(existing[1], { type: "nanopi:host-probe" });
	const key = existing?.[0] ?? targetFolder()?.uri.fsPath;
	if (key === undefined) {
		surface.webview.html = statusDocument("Open a workspace folder to start NanoPi.", { retry: true }).html;
		return;
	}
	void showPanel(surface, key, "sidebar");
}

/** The side bar view: the same webui the panel shows, in an Activity Bar container. */
const sidebarProvider: vscode.WebviewViewProvider = {
	resolveWebviewView(view) {
		const binding = { view, surface: viewSurface(view) };
		sidebar = binding;
		view.webview.options = WEBVIEW_OPTIONS;
		const visibility = view.onDidChangeVisibility(showSidebar);
		const retry = view.webview.onDidReceiveMessage((message: unknown) => {
			if (message && typeof message === "object" && "type" in message && message.type === "retry") showSidebar();
		});
		view.onDidDispose(() => {
			visibility.dispose();
			retry.dispose();
			if (sidebar === binding) sidebar = undefined;
		});
		showSidebar();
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
		vscode.window.tabGroups.onDidChangeTabs((event) => {
			for (const tab of event.closed) {
				for (const uri of tabDocuments(tab.input)) forgetClosedDocument(uri);
			}
			follow();
		}),
		vscode.window.tabGroups.onDidChangeTabGroups(syncDiffContext),
		vscode.window.onDidChangeVisibleTextEditors(follow),
	];
}

export function activate(context: vscode.ExtensionContext): void {
	extensionContext = context;
	completionOutput = vscode.window.createOutputChannel("NanoPi");
	context.subscriptions.push(completionOutput);
	terminalTracker = startTerminalTracker();
	context.subscriptions.push({ dispose: () => terminalTracker?.dispose() });
	commentController = vscode.comments.createCommentController("nanopi", "NanoPi");
	commentController.options = {
		prompt: "Add a comment for NanoPi",
		placeHolder: "Describe what NanoPi should do here…",
	};
	commentController.commentingRangeProvider = {
		provideCommentingRanges(document, token) {
			if (token.isCancellationRequested) return [];
			if (document.uri.scheme !== "file" || vscode.workspace.getWorkspaceFolder(document.uri) === undefined)
				return [];
			if (document.lineCount === 0) return [];
			return [new vscode.Range(0, 0, document.lineCount - 1, 0)];
		},
	};
	context.subscriptions.push(commentController);
	context.subscriptions.push(
		vscode.commands.registerCommand("nanopi.openWebUi", () => {
			void openWebUi();
		}),
		vscode.commands.registerCommand("nanopi.openWebUiSidebar", async () => {
			await vscode.commands.executeCommand("workbench.view.extension.nanopi-sidebar");
			showSidebar();
		}),
		vscode.commands.registerCommand("nanopi.showLogs", () => {
			completionOutput?.show(true);
		}),
		vscode.commands.registerCommand("nanopi.diff.accept", (uri?: vscode.Uri) => answerDiff(uri, "allow_once")),
		vscode.commands.registerCommand("nanopi.diff.cancel", (uri?: vscode.Uri) => answerDiff(uri, "deny")),
		vscode.commands.registerCommand("nanopi.addSelectionToChat", () => {
			void addSelectionToChat();
		}),
		vscode.commands.registerCommand("nanopi.addTerminalSelectionToChat", () => {
			void addTerminalSelectionToChat();
		}),
		vscode.commands.registerCommand("nanopi.commentForSelection", () => {
			commentForSelection();
		}),
		vscode.commands.registerCommand("nanopi.addCommentToChat", (reply?: vscode.CommentReply) => {
			void addCommentToChat(reply);
		}),
		vscode.commands.registerCommand("nanopi.deleteCommentThread", (thread?: vscode.CommentThread) => {
			thread?.dispose();
		}),
		vscode.window.registerWebviewViewProvider("nanopi.webui.sidebar", sidebarProvider, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
		// A panel restored after a window reload comes back as a bare panel: it
		// gets the same startup a fresh `Open Web UI` does, instead of an empty tab.
		vscode.window.registerWebviewPanelSerializer("nanopi.webui", {
			async deserializeWebviewPanel(panel, state: unknown) {
				const uri = state && typeof state === "object" && "folderUri" in state ? state.folderUri : undefined;
				const folder = vscode.workspace.workspaceFolders?.find((entry) => entry.uri.toString() === uri);
				if (folder === undefined || sessions.has(folder.uri.fsPath)) {
					panel.dispose();
					return;
				}
				await showPanel(panelSurface(panel), folder.uri.fsPath, "editor");
			},
		}),
		vscode.languages.registerInlineCompletionItemProvider({ pattern: "**" }, inlineCompletionProvider()),
		vscode.workspace.registerFileSystemProvider(CHANGE_SCHEME, changeDocuments, { isCaseSensitive: true }),
		changeDocuments,
		vscode.workspace.onDidChangeWorkspaceFolders((event) => {
			for (const folder of event.removed) {
				void closeSession(folder.uri.fsPath);
				void servers.release(folder.uri.fsPath, COMPLETION_OWNER);
				void closeIdeChannel(folder.uri.fsPath, folder);
			}
			for (const folder of event.added) void ideChannel(folder.uri.fsPath);
			showSidebar();
		}),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("nanopi.executable")) showSidebar();
		}),
		...watchEditor(),
	);
	// A folder that is already open at activation needs its channel too: the only
	// consumer may be a `nanopi` typed in the integrated terminal, which starts
	// nothing that would open one.
	for (const folder of vscode.workspace.workspaceFolders ?? []) void ideChannel(folder.uri.fsPath);
}

export async function deactivate(): Promise<void> {
	if (diffPoll !== undefined) clearTimeout(diffPoll);
	for (const diff of openDiffs.values()) openDiffs.remove(diff);
	const activeSessions = [...sessions];
	sessions.clear();
	// VS Code owns panel persistence during reload. Release the child and the
	// listeners without closing the editor tab it is about to serialize.
	await Promise.all(activeSessions.map(([key, session]) => releaseSession(key, session, false)));
	await servers.stopAll();
	for (const folder of [...ideChannels.keys()]) await closeIdeChannel(folder);
	extensionContext?.environmentVariableCollection.clear();
	extensionContext = undefined;
	terminalTracker = undefined;
	commentController = undefined;
}
