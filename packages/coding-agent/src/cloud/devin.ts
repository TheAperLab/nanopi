/** Devin Cloud over the ACP v2 WebSocket endpoint (`wss://api.devin.ai/acp/live`). */

import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import type { Credential } from "@nanopi/pi-ai";
import { devinProvider } from "@nanopi/pi-ai/providers/devin";
import { APP_NAME, VERSION } from "../config.ts";
import { AuthStorage } from "../core/auth-storage.ts";
import { ModelRuntime } from "../core/model-runtime.ts";
import { formatUsageReport, readDevinUsage } from "../modules/builtin-commands/usage-checks.ts";
import type { CloudResponsePart } from "./chat.ts";
import { CloudError, cloudId, type JsonObject, object, records, string } from "./github.ts";

const ACP_URL = "wss://api.devin.ai/acp/live";
const PROTOCOL_VERSION = 2;
const CONNECT_TIMEOUT_MS = 25_000;
const REQUEST_TIMEOUT_MS = 120_000;

const loginRequired = `Devin Cloud requires an ACP-authorized sign-in. Run ${APP_NAME} auth login --provider devin --cloud.`;

export class DevinCloudError extends CloudError {}

export interface DevinCloudSession {
	id: string;
}

export interface DevinCloudOptions {
	org?: string;
	resume?: string;
}

interface DevinConfigOption {
	id: string;
	value: string;
	choices: { value: string; label: string; description?: string }[];
}

interface DevinUsage {
	used?: number;
	size?: number;
	cost?: { amount: number; currency: string };
}

export type DevinCloudEvent =
	| { kind: "part"; turnId: string; partId: string; part: CloudResponsePart }
	| { kind: "state"; turnId: string; state: string; stopReason?: string; errorMessage?: string }
	| { kind: "notice"; message: string };

async function withDeadline<T>(
	promise: Promise<T>,
	signal: AbortSignal,
	timeoutMs: number,
	message: string,
): Promise<T> {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
	const aborted = Promise.withResolvers<never>();
	using _listener = addAbortListener(deadline, () => aborted.reject(new DevinCloudError(message)));
	return await Promise.race([promise, aborted.promise]);
}

function planOf(credential: Credential | undefined): string {
	if (credential?.type !== "oauth") return "";
	const value = credential.devinCatalog;
	if (!value || typeof value !== "object") return "";
	const plan = (value as { plan?: unknown }).plan;
	return typeof plan === "string" ? plan.toLowerCase() : "";
}

/** Resolve the Cloud credential. The ACP handshake checks authorization before opening a session. */
export async function connectDevinCloud(signal: AbortSignal): Promise<DevinCloud> {
	signal.throwIfAborted();
	const credentials = AuthStorage.create();
	let stored = await credentials.read("devin", { signal });
	if (stored?.type !== "oauth") throw new DevinCloudError(loginRequired);
	const runtime = await ModelRuntime.create({ credentials, refreshOnCreate: false, allowModelNetwork: false, signal });
	runtime.registerNativeProvider(devinProvider());
	// Refresh the plan shown in /session. Devin authorizes each session over ACP.
	await runtime.refresh({ providers: ["devin"], allowNetwork: true, signal });
	stored = await credentials.read("devin", { signal });
	const auth = await runtime.getAuth("devin", { signal });
	const token = auth?.auth.apiKey?.trim();
	if (!token) throw new DevinCloudError(loginRequired);
	return new DevinCloud(token, planOf(stored));
}

function toolText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.map((entry) => {
			if (!entry || typeof entry !== "object") return "";
			const value = entry as JsonObject;
			return string(value.text) || string(object(value.content).text);
		})
		.filter(Boolean)
		.join("\n");
}

function toolStatus(status: string): { status: string; isError?: boolean } {
	if (status === "completed") return { status: "completed" };
	if (status === "failed" || status === "cancelled") return { status: "failed", isError: true };
	return { status: "running" };
}

