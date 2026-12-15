import * as vscode from "vscode";
import { buildPanelDocument, loadingDocument } from "./panel-html.ts";
import { startWebui, type WebuiServer } from "./supervisor.ts";

// One `nanopi webui` child per workspace folder. Opening the panel again
// reveals the same server instead of starting a second one on a second port;
// closing the panel stops the child.

interface WorkspaceSession {
	server: WebuiServer;
	panel: vscode.WebviewPanel;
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
	await session.server.stop();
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
		// The document only holds an iframe; no script runs in it, so the launch
		// token never enters an evaluated context inside the webview.
		enableScripts: false,
		retainContextWhenHidden: true,
	});
	panel.webview.html = loadingDocument().html;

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
	if (server === undefined) {
		if (!disposed) panel.dispose();
		return;
	}
	if (disposed) {
		await server.stop();
		return;
	}

	sessions.set(key, { server, panel });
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
