import * as vscode from "vscode";
import { CHANGE_SCHEME, changeDocumentKey, changeSides, changeTitle, fetchFileChange } from "./change-diff.ts";
import { promptAround, requestCompletion } from "./completion.ts";
import { IDE_ENDPOINT_ENV, startIdeChannel } from "./ide-channel.ts";
import { buildIdeContext, type IdeContextSnapshot } from "./ide-context.ts";
import { buildPanelDocument, loadingDocument, OPEN_DIFF_MESSAGE } from "./panel-html.ts";
import { startWebui } from "./supervisor.ts";
import { WorkspaceServers } from "./workspace-servers.ts";

// One `nanopi webui` child per workspace folder, shared by the webview panel and
// the inline completion provider. Opening the panel again reveals the same
// server instead of starting a second one on a second port; the child stops
// when neither the panel nor an editor in that folder needs it.
//
// Every child is started with an IDE channel of its own: a loopback listener
// created here, whose URL and token go into that child's environment
// (`NANOPI_IDE_ENDPOINT`). The CLI pulls the editor's open files from it once
// per run, and the listener dies with the child. A session the editor did not
// start has no channel and no editor state.

interface WorkspaceSession {
	panel: vscode.WebviewPanel;
	/** This panel's owner id in `WorkspaceServers`. Unique per panel, not a shared
	 * constant: a panel closed while its child starts releases its own id, and a
	 * panel reopened in the same folder must keep the child it took over. */
	owner: string;
}

const sessions = new Map<string, WorkspaceSession>();
const COMPLETION_OWNER = "completion";
let nextPanelOwner = 0;
const servers = new WorkspaceServers((cwd) => startChild(cwd));

/**
 * The document texts behind the change diff views, keyed by the document's
 * path and query. One entry per side of one opened diff; the oldest pairs are
 * dropped once a handful are open, which the next diff opening replaces anyway.
 */
const changedTexts = new Map<string, string>();

function targetFolder(): vscode.WorkspaceFolder | undefined {
	const active = vscode.window.activeTextEditor?.document.uri;
	const folder = active === undefined ? undefined : vscode.workspace.getWorkspaceFolder(active);
	return folder ?? vscode.workspace.workspaceFolders?.[0];
}

function executable(): string {
	return vscode.workspace.getConfiguration("nanopi").get<string>("executable") || "nanopi";
}

/**
 * Start one CLI child together with the channel it reads its editor state
 * from.
 *
 * The channel is up before the child is spawned and closed when the child
 * stops (its last owner released, or the extension deactivating): the token it
 * hands out is that child's alone and never outlives it.
 */
async function startChild(cwd: string) {
	const channel = await startIdeChannel({ snapshot: () => editorSnapshot(cwd) });
	try {
		const child = await startWebui({
			command: executable(),
			cwd,
			env: { ...process.env, [IDE_ENDPOINT_ENV]: channel.endpoint },
		});
		return {
			url: child.url,
			pid: child.pid,
			stop: async () => {
				try {
					await child.stop();
				} finally {
					await channel.close();
				}
			},
		};
	} catch (error) {
		await channel.close();
		throw error;
	}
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
	return buildIdeContext(paths, active);
}

/**
 * Open one pending change in the editor's diff view: the file as it is on disk
 * on the left, the text the call would leave behind on the right.
 *
 * Both sides are virtual documents, so nothing is written and the approval gate
 * keeps holding the change. The right-hand text comes from the daemon on
 * demand, which is why this is a click and not something every card does.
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
	const leftUri = vscode.Uri.from({ scheme: CHANGE_SCHEME, path: left.path, query: left.query });
	const rightUri = vscode.Uri.from({ scheme: CHANGE_SCHEME, path: right.path, query: right.query });
	// `preserveFocus` keeps the caret in the webview panel: the diff is what the
	// user looks at while deciding, but the buttons are what they click.
	await vscode.commands.executeCommand("vscode.diff", leftUri, rightUri, changeTitle(change.path), {
		viewColumn: vscode.ViewColumn.Beside,
		preserveFocus: true,
		preview: true,
	});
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

async function closeSession(key: string, panel?: vscode.WebviewPanel): Promise<void> {
	const session = sessions.get(key);
	if (session === undefined) return;
	// A panel that is already gone must not take a newer panel's session with it.
	if (panel !== undefined && session.panel !== panel) return;
	sessions.delete(key);
	session.panel.dispose();
	await servers.release(key, session.owner);
}

async function openWebUi(): Promise<void> {
	const folder = targetFolder();
	if (folder === undefined) {
		void vscode.window.showErrorMessage("NanoPi needs an open workspace folder.");
		return;
	}
	const key = folder.uri.fsPath;
	const existing = sessions.get(key);
	if (existing !== undefined) {
		existing.panel.reveal();
		return;
	}

	const panel = vscode.window.createWebviewPanel("nanopi.webui", "NanoPi", vscode.ViewColumn.Active, {
		// Required, not optional: VS Code puts `allow-scripts` into the sandbox of
		// the frame it writes the webview document into only when this is true, and
		// whatever a frame is sandboxed without its children inherit. The iframe
		// below would load the webui's HTML but run none of its JavaScript, and the
		// webui is a SPA that reads the token from the URL before it renders.
		//
		// The document's one script of its own is the diff bridge (`panel-html.ts`):
		// it forwards a `nanopi:open-diff` message from the webui's origin and never
		// reads the iframe's URL, so the launch token stays out of a script context
		// here. The nested frame's script is the webui's own document and our CSP
		// does not apply to it.
		enableScripts: true,
		retainContextWhenHidden: true,
	});
	panel.webview.html = loadingDocument().html;

	const owner = `panel:${++nextPanelOwner}`;
	// Claimed before the child starts: a second `Open Web UI` during the CLI
	// cold start would otherwise pass the `sessions.get(key)` check above and
	// spawn a second server. The placeholder reveals the loading panel instead.
	sessions.set(key, { panel, owner });

	// Registered before the child starts: closing the panel during startup has
	// to stop the server too, not leak it until the window exits.
	let disposed = false;
	panel.onDidDispose(() => {
		disposed = true;
		void closeSession(key, panel);
	});
	panel.webview.onDidReceiveMessage((message: unknown) => {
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
	if (server === undefined || disposed || sessions.get(key)?.panel !== panel) {
		// Failed, or the panel was closed / replaced while the child was starting.
		if (sessions.get(key)?.panel === panel) sessions.delete(key);
		await servers.release(key, owner);
		if (!disposed) panel.dispose();
		return;
	}

	panel.webview.html = buildPanelDocument(server.url).html;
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

export function activate(context: vscode.ExtensionContext): void {
	completionOutput = vscode.window.createOutputChannel("NanoPi");
	context.subscriptions.push(completionOutput);
	context.subscriptions.push(
		vscode.commands.registerCommand("nanopi.openWebUi", () => {
			void openWebUi();
		}),
		vscode.languages.registerInlineCompletionItemProvider({ pattern: "**" }, inlineCompletionProvider()),
		vscode.workspace.registerTextDocumentContentProvider(CHANGE_SCHEME, changeContentProvider),
		vscode.workspace.onDidChangeWorkspaceFolders((event) => {
			for (const folder of event.removed) {
				void closeSession(folder.uri.fsPath);
				void servers.release(folder.uri.fsPath, COMPLETION_OWNER);
			}
		}),
	);
}

export async function deactivate(): Promise<void> {
	await Promise.all([...sessions.keys()].map((key) => closeSession(key)));
	await servers.stopAll();
}
