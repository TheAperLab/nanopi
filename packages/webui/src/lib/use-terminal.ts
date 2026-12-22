"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getToken } from "@/lib/api";
import { randomId } from "@/lib/utils";
import { t } from "@/lib/i18n";

/** One running or finished command in the scratch terminal. */
export interface TerminalEntry {
	id: string;
	command: string;
	output: string;
	truncated?: boolean;
	code: number | null;
	error?: string;
	running: boolean;
}

/** Cap on retained output per entry; a runaway command must not freeze the tab. */
const MAX_ENTRY_CHARS = 200_000;
/** Keep the transcript bounded so long sessions stay responsive. */
const MAX_ENTRIES = 40;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const COMMAND_PENDING = Symbol("command pending");

interface TerminalConnection {
	socket: WebSocket;
	ready: boolean;
	timer?: ReturnType<typeof setTimeout>;
	pending?: { id: string; command: string };
}

function sendTerminalCommand(connection: TerminalConnection) {
	if (connection.ready && connection.pending) {
		connection.socket.send(JSON.stringify({ type: "exec", ...connection.pending }));
	}
}

/**
 * WebSocket endpoints cannot carry an Authorization header from a browser, so
 * the bearer token rides in the query string instead.
 */
function terminalUrl(): string {
	const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
	const token = getToken();
	const query = token ? `?token=${encodeURIComponent(token)}` : "";
	return `${protocol}//${window.location.host}/terminal${query}`;
}

/**
 * Opens a WebSocket to `/terminal` and speaks newline-delimited JSON. The socket
 * is created lazily on the first command so the sidebar stays inert until the
 * terminal tab is actually used.
 */
export function useTerminal(cwd: string, sessionId?: string | null) {
	const [entries, setEntries] = useState<TerminalEntry[]>([]);
	const [connected, setConnected] = useState(false);
	const [error, setError] = useState<string | typeof COMMAND_PENDING | null>(null);
	const connectionRef = useRef<TerminalConnection | null>(null);
	const workspaceRef = useRef({ cwd, sessionId });
	workspaceRef.current = { cwd, sessionId };

	const connect = useCallback((): TerminalConnection | null => {
		if (connectionRef.current) return connectionRef.current;
		try {
			const socket = new WebSocket(terminalUrl());
			const workspace = workspaceRef.current;
			const connection: TerminalConnection = { socket, ready: false };
			connectionRef.current = connection;
			const finish = (problem: string) => {
				setError(problem);
				const id = connection.pending?.id;
				connection.pending = undefined;
				if (id) {
					setEntries((current) =>
						current.map((entry) => (entry.id === id ? { ...entry, running: false, error: problem } : entry)),
					);
				}
			};
			const disconnect = (problem?: string) => {
				if (connectionRef.current !== connection) return;
				connectionRef.current = null;
				clearTimeout(connection.timer);
				setConnected(false);
				if (problem || connection.pending) finish(problem ?? t("终端连接已断开"));
				socket.close();
			};
			connection.timer = setTimeout(() => disconnect(t("终端连接超时")), HANDSHAKE_TIMEOUT_MS);
			socket.addEventListener("open", () => {
				if (connectionRef.current !== connection) return;
				socket.send(JSON.stringify({ session: workspace.sessionId ?? undefined, cwd: workspace.cwd || undefined }));
			});
			socket.addEventListener("close", () => disconnect());
			socket.addEventListener("error", () => disconnect(t("终端连接失败")));
			socket.addEventListener("message", (event) => {
				if (connectionRef.current !== connection) return;
				// Each frame is one JSON message; a frame may still hold several
				// newline-separated documents if a proxy coalesced them.
				const data = typeof event.data === "string" ? event.data : "";
				for (const line of data.split("\n")) {
					const payload = line.trim();
					if (!payload.startsWith("{")) continue;
					let message: Record<string, unknown>;
					try {
						message = JSON.parse(payload) as Record<string, unknown>;
					} catch {
						continue;
					}
					if (message.type === "start") {
						if (connection.ready) continue;
						if (typeof message.cwd !== "string" || !message.cwd || (workspace.cwd && message.requested_cwd !== workspace.cwd)) {
							disconnect(t("终端未确认所选工作目录"));
							return;
						}
						clearTimeout(connection.timer);
						connection.ready = true;
						setConnected(true);
						setError(null);
						sendTerminalCommand(connection);
						continue;
					}
					if (message.type === "error" && typeof message.error === "string") {
						if (!connection.ready) {
							disconnect(message.error);
							return;
						}
						finish(message.error);
						continue;
					}
					const id = connection.pending?.id;
					if (!connection.ready || !id) continue;
					if (message.type === "output" && typeof message.data === "string") {
						const text = message.data;
						const truncated = message.truncated === true;
						setEntries((current) =>
							current.map((entry) => {
								if (entry.id !== id) return entry;
								const output = entry.output + text;
								return {
									...entry,
									output: output.slice(-MAX_ENTRY_CHARS),
									truncated: entry.truncated || truncated || output.length > MAX_ENTRY_CHARS,
								};
							}),
						);
						continue;
					}
					if (message.type === "exit" && message.id === id) {
						connection.pending = undefined;
						setError((current) => (current === COMMAND_PENDING ? null : current));
						setEntries((current) =>
							current.map((entry) =>
								entry.id === id
									? {
											...entry,
											running: false,
											code: typeof message.code === "number" ? message.code : null,
											error: typeof message.error === "string" ? message.error : undefined,
										}
									: entry,
							),
						);
					}
				}
			});
			return connection;
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			return null;
		}
	}, []);

	const run = useCallback(
		(command: string) => {
			const trimmed = command.trim();
			if (!trimmed) return false;
			const connection = connect();
			if (!connection) return false;
			if (connection.pending) {
				setError(COMMAND_PENDING);
				return false;
			}
			const id = randomId();
			connection.pending = { id, command: trimmed };
			setError(null);
			setEntries((current) =>
				[...current, { id, command: trimmed, output: "", code: null, running: true }].slice(-MAX_ENTRIES),
			);
			sendTerminalCommand(connection);
			return true;
		},
		[connect],
	);

	const clear = useCallback(() => {
		setEntries([]);
	}, []);

	// A working directory change starts a fresh shell on the next command.
	useEffect(() => {
		setConnected(false);
		setEntries([]);
		setError(null);
		return () => {
			const current = connectionRef.current;
			connectionRef.current = null;
			clearTimeout(current?.timer);
			current?.socket.close();
		};
	}, [cwd]);

	return {
		entries,
		connected,
		error: error === COMMAND_PENDING ? t("已有终端命令等待执行或正在运行") : error,
		cwd,
		run,
		clear,
	};
}
