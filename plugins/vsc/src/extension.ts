import * as vscode from "vscode";
import { promptAround, requestCompletion } from "./completion.ts";
import { buildIdeContext, type IdeContextSnapshot, ideContextKey, postIdeContext } from "./ide-context.ts";
import { buildPanelDocument, loadingDocument } from "./panel-html.ts";
import { startWebui } from "./supervisor.ts";
import { WorkspaceServers } from "./workspace-servers.ts";

// One `nanopi webui` child per workspace folder, shared by the webview panel and
// the inline completion provider. Opening the panel again reveals the same
// server instead of starting a second one on a second port; the child stops
// when neither the panel nor an editor in that folder needs it.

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
const servers = new WorkspaceServers((cwd) => startWebui({ command: executable(), cwd }));

function targetFolder(): vscode.WorkspaceFolder | undefined {
	const active = vscode.window.activeTextEditor?.document.uri;
	const folder = active === undefined ? undefined : vscode.workspace.getWorkspaceFolder(active);
	return folder ?? vscode.workspace.workspaceFolders?.[0];
}

function executable(): string {
	return vscode.workspace.getConfiguration("nanopi").get<string>("executable") || "nanopi";
}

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
		// This document still evaluates no script of its own: it carries an iframe
		// and a `default-src 'none'` CSP, so the token in the iframe URL stays out
		// of any script context here. The nested frame's script is the webui's own
		// document and our CSP does not apply to it.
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
	// A daemon just started for this folder: give it the editor's open files so
	// the first turn already sees them.
	scheduleIdePush();
}

/**
 * Tells the workspace's daemon which files the editor has open and which one is
 * active, so the model sees what the user is working in. A folder with no
 * running daemon is skipped, not started: reporting context must not spawn a
 * CLI child for a window whose user never opened the panel or completed in it.
 */
async function pushIdeContext(folder: vscode.WorkspaceFolder): Promise<void> {
	const key = folder.uri.fsPath;
	const server = servers.peek(key);
	if (server === undefined) {
		// No child right now: a later one starts empty and needs the snapshot again.
		idePosted.delete(key);
		return;
	}
	// An empty list is a report too: it is what clears the daemon's copy once the
	// last editor of the folder is closed.
	const snapshot = editorSnapshot(folder);
	const posted = ideContextKey(server, snapshot);
	if (idePosted.get(key) === posted) return;
	if (await postIdeContext(server, snapshot)) idePosted.set(key, posted);
}

/** Open editors of one folder, active file first, as workspace-relative paths. */
function editorSnapshot(folder: vscode.WorkspaceFolder): IdeContextSnapshot {
	const paths: string[] = [];
	let active: string | undefined;
	const activeUri = vscode.window.activeTextEditor?.document.uri;
	for (const group of vscode.window.tabGroups.all) {
		for (const tab of group.tabs) {
			// Only text editors: a settings page or an image tab has no path to report.
			if (!(tab.input instanceof vscode.TabInputText)) continue;
			const uri = tab.input.uri;
			if (uri.scheme !== "file" || vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath !== folder.uri.fsPath)
				continue;
			const relative = vscode.workspace.asRelativePath(uri, false);
			if (!paths.includes(relative)) paths.push(relative);
			if (activeUri !== undefined && uri.toString() === activeUri.toString()) active = relative;
		}
	}
	return buildIdeContext(paths, active);
}

/** The `ideContextKey` each folder's daemon last accepted, so an unchanged one is not re-posted. */
const idePosted = new Map<string, string>();

/** Push after the last change settles, so one tab switch is not three posts. */
let idePushTimer: NodeJS.Timeout | undefined;
function scheduleIdePush(): void {
	if (idePushTimer !== undefined) clearTimeout(idePushTimer);
	idePushTimer = setTimeout(() => {
		idePushTimer = undefined;
		for (const folder of vscode.workspace.workspaceFolders ?? []) void pushIdeContext(folder);
	}, IDE_PUSH_DEBOUNCE_MS);
}
const IDE_PUSH_DEBOUNCE_MS = 500;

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
			// The completion provider can be what brought the daemon up for a window
			// that never opened the panel, so the first request pushes the editor's
			// open files. Later ones post nothing: the snapshot is unchanged.
			scheduleIdePush();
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
		vscode.window.tabGroups.onDidChangeTabs(() => scheduleIdePush()),
		vscode.window.onDidChangeActiveTextEditor(() => scheduleIdePush()),
		vscode.workspace.onDidChangeWorkspaceFolders((event) => {
			for (const folder of event.removed) {
				void closeSession(folder.uri.fsPath);
				void servers.release(folder.uri.fsPath, COMPLETION_OWNER);
				idePosted.delete(folder.uri.fsPath);
			}
		}),
	);
}

export async function deactivate(): Promise<void> {
	await Promise.all([...sessions.keys()].map((key) => closeSession(key)));
	await servers.stopAll();
}
