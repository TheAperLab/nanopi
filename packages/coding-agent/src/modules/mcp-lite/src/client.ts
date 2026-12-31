/**
 * Lean MCP client: JSON-RPC over stdio (ndjson) and streamable-http (POST).
 * Slimmed from irahardianto/pi-mcp-extension: no OAuth, no health pings, no
 * reconnect backoff — connect, list tools, call tools, cancel, close.
 */

import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { RemoteHost } from "../../../cloud/remote-host/host.ts";
import { undiciFetch } from "../../../core/http-dispatcher.ts";
import { withoutSessionEnv } from "../../../utils/child-process.ts";
import { launchSpec } from "./executables.ts";

const PROTOCOL_VERSION = "2025-03-26";
const REQUEST_TIMEOUT_MS = 120_000;
const USE_PROCESS_GROUPS = process.platform !== "win32";

/** Process groups of running servers, killed if the host exits without closing them. */
const liveProcessGroups = new Set<number>();
let exitHookInstalled = false;

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
	const pid = child.pid;
	if (pid === undefined) return;
	if (USE_PROCESS_GROUPS) {
		try {
			// Negative pid signals the whole group, so a wrapper's helper cannot outlive the server.
			process.kill(-pid, signal);
			return;
		} catch {
			// The group is gone or was never created; fall back to the direct child.
		}
	}
	try {
		child.kill(signal);
	} catch {}
}

function installExitHook(): void {
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	process.once("exit", () => {
		for (const pid of liveProcessGroups) {
			try {
				process.kill(-pid, "SIGTERM");
			} catch {}
		}
	});
}

export interface McpToolDefinition {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
	annotations?: {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		idempotentHint?: boolean;
		openWorldHint?: boolean;
	};
}

export interface McpCallResult {
	content: Array<{ type: string; text?: string }>;
	isError: boolean;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

export interface StdioServerConfig {
	transport: "stdio";
	command: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
}

export interface HttpServerConfig {
	transport: "http" | "sse";
	url: string;
	headers?: Record<string, string>;
}

export type McpServerConfig = (StdioServerConfig | HttpServerConfig) & {
	ssh?: { host: string; hostKey: string; user: string };
};

let nextRequestId = 1;

function normalizeRequestId(id: unknown): number | undefined {
	if (typeof id === "number") return id;
	if (typeof id !== "string") return undefined;
	const number = Number(id);
	return Number.isSafeInteger(number) && String(number) === id ? number : undefined;
}

interface McpReply {
	id?: unknown;
	result?: unknown;
	error?: { message?: string };
}

function parseHttpReply(body: string): McpReply {
	let message: unknown;
	try {
		message = JSON.parse(body);
	} catch {
		throw new Error("MCP HTTP response was not JSON");
	}
	if (!message || typeof message !== "object" || Array.isArray(message)) {
		throw new Error("MCP HTTP response was not a JSON-RPC message");
	}
	return message as McpReply;
}

async function readSseReply(response: Response, id: number): Promise<McpReply> {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("MCP SSE body unavailable");
	const decoder = new TextDecoder();
	let pendingLine = "";
	let endsWithCr = false;
	const data: string[] = [];
	try {
		while (true) {
			const { done, value } = await reader.read();
			let text = done ? `${decoder.decode()}\n\n` : decoder.decode(value, { stream: true });
			if (!text) continue;
			if (endsWithCr && text.startsWith("\n")) text = text.slice(1);
			endsWithCr = text.endsWith("\r");
			// Scan only the new chunk. A blank line, rather than the end of a network chunk, ends an event.
			const lines = text.split(/\r\n|\r|\n/);
			lines[0] = pendingLine + lines[0];
			pendingLine = lines.pop() ?? "";
			for (const line of lines) {
				if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
				if (line !== "" || data.length === 0) continue;
				const body = data.join("\n");
				data.length = 0;
				if (!body.trim()) continue;
				const message = parseHttpReply(body);
				if (normalizeRequestId(message.id) === id && ("result" in message || "error" in message)) return message;
			}
			if (done) break;
		}
		throw new Error("MCP SSE stream ended without a response");
	} finally {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

abstract class McpTransport {
	protected pending = new Map<number, PendingRequest>();

	protected handleLine(line: string): void {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			return; // stray stdout noise
		}
		if (!message || typeof message !== "object" || !("id" in message)) return;
		if (!("result" in message || "error" in message)) return;
		const id = normalizeRequestId(message.id);
		if (id === undefined) return;
		const record = message as McpReply;
		const pending = this.pending.get(id);
		if (!pending) return;
		this.pending.delete(id);
		clearTimeout(pending.timer);
		if (record.error) pending.reject(new Error(record.error.message ?? "MCP request failed"));
		else pending.resolve(record.result);
	}

	protected failAll(error: Error): void {
		for (const [, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
	}

	protected request(
		payload: Record<string, unknown>,
		write: (data: string) => void,
		signal: AbortSignal | undefined,
		onCancel: ((id: number) => void) | undefined,
	): Promise<unknown> {
		const id = nextRequestId++;
		const frame = { jsonrpc: "2.0", id, ...payload };
		const abort = () => {
			const pending = this.pending.get(id);
			if (!pending) return;
			this.pending.delete(id);
			clearTimeout(pending.timer);
			pending.reject(new Error("MCP request was cancelled"));
			onCancel?.(id);
		};
		return new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`MCP request ${String(id)} timed out`));
			}, REQUEST_TIMEOUT_MS);
			this.pending.set(id, { resolve, reject, timer });
			if (signal) {
				if (signal.aborted) {
					abort();
					return;
				}
				signal.addEventListener("abort", abort, { once: true });
			}
			try {
				write(`${JSON.stringify(frame)}\n`);
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		}).finally(() => signal?.removeEventListener("abort", abort));
	}

	abstract rpc(
		method: string,
		params?: Record<string, unknown>,
		options?: { signal?: AbortSignal },
	): Promise<unknown>;
	abstract notify(method: string, params?: Record<string, unknown>): void;
	abstract close(): void | Promise<void>;
}

