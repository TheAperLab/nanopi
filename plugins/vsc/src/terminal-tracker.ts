import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { MAX_TERMINAL_OUTPUT_CHARS, tailOutput } from "./context-item.ts";

// Tracks each integrated terminal's latest shell-integration execution: the
// working directory, command line, exit code and the last ~8000 characters of
// output. VS Code exposes shell integration from 1.93; the runtime feature is
// probed so older hosts simply report terminals without execution data.

export interface HostTerminal {
	id: string;
	name: string;
	cwd?: string;
	command?: string;
	exitCode?: number | null;
	output?: string;
	running?: boolean;
	active?: boolean;
	shellIntegration?: boolean;
	truncated?: boolean;
}

interface ShellIntegrationLike {
	cwd?: vscode.Uri;
}

interface ShellExecutionLike {
	commandLine?: { value?: string } | string;
	cwd?: vscode.Uri;
	read(): AsyncIterable<string>;
}

interface TerminalShellEvents {
	onDidChangeTerminalShellIntegration?: vscode.Event<{
		terminal: vscode.Terminal;
		shellIntegration: ShellIntegrationLike | undefined;
	}>;
	onDidStartTerminalShellExecution?: vscode.Event<{
		terminal: vscode.Terminal;
		shellIntegration?: ShellIntegrationLike;
		execution: ShellExecutionLike;
	}>;
	onDidEndTerminalShellExecution?: vscode.Event<{
		terminal: vscode.Terminal;
		execution?: ShellExecutionLike;
		exitCode?: number;
	}>;
}

interface TerminalWithIntegration extends vscode.Terminal {
	shellIntegration?: ShellIntegrationLike;
	selection?: string;
}

interface TrackedTerminal {
	id: string;
	terminal: vscode.Terminal;
	cwd?: string;
	command?: string;
	exitCode: number | null;
	running: boolean;
	output: string;
	truncated: boolean;
	shellIntegration: boolean;
	currentExecution?: ShellExecutionLike;
	revision: number;
}

export interface TerminalTracker {
	snapshot(): HostTerminal[];
	snapshotFor(terminal: vscode.Terminal): HostTerminal;
	dispose(): void;
}

function uriPath(uri: vscode.Uri | undefined): string | undefined {
	if (uri === undefined) return undefined;
	return uri.scheme === "file" ? uri.fsPath : uri.toString();
}

function creationCwd(terminal: vscode.Terminal): string | undefined {
	const options = terminal.creationOptions as { cwd?: string | vscode.Uri };
	if (typeof options.cwd === "string") return options.cwd;
	if (options.cwd && typeof options.cwd === "object" && "scheme" in options.cwd)
		return uriPath(options.cwd as vscode.Uri);
	return undefined;
}

function liveIntegration(terminal: vscode.Terminal): ShellIntegrationLike | undefined {
	return (terminal as TerminalWithIntegration).shellIntegration;
}

function commandLineValue(execution: ShellExecutionLike): string | undefined {
	const line = execution.commandLine;
	if (typeof line === "string") return line;
	if (line && typeof line === "object" && typeof line.value === "string") return line.value;
	return undefined;
}

export function terminalSelectionText(terminal: vscode.Terminal): string | undefined {
	const direct = (terminal as TerminalWithIntegration).selection;
	return typeof direct === "string" && direct.length > 0 ? direct : undefined;
}

let capturingTerminalSelection = false;

/**
 * The terminal selection API has not shipped in every supported VS Code
 * release: fall back to the terminal copy command for one round trip, using a
 * sentinel so an absent selection does not surface an old clipboard value.
 * Restore the saved clipboard when it still contains the capture's value.
 */
export async function readTerminalSelection(terminal: vscode.Terminal): Promise<string | undefined> {
	const direct = terminalSelectionText(terminal);
	if (direct !== undefined) return direct;
	if (capturingTerminalSelection || vscode.window.activeTerminal !== terminal) return undefined;
	capturingTerminalSelection = true;
	let terminalChanged = false;
	const activeTerminal = vscode.window.onDidChangeActiveTerminal((active) => {
		terminalChanged ||= active !== terminal;
	});
	const sentinel = `nanopi-terminal-selection-${randomUUID()}`;
	let previous: string | undefined;
	let expected: string | undefined;
	try {
		previous = await vscode.env.clipboard.readText();
		if (terminalChanged || vscode.window.activeTerminal !== terminal) return undefined;
		await vscode.env.clipboard.writeText(sentinel);
		expected = sentinel;
		if (terminalChanged || vscode.window.activeTerminal !== terminal) return undefined;
		await vscode.commands.executeCommand("workbench.action.terminal.copySelection");
		const selected = await vscode.env.clipboard.readText();
		expected = selected;
		if (terminalChanged || vscode.window.activeTerminal !== terminal) return undefined;
		return selected && selected !== sentinel ? selected : undefined;
	} catch {
		return undefined;
	} finally {
		try {
			if (previous !== undefined && expected !== undefined && (await vscode.env.clipboard.readText()) === expected)
				await vscode.env.clipboard.writeText(previous);
		} catch {
			// Restoring the clipboard is best effort.
		}
		activeTerminal.dispose();
		capturingTerminalSelection = false;
	}
}

