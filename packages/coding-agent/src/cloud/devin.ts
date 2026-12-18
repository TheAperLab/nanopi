/**
 * Devin Cloud over the ACP v2 WebSocket endpoint (`wss://api.devin.ai/acp/live`).
 *
 * Authentication reuses the `devin` provider's OAuth credential: the same
 * sign-in `nanopi auth login --provider devin` stores, resolved through
 * ModelRuntime so token expiry is handled in one place. No separate PAT prompt
 * or env var is introduced.
 *
 * Devin Cloud is a paid entitlement. The account plan comes from the
 * zero-billable GetUserStatus probe the Devin provider already runs at login;
 * a free account is rejected before the ACP socket is opened.
 */

import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import type { Credential } from "@nanopi/pi-ai";
import { APP_NAME, VERSION } from "../config.ts";
import { AuthStorage } from "../core/auth-storage.ts";
import { ModelRuntime } from "../core/model-runtime.ts";
import { CloudError, type JsonObject, object, string } from "./github.ts";

const ACP_URL = "wss://api.devin.ai/acp/live";
const PROTOCOL_VERSION = 2;
const CONNECT_TIMEOUT_MS = 25_000;
const REQUEST_TIMEOUT_MS = 120_000;

const loginRequired = `not login: Run ${APP_NAME} auth login --provider devin.`;
const planRequired = "no permissions: Upgrade your Devin plan to a paid subscription for Devin Cloud.";

/** GetUserStatus lowercases the plan name; these are the unpaid tiers. */
const FREE_PLANS = new Set(["free", "free_trial", "trial"]);

export class DevinCloudError extends CloudError {}

export interface DevinCloudSession {
	id: string;
}

export interface DevinCloudOptions {
	org?: string;
	resume?: string;
}

export type DevinCloudEvent =
	| { kind: "text"; turnId: string; partId: string; delta: string }
	| {
			kind: "tool";
			turnId: string;
			partId: string;
			name: string;
			title: string;
			status: string;
			input?: string;
			output?: string;
			isError?: boolean;
	  }
	| { kind: "state"; turnId: string; state: string; stopReason?: string }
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

/** Connect with the `devin` provider's stored OAuth credential. */
export async function connectDevinCloud(signal: AbortSignal): Promise<DevinCloud> {
	const credentials = AuthStorage.create();
	let stored = await credentials.read("devin", { signal });
	if (stored?.type !== "oauth") throw new DevinCloudError(loginRequired);
	const runtime = await ModelRuntime.create({ credentials, refreshOnCreate: false, allowModelNetwork: false, signal });
	// The account plan lives in the zero-billable catalog snapshot on the
	// credential. Refresh it with network so a plan upgrade is seen; on failure
	// the provider keeps the previous snapshot, so the cached plan is used.
	await runtime.refresh({ providers: ["devin"], allowNetwork: true, signal });
	stored = await credentials.read("devin", { signal });
	const plan = planOf(stored);
	if (FREE_PLANS.has(plan)) throw new DevinCloudError(planRequired);
	const auth = await runtime.getAuth("devin", { signal });
	const token = auth?.auth.apiKey?.trim();
	if (!token) throw new DevinCloudError(loginRequired);
	return new DevinCloud(token, plan);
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
	#eventsChanged = Promise.withResolvers<void>();
	#socket: WebSocket | undefined;
	#sessionId = "";
	#cwd: string;
	#turn = "";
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
			if (options.resume) {
				await this.#request("session/resume", { sessionId: options.resume, cwd: this.#cwd }, signal);
				this.#sessionId = options.resume;
			} else {
				const result = await this.#request(
					"session/new",
					{
						cwd: this.#cwd,
						...(options.org?.trim() ? { _meta: { "cognition.ai/orgId": options.org.trim() } } : {}),
					},
					signal,
				);
				this.#sessionId = string(result.sessionId);
				if (!this.#sessionId) throw new DevinCloudError("Devin Cloud did not return a session ID.");
			}
			return { id: this.#sessionId };
		} catch (error) {
			this.close();
			throw error;
		}
	}

	async send(prompt: string, signal: AbortSignal): Promise<{ turnId: string }> {
		if (!this.#sessionId) throw new DevinCloudError("Open a Devin Cloud session first.");
		const turnId = randomUUID();
		this.#turn = turnId;
		await this.#request(
			"session/prompt",
			{ sessionId: this.#sessionId, prompt: [{ type: "text", text: prompt }] },
			signal,
		);
		return { turnId };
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
		const failed = Promise.withResolvers<never>();
		socket.addEventListener("open", () => opened.resolve());
		socket.addEventListener("error", () => failed.reject(new DevinCloudError("Devin Cloud connection failed.")));
		socket.addEventListener("close", () => {
			this.#close(true);
		});
		socket.addEventListener("message", ({ data }) => {
			if (typeof data === "string") this.#receive(data);
		});
		await withDeadline(
			Promise.race([opened.promise, failed.promise]),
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
		if (typeof result.protocolVersion !== "number" || result.protocolVersion > PROTOCOL_VERSION)
			throw new DevinCloudError("Devin Cloud selected an unsupported ACP version.");
	}

	async #request(method: string, params: JsonObject, signal: AbortSignal): Promise<JsonObject> {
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
			pending.reject(new DevinCloudError(string(error.message) || "Devin Cloud request failed."));
		} else {
			pending.resolve(object(frame.result));
		}
	}

	#update(params: JsonObject): void {
		const sessionId = string(params.sessionId);
		if (sessionId && this.#sessionId && sessionId !== this.#sessionId) return;
		const update = object(params.update);
		const kind = string(update.sessionUpdate);
		const turnId = this.#turn;
		if (kind === "agent_message_chunk") {
			const text = string(object(update.content).text);
			if (text) this.#push({ kind: "text", turnId, partId: string(update.messageId) || "agent", delta: text });
			return;
		}
		if (kind === "tool_call" || kind === "tool_call_update") {
			const partId = string(update.toolCallId);
			if (!partId) return;
			const state = toolStatus(string(update.status));
			this.#push({
				kind: "tool",
				turnId,
				partId,
				name: string(update.name) || string(update.title) || "tool",
				title: string(update.title) || string(update.name) || "Tool call",
				input: update.rawInput === undefined ? undefined : JSON.stringify(update.rawInput),
				output: toolText(update.content) || undefined,
				...state,
			});
			return;
		}
		if (kind === "state_update") {
			this.#push({
				kind: "state",
				turnId,
				state: string(update.state),
				stopReason: string(update.stopReason) || undefined,
			});
		}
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