class StdioTransport extends McpTransport {
	private proc: ChildProcessWithoutNullStreams | undefined;
	private buffer = "";
	private closed = false;
	readonly config: StdioServerConfig;
	private readonly remoteHost?: RemoteHost;

	private readonly onDisconnect: (error: Error) => void;

	constructor(config: StdioServerConfig, remoteHost: RemoteHost | undefined, onDisconnect: (error: Error) => void) {
		super();
		this.config = config;
		this.remoteHost = remoteHost;
		this.onDisconnect = onDisconnect;
	}

	private ensureProcess(): ChildProcessWithoutNullStreams {
		if (this.closed) throw new Error("MCP client closed");
		if (this.proc) return this.proc;
		// An MCP server is a child process: the editor channel URL and the session
		// metadata do not belong in its environment.
		const env = { ...this.config.env };
		delete env.NODE_OPTIONS;
		// Resolve the executable and route Windows `.cmd`/`.bat` shims through
		// cmd.exe: `spawn("npx")` is ENOENT there, since the shim is `npx.cmd`.
		const proc = this.remoteHost
			? this.remoteHost.spawn(this.config.command, this.config.args ?? [], {
					cwd: this.config.cwd,
					env,
					unsetEnv: ["NODE_OPTIONS"],
					stopOnInputClose: true,
				})
			: this.spawnLocal(env);
		this.proc = proc;
		const pid = proc.pid;
		if (!this.remoteHost && USE_PROCESS_GROUPS && pid !== undefined) {
			installExitHook();
			liveProcessGroups.add(pid);
			// Keep the group listed until the pipes close: a helper may hold them after the server exits.
			proc.once("close", () => liveProcessGroups.delete(pid));
		}
		// A server can block on diagnostics before it writes its reply.
		proc.stderr?.resume();
		proc.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
			this.buffer += chunk;
			let newline: number;
			while ((newline = this.buffer.indexOf("\n")) >= 0) {
				const line = this.buffer.slice(0, newline);
				this.buffer = this.buffer.slice(newline + 1);
				if (line.trim()) this.handleLine(line);
			}
		});
		const disconnect = (error: Error) => {
			if (this.closed) return;
			this.failAll(error);
			this.onDisconnect(error);
		};
		proc.stdin?.on("error", disconnect);
		proc.on("error", disconnect);
		proc.on("exit", () => {
			disconnect(new Error("MCP server process exited"));
		});
		return proc;
	}

	private spawnLocal(env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
		const launch = launchSpec(this.config.command, this.config.args ?? []);
		const inherited = withoutSessionEnv();
		delete inherited.NODE_OPTIONS;
		return spawn(launch.command, launch.args, {
			cwd: this.config.cwd,
			env: { ...inherited, ...env },
			stdio: "pipe",
			windowsHide: true,
			detached: USE_PROCESS_GROUPS,
		});
	}

	rpc(
		method: string,
		params?: Record<string, unknown>,
		options?: { signal?: AbortSignal },
	): Promise<unknown> {
		const proc = this.ensureProcess();
		if (!proc.stdin) return Promise.reject(new Error("MCP server stdin unavailable"));
		return this.request(
			{ method, params },
			(data) => proc.stdin?.write(data),
			options?.signal,
			(id) => this.notify("notifications/cancelled", { requestId: id, reason: "client aborted" }),
		);
	}

	notify(method: string, params?: Record<string, unknown>): void {
		const proc = this.proc;
		if (!proc?.stdin || this.closed) return;
		proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
	}

	close(): void | Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.failAll(new Error("MCP client closed"));
		const proc = this.proc;
		if (!proc) return;
		if (this.remoteHost) {
			return this.remoteHost.stopProcess(proc);
		}
		killProcessTree(proc, "SIGTERM");
	}
}