export function startTerminalTracker(): TerminalTracker {
	const tracked = new Map<vscode.Terminal, TrackedTerminal>();
	const disposables: vscode.Disposable[] = [];
	let nextId = 0;

	const ensure = (terminal: vscode.Terminal): TrackedTerminal => {
		let track = tracked.get(terminal);
		if (track !== undefined) return track;
		const integration = liveIntegration(terminal);
		track = {
			id: `terminal-${++nextId}`,
			terminal,
			cwd: uriPath(integration?.cwd) ?? creationCwd(terminal),
			exitCode: null,
			running: false,
			output: "",
			truncated: false,
			shellIntegration: integration !== undefined,
			revision: 0,
		};
		tracked.set(terminal, track);
		return track;
	};

	const readExecution = async (
		execution: ShellExecutionLike,
		track: TrackedTerminal,
		revision: number,
	): Promise<void> => {
		try {
			for await (const chunk of execution.read()) {
				if (track.revision !== revision) return;
				if (typeof chunk !== "string" || chunk.length === 0) continue;
				const output = tailOutput(track.output + chunk, MAX_TERMINAL_OUTPUT_CHARS);
				track.output = output.text;
				track.truncated ||= output.truncated;
			}
		} catch {
			// A stream that is gone cannot contribute more output; keep what arrived.
		}
	};

	const refresh = (track: TrackedTerminal): void => {
		const integration = liveIntegration(track.terminal);
		if (integration !== undefined) {
			track.shellIntegration = true;
			const cwd = uriPath(integration.cwd);
			if (cwd) track.cwd = cwd;
		}
	};

	for (const terminal of vscode.window.terminals) ensure(terminal);
	disposables.push(vscode.window.onDidOpenTerminal((terminal) => void ensure(terminal)));
	disposables.push(vscode.window.onDidCloseTerminal((terminal) => void tracked.delete(terminal)));

	const events = vscode.window as unknown as TerminalShellEvents;
	disposables.push(
		events.onDidChangeTerminalShellIntegration?.((event) => {
			const track = ensure(event.terminal);
			track.shellIntegration = true;
			const cwd = uriPath(event.shellIntegration?.cwd);
			if (cwd) track.cwd = cwd;
		}) ?? { dispose: () => {} },
	);
	disposables.push(
		events.onDidStartTerminalShellExecution?.((event) => {
			const track = ensure(event.terminal);
			track.shellIntegration = true;
			const revision = ++track.revision;
			track.command = commandLineValue(event.execution) ?? track.command;
			track.cwd =
				uriPath(event.execution.cwd ?? event.shellIntegration?.cwd ?? liveIntegration(event.terminal)?.cwd) ??
				track.cwd;
			track.exitCode = null;
			track.running = true;
			track.output = "";
			track.truncated = false;
			track.currentExecution = event.execution;
			void readExecution(event.execution, track, revision);
		}) ?? { dispose: () => {} },
	);
	disposables.push(
		events.onDidEndTerminalShellExecution?.((event) => {
			const track = ensure(event.terminal);
			track.shellIntegration = true;
			if (
				event.execution !== undefined &&
				track.currentExecution !== undefined &&
				event.execution !== track.currentExecution
			)
				return;
			track.running = false;
			track.exitCode = typeof event.exitCode === "number" ? event.exitCode : null;
		}) ?? { dispose: () => {} },
	);

	const snapshotFor = (terminal: vscode.Terminal): HostTerminal => {
		const track = ensure(terminal);
		refresh(track);
		return {
			id: track.id,
			name: terminal.name,
			...(track.cwd ? { cwd: track.cwd } : {}),
			...(track.command ? { command: track.command } : {}),
			exitCode: track.exitCode,
			output: track.output,
			truncated: track.truncated,
			running: track.running,
			active: vscode.window.activeTerminal === terminal,
			shellIntegration: track.shellIntegration,
		};
	};

	return {
		snapshot: () => vscode.window.terminals.map(snapshotFor),
		snapshotFor,
		dispose: () => {
			for (const disposable of disposables) disposable.dispose();
			for (const track of tracked.values()) track.revision += 1;
			tracked.clear();
		},
	};
}