export class DevinCloud {
	readonly #token: string;
	readonly #plan: string;
	readonly #pending = new Map<number, ReturnType<typeof Promise.withResolvers<JsonObject>>>();
	readonly #queue: DevinCloudEvent[] = [];
	readonly #closed = Promise.withResolvers<void>();
	readonly #parts = new Map<
		string,
		{ turnId: string; part: CloudResponsePart; toolName?: string; toolTitle?: string }
	>();
	#eventsChanged = Promise.withResolvers<void>();
	#socket: WebSocket | undefined;
	#sessionId = "";
	#orgId = "";
	#title = "";
	#renameMethod = "";
	#configOptions: JsonObject[] = [];
	#usage: DevinUsage = {};
	#cwd: string;
	#turn: string | undefined;
	#turnActivity = false;
	#requestId = 0;
	#ended = false;
	#drained = false;

	constructor(token: string, plan: string) {
		this.#token = token;
		this.#plan = plan;
		this.#cwd = process.cwd();
	}

	get closed(): Promise<void> {
		return this.#closed.promise;
	}

	get plan(): string {
		return this.#plan;
	}

	get sessionId(): string {
		return this.#sessionId;
	}

	get title(): string {
		return this.#title;
	}

	get usage(): Readonly<DevinUsage> {
		return this.#usage;
	}

	configOption(id: string): DevinConfigOption | undefined {
		const config = this.#configOptions.find((option) => option.configId === id || option.category === id);
		if (config?.type !== "select" || typeof config.configId !== "string") return undefined;
		const choices = records(config.options)
			.flatMap((option) => (Array.isArray(option.options) ? records(option.options) : [option]))
			.flatMap(({ value, name, description }) =>
				typeof value === "string"
					? [{ value, label: string(name) || value, description: string(description) }]
					: [],
			);
		return { id: config.configId, value: string(config.currentValue), choices };
	}

	async setConfigOption(id: string, value: string, signal: AbortSignal): Promise<void> {
		const config = this.configOption(id);
		if (!config?.choices.some((choice) => choice.value === value)) {
			throw new DevinCloudError("That option is unavailable in this Devin session.");
		}
		const result = await this.#request(
			"session/set_config_option",
			{ sessionId: this.#sessionId, configId: config.id, type: "id", value },
			signal,
		);
		if (Array.isArray(result.configOptions)) this.#configOptions = records(result.configOptions);
	}