class HttpTransport extends McpTransport {
	private sessionId: string | undefined;
	private readonly lifetime = new AbortController();
	readonly config: HttpServerConfig;
	private readonly tunnel?: Awaited<ReturnType<RemoteHost["openHttpTransport"]>>;

	constructor(config: HttpServerConfig, tunnel?: Awaited<ReturnType<RemoteHost["openHttpTransport"]>>) {
		super();
		this.config = config;
		this.tunnel = tunnel;
	}

	private async exchange(payload: Record<string, unknown>, signal?: AbortSignal): Promise<McpReply | undefined> {
		const deadline = new AbortController();
		const signals = [this.lifetime.signal, deadline.signal];
		if (signal) signals.push(signal);
		const timer = setTimeout(() => deadline.abort(new Error("MCP HTTP request timed out")), REQUEST_TIMEOUT_MS);
		try {
			return await this.post(payload, AbortSignal.any(signals));
		} finally {
			clearTimeout(timer);
		}
	}

	private async post(payload: Record<string, unknown>, requestSignal: AbortSignal): Promise<McpReply | undefined> {
		requestSignal.throwIfAborted();
		const headers: Record<string, string> = {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...(this.config.headers ?? {}),
		};
		if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
		const options = {
			method: "POST" as const,
			headers,
			body: JSON.stringify(payload),
			signal: requestSignal,
		};
		const response = this.tunnel
			? await undiciFetch(this.config.url, { ...options, dispatcher: this.tunnel.dispatcher, redirect: "error" })
			: await fetch(this.config.url, options);
		const sessionHeader = response.headers.get("mcp-session-id");
		if (sessionHeader) this.sessionId = sessionHeader;
		if (!response.ok) {
			void response.body?.cancel().catch(() => {});
			throw new Error(`MCP HTTP ${response.status}`);
		}
		const id = normalizeRequestId(payload.id);
		if (id === undefined) {
			void response.body?.cancel().catch(() => {});
			return undefined;
		}
		const contentType = response.headers.get("content-type") ?? "";
		if (contentType.includes("text/event-stream")) return readSseReply(response, id);
		const reply = parseHttpReply(await response.text());
		if (normalizeRequestId(reply.id) !== id) throw new Error("MCP HTTP response ID does not match request");
		if (!("result" in reply || "error" in reply)) throw new Error("MCP HTTP response missing result or error");
		return reply;
	}

