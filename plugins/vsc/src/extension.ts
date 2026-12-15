import * as vscode from "vscode";
import { buildPanelDocument, loadingDocument } from "./panel-html.ts";
import { startWebui, type WebuiServer } from "./supervisor.ts";

// One `nanopi webui` child per workspace folder. Opening the panel again
// reveals the same server instead of starting a second one on a second port;
// closing the panel stops the child.

interface WorkspaceSession {
	panel: vscode.WebviewPanel;
	/** Undefined while the child is still starting; the panel then shows the loading page. */
	server: WebuiServer | undefined;
}

const sessions = new Map<string, WorkspaceSession>();

function targetFolder(): vscode.WorkspaceFolder | undefined {
	const active = vscode.window.activeTextEditor?.document.uri;
	const folder = active === undefined ? undefined : vscode.workspace.getWorkspaceFolder(active);
	return folder ?? vscode.workspace.workspaceFolders?.[0];
}

function executable(): string {
	return vscode.workspace.getConfiguration("nanopi").get<string>("executable") || "nanopi";
}

async function closeSession(key: string): Promise<void> {
	const session = sessions.get(key);
	if (session === undefined) return;
	sessions.delete(key);
	session.panel.dispose();
	await session.server?.stop();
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

	// Claimed before the child starts: a second `Open Web UI` during the CLI
	// cold start would otherwise pass the `sessions.get(key)` check above and
	// spawn a second server. The placeholder reveals the loading panel instead.
	sessions.set(key, { panel, server: undefined });

	// Registered before the child starts: closing the panel during startup has
	// to stop the server too, not leak it until the window exits.
	let disposed = false;
	panel.onDidDispose(() => {
		disposed = true;
		void closeSession(key);
	});

	const server = await startWebui({ command: executable(), cwd: key }).catch((error: unknown) => {
		void vscode.window.showErrorMessage(`NanoPi: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	});
	const session = sessions.get(key);
	if (server === undefined || disposed || session?.panel !== panel) {
		// Failed, or the panel was closed / replaced while the child was starting.
		if (server !== undefined) await server.stop();
		if (session?.panel === panel) sessions.delete(key);
		if (!disposed) panel.dispose();
		return;
	}

	session.server = server;
	panel.webview.html = buildPanelDocument(server.url).html;
}

export function activate(context: vscode.ExtensionContext): void {
	context.subscriptions.push(
		vscode.commands.registerCommand("nanopi.openWebUi", () => {
			void openWebUi();
		}),
		vscode.workspace.onDidChangeWorkspaceFolders((event) => {
			for (const folder of event.removed) void closeSession(folder.uri.fsPath);
		}),
	);
}

export async function deactivate(): Promise<void> {
	await Promise.all([...sessions.keys()].map((key) => closeSession(key)));
}