	async setTitle(title: string, signal: AbortSignal): Promise<void> {
		if (!this.#renameMethod) throw new DevinCloudError("Devin did not offer session renaming.");
		const result = await this.#request(this.#renameMethod, { sessionId: this.#sessionId, title }, signal);
		this.#title = string(result.title) || title;
	}

	async listSessions(signal: AbortSignal): Promise<{ id: string; title: string }[]> {
		const sessions = new Map<string, { id: string; title: string }>();
		const cursors = new Set<string>();
		let cursor: string | undefined;
		do {
			const result = await this.#request("session/list", { cursor }, signal);
			for (const session of records(result.sessions)) {
				const id = cloudId(session.sessionId);
				if (id && id !== this.#sessionId) sessions.set(id, { id, title: string(session.title) });
			}
			cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
			if (cursor === undefined || cursors.has(cursor)) break;
			cursors.add(cursor);
		} while (sessions.size < 50 && cursors.size < 10);
		return [...sessions.values()].slice(0, 50);
	}

	async resume(sessionId: string, signal: AbortSignal): Promise<DevinCloud> {
		const target = new DevinCloud(this.#token, this.#plan);
		await target.open({ resume: sessionId }, signal);
		return target;
	}

	async usageReport(signal: AbortSignal): Promise<string> {
		const orgId = this.configOption("org_id")?.value || this.#orgId || undefined;
		return formatUsageReport([await readDevinUsage(this.#token, { signal }, orgId)]);
	}

	redact(text: string): string {
		return text.replaceAll(this.#token, "[redacted]");
	}

	close(): void {
		this.#close(false);
	}

	#close(remote: boolean): void {
		if (this.#ended) return;
		this.#ended = true;
		if (remote) this.#push({ kind: "notice", message: "Devin Cloud disconnected." });
		this.#failPending();
		this.#signalEvents();
		this.#socket?.close();
		this.#socket = undefined;
		this.#closed.resolve();
	}

	async open(options: DevinCloudOptions, signal: AbortSignal): Promise<DevinCloudSession> {
		try {
			await this.#openSocket(signal);
			await this.#initialize(signal);
			let result: JsonObject;
			if (options.resume) {
				this.#sessionId = options.resume;
				result = await this.#request("session/resume", { sessionId: options.resume, cwd: this.#cwd }, signal);
			} else {
				result = await this.#request(
					"session/new",
					{
						cwd: this.#cwd,
						...(options.org?.trim() ? { _meta: { "cognition.ai/orgId": options.org.trim() } } : {}),
					},
					signal,
				);
				this.#sessionId = cloudId(result.sessionId);
				if (!this.#sessionId) throw new DevinCloudError("Devin Cloud did not return a session ID.");
			}
			if (Array.isArray(result.configOptions)) this.#configOptions = records(result.configOptions);
			if (typeof result.title === "string") this.#title = result.title;
			this.#orgId = string(object(result._meta)["cognition.ai/orgId"]) || options.org?.trim() || "";
			return { id: this.#sessionId };
		} catch (error) {
			this.close();
			throw error;
		}
	}

	async send(prompt: string, turnId: string, signal: AbortSignal): Promise<void> {
		if (!this.#sessionId) throw new DevinCloudError("Open a Devin Cloud session first.");
		if (this.#turn !== undefined) throw new DevinCloudError("A turn is already in progress.");
		this.#turn = turnId;
		this.#turnActivity = false;
		try {
			await this.#request(
				"session/prompt",
				{ sessionId: this.#sessionId, prompt: [{ type: "text", text: prompt }] },
				signal,
			);
		} catch (error) {
			// A failed request with no remote update never started a turn; allow a
			// retry. Once updates arrived, keep the turn reserved until idle instead
			// of letting the next prompt take over its no-ID updates.
			if (this.#turn === turnId && !this.#turnActivity) this.#turn = undefined;
			throw error;
		}
	}

	cancel(): void {
		if (!this.#turn) return;
		this.#send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.#sessionId } });
	}

	async *events(signal: AbortSignal): AsyncGenerator<DevinCloudEvent> {
		// Drain queued events even after close(): the disconnect notice is
		// enqueued just before the socket closes and must still reach the UI.
		while (!this.#drained && !signal.aborted) {
			if (this.#queue.length === 0) {
				if (this.#ended) break;
				await this.#waitForChange(signal);
				continue;
			}
			for (const event of this.#queue.splice(0)) yield event;
		}
		this.#drained = true;
	}

	async #waitForChange(signal: AbortSignal): Promise<void> {
		if (signal.aborted) return;
		using _listener = addAbortListener(signal, () => this.#signalEvents());
		try {
			await this.#eventsChanged.promise;
		} finally {
			this.#resetEvents();
		}
	}

	async #openSocket(signal: AbortSignal): Promise<void> {
		// undici's WebSocket accepts a `WebSocketInit` with headers, but the
		// global's declared constructor narrows the second argument; the runtime
		// object is the undici one installed by http-dispatcher.
		const WebSocketWithHeaders = WebSocket as unknown as new (
			url: string,
			init: { headers: Record<string, string> },
		) => WebSocket;
		const socket = new WebSocketWithHeaders(ACP_URL, { headers: { Authorization: `Bearer ${this.#token}` } });
		this.#socket = socket;
		const opened = Promise.withResolvers<void>();
		const handshakeFailed = () =>
			new DevinCloudError(
				"Devin Cloud could not establish a connection. Check network access and whether your Devin sign-in is authorized for ACP.",
			);
		socket.addEventListener("open", () => opened.resolve());
		socket.addEventListener("error", () => opened.reject(handshakeFailed()));
		socket.addEventListener("close", () => {
			opened.reject(handshakeFailed());
			this.#close(true);
		});
		socket.addEventListener("message", ({ data }) => {
			if (typeof data === "string") this.#receive(data);
		});
		await withDeadline(
			opened.promise,
			signal,
			CONNECT_TIMEOUT_MS,
			"Devin Cloud connection timed out or was cancelled.",
		);
	}

	async #initialize(signal: AbortSignal): Promise<void> {
		const result = await this.#request(
			"initialize",
			{ protocolVersion: PROTOCOL_VERSION, info: { name: APP_NAME, version: VERSION }, capabilities: {} },
			signal,
		);
		if (result.protocolVersion !== PROTOCOL_VERSION)
			throw new DevinCloudError("Devin Cloud selected an unsupported ACP version.");
		const capabilities = object(result.capabilities);
		if (object(capabilities._meta)["cognition.ai/sessionRename"] === true) {
			this.#renameMethod = "_cognition.ai/session/rename";
		} else if (object(capabilities.session).title != null) {
			this.#renameMethod = "session/set_title";
		}
	}

	async #request(method: string, params: JsonObject, signal: AbortSignal): Promise<JsonObject> {
		signal.throwIfAborted();
		const id = ++this.#requestId;
		const pending = Promise.withResolvers<JsonObject>();
		this.#pending.set(id, pending);
		try {
			this.#send({ jsonrpc: "2.0", id, method, params });
			return await withDeadline(
				pending.promise,
				signal,
				REQUEST_TIMEOUT_MS,
				"Devin Cloud request timed out or was cancelled.",
			);
		} finally {
			this.#pending.delete(id);
		}
	}

	#send(frame: JsonObject): void {
		if (this.#socket?.readyState !== WebSocket.OPEN) throw new DevinCloudError("Devin Cloud is disconnected.");
		this.#socket.send(JSON.stringify(frame));
	}

	#receive(data: string): void {
		let frame: JsonObject;
		try {
			frame = object(JSON.parse(data));
		} catch {
			return;
		}
		if (frame.jsonrpc !== "2.0") return;
		if (typeof frame.method === "string") {
			const id = frame.id;
			if (typeof id === "number" || typeof id === "string") {
				// ACP servers can initiate requests; never leave one hanging.
				this.#send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
			} else if (frame.method === "session/update") {
				this.#update(object(frame.params));
			}
			return;
		}
		if (typeof frame.id !== "number") return;
		const pending = this.#pending.get(frame.id);
		if (!pending) return;
		this.#pending.delete(frame.id);
		if (frame.error) {
			const error = object(frame.error);
			pending.reject(new DevinCloudError(this.redact(string(error.message)) || "Devin Cloud request failed."));
		} else {
			pending.resolve(object(frame.result));
		}
	}

	#update(params: JsonObject): void {
		const sessionId = string(params.sessionId);
		if (sessionId && this.#sessionId && sessionId !== this.#sessionId) return;
		const update = object(params.update);
		const kind = string(update.sessionUpdate);
		if (kind === "config_option_update") {
			if (Array.isArray(update.configOptions)) this.#configOptions = records(update.configOptions);
			return;
		}
		if (kind === "session_info_update") {
			if (update.title === null || typeof update.title === "string") this.#title = string(update.title);
			return;
		}
		if (kind === "usage_update") {
			for (const key of ["used", "size"] as const) {
				const value = update[key];
				if (value === null) this.#usage[key] = undefined;
				else if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) this.#usage[key] = value;
			}
			const { amount, currency } = object(update.cost);
			if (update.cost === null) this.#usage.cost = undefined;
			else if (
				typeof amount === "number" &&
				Number.isFinite(amount) &&
				amount >= 0 &&
				typeof currency === "string"
			) {
				this.#usage.cost = { amount, currency };
			}
			return;
		}
		if (kind === "agent_message_chunk" || kind === "agent_message") {
			if (update.content === undefined) return;
			const messageId = string(update.messageId);
			if (!messageId) this.#turn ??= randomUUID();
			const partId = messageId ? `message:${messageId}` : `message-without-id:${this.#turn}`;
			const previous = this.#parts.get(partId)?.part;
			const text =
				kind === "agent_message_chunk"
					? (previous?.kind === "markdown" ? previous.text : "") + string(object(update.content).text)
					: Array.isArray(update.content)
						? update.content.map((block) => string(object(block).text)).join("")
						: string(object(update.content).text);
			this.#updatePart(partId, { kind: "markdown", text });
			return;
		}
		if (kind === "tool_call" || kind === "tool_call_update" || kind === "tool_call_content_chunk") {
			const toolCallId = string(update.toolCallId);
			if (!toolCallId) return;
			const partId = `tool:${toolCallId}`;
			const saved = this.#parts.get(partId);
			const previous = saved?.part.kind === "tool" ? saved.part : undefined;
			const state = update.status === undefined && previous ? previous : toolStatus(string(update.status));
			const title = update.title === undefined ? saved?.toolTitle : string(update.title);
			const name = update.name === undefined ? saved?.toolName : string(update.name);
			let output = previous?.output;
			if (kind === "tool_call_content_chunk") {
				output = (output ?? "") + toolText([update.content]) || undefined;
			} else if (update.content !== undefined) {
				output = toolText(update.content) || undefined;
			}
			const next: CloudResponsePart = {
				kind: "tool",
				name: name || title || "tool",
				label: title || name || "Tool call",
				input:
					update.rawInput === undefined
						? previous?.input
						: update.rawInput === null
							? undefined
							: JSON.stringify(update.rawInput),
				output,
				status: state.status,
				isError: state.isError,
			};
			this.#updatePart(partId, next, { toolName: name, toolTitle: title });
			return;
		}
		if (kind === "state_update") {
			const state = string(update.state);
			if (state === "running" || state === "requires_action") this.#turn ??= randomUUID();
			const turnId = this.#turn;
			if (!turnId) return;
			this.#turnActivity = true;
			if (state === "idle") {
				this.#turn = undefined;
				this.#turnActivity = false;
			}
			this.#push({
				kind: "state",
				turnId,
				state,
				stopReason: string(update.stopReason) || undefined,
				errorMessage: string(object(update.error).message) || undefined,
			});
		}
	}

	#updatePart(
		partId: string,
		part: CloudResponsePart,
		toolIdentity?: { toolName?: string; toolTitle?: string },
	): void {
		// Late patches still belong to the turn that first reported this entity.
		let turnId = this.#parts.get(partId)?.turnId;
		if (!turnId) {
			this.#turn ??= randomUUID();
			turnId = this.#turn;
		}
		if (turnId === this.#turn) this.#turnActivity = true;
		this.#parts.set(partId, { turnId, part, ...toolIdentity });
		this.#push({ kind: "part", turnId, partId, part });
	}

	#failPending(): void {
		for (const request of this.#pending.values()) request.reject(new DevinCloudError("Devin Cloud disconnected."));
		this.#pending.clear();
	}

	#push(event: DevinCloudEvent): void {
		this.#queue.push(event);
		this.#signalEvents();
	}

	#signalEvents(): void {
		this.#eventsChanged.resolve();
	}

	#resetEvents(): void {
		this.#eventsChanged = Promise.withResolvers<void>();
	}
}