	async rpc(
		method: string,
		params?: Record<string, unknown>,
		options?: { signal?: AbortSignal },
	): Promise<unknown> {
		const id = nextRequestId++;
		const frame = { jsonrpc: "2.0", id, method, params };
		const reply = await this.exchange(frame, options?.signal);
		if (reply?.error) throw new Error(reply.error.message ?? "MCP request failed");
		return reply?.result;
	}

	notify(method: string, params?: Record<string, unknown>): void {
		void this.exchange({ jsonrpc: "2.0", method, params }).catch(() => {});
	}

	close(): void {
		this.lifetime.abort(new Error("MCP client closed"));
		this.tunnel?.close();
		this.failAll(new Error("MCP client closed"));
	}
}

/** One connected MCP server. */
export class McpClient {
	private transport: McpTransport | undefined;
	private closed = false;
	private initialized = false;
	private connection?: Promise<void>;
	private failure?: Error;
	private closing: Promise<void> | undefined;
	readonly serverInfo: { name?: string; version?: string } = {};

	readonly serverName: string;
	readonly config: McpServerConfig;
	private readonly remoteHost?: RemoteHost;

	constructor(serverName: string, config: McpServerConfig, remoteHost?: RemoteHost) {
		this.serverName = serverName;
		this.config = config;
		this.remoteHost = remoteHost;
	}

	get connected(): boolean {
		return this.initialized;
	}

	get disconnectError(): Error | undefined {
		return this.failure;
	}

	get isRemote(): boolean {
		return this.remoteHost !== undefined;
	}

	async connect(): Promise<void> {
		if (this.closed) throw new Error("MCP client closed");
		await (this.connection ??= this.initialize());
	}

	private async initialize(): Promise<void> {
		const transport = this.config.transport === "stdio"
			? new StdioTransport(this.config, this.remoteHost, (error) => {
				this.failure = error;
				void this.close().catch(() => {});
			})
			: new HttpTransport(this.config, await this.remoteHost?.openHttpTransport(this.config.url));
		if (this.closed) {
			await transport.close();
			throw new Error("MCP client closed");
		}
		this.transport = transport;
		try {
			const result = (await transport.rpc("initialize", {
				protocolVersion: PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: { name: "nanopi-mcp-lite", version: "1.0.0" },
			})) as { serverInfo?: { name?: string; version?: string } };
			if (this.closed) throw new Error("MCP client closed");
			if (result?.serverInfo) {
				this.serverInfo.name = result.serverInfo.name;
				this.serverInfo.version = result.serverInfo.version;
			}
			transport.notify("notifications/initialized");
			this.initialized = true;
		} catch (error) {
			await this.close();
			throw error;
		}
	}

	async listTools(): Promise<McpToolDefinition[]> {
		const transport = this.transport;
		if (!this.initialized || !transport) return [];
		const tools: McpToolDefinition[] = [];
		const seen = new Set<string>();
		let cursor: string | undefined;
		do {
			const result = (await transport.rpc("tools/list", cursor ? { cursor } : {})) as {
				tools?: McpToolDefinition[];
				nextCursor?: string;
			};
			tools.push(...(result?.tools ?? []));
			cursor = result?.nextCursor;
			if (cursor) {
				if (seen.has(cursor)) throw new Error("MCP tools/list repeated a pagination cursor");
				seen.add(cursor);
			}
		} while (cursor);
		return tools;
	}

	async callTool(name: string, args: Record<string, unknown>, signal: AbortSignal | undefined): Promise<McpCallResult> {
		if (!this.initialized || !this.transport) throw new Error(`MCP server "${this.serverName}" is not connected`);
		const result = (await this.transport.rpc("tools/call", { name, arguments: args }, { signal })) as McpCallResult;
		return {
			content: result?.content ?? [{ type: "text", text: "(empty result)" }],
			isError: result?.isError === true,
		};
	}

	async close(): Promise<void> {
		this.closed = true;
		this.initialized = false;
		const transport = this.transport;
		this.transport = undefined;
		await (this.closing ??= Promise.resolve(transport?.close()));
	}
}
