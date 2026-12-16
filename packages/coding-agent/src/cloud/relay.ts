import { addAbortListener } from "node:events";
import { CloudError, type JsonObject, object, type RelayCredentials, string } from "./github.ts";

const relayProtocol = "json.reliable.webpubsub.azure.v1";
const maxChunks = 32;

async function receive<T>(work: Promise<T>, signal: AbortSignal, timeoutMs: number, operation: string): Promise<T> {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
	const abort = Promise.withResolvers<never>();
	using _listener = addAbortListener(deadline, () =>
		abort.reject(new CloudError(`${operation} timed out or was cancelled.`)),
	);
	return await Promise.race([work, abort.promise]);
}

export class AhpError extends CloudError {
	readonly code: number | undefined;
	constructor(operation: string, code: unknown) {
		const number = typeof code === "number" && Number.isSafeInteger(code) ? code : undefined;
		super(`Cloud session ${operation} failed${number === undefined ? "" : ` (AHP ${number})`}.`);
		this.code = number;
	}
}

export class CloudRelay {
	readonly #socket: WebSocket;
	readonly #credentials: RelayCredentials;
	readonly #ready = Promise.withResolvers<void>();
	readonly #closed = Promise.withResolvers<void>();
	readonly #joins = new Set<number>();
	readonly #requests = new Map<number, ReturnType<typeof Promise.withResolvers<JsonObject>> & { method: string }>();
	readonly #chunks = new Map<string, Map<number, Buffer>>();
	#ack = 0;
	#openingAck = 0;
	#sequence = 0;
	#requestId = 0;
	#clientSeq = 0;
	#generation: unknown;
	#ended = false;
	onAction?: (envelope: JsonObject) => void;
	readonly closed = this.#closed.promise;

	private constructor(credentials: RelayCredentials) {
		this.#credentials = credentials;
		this.#socket = new WebSocket(credentials.relayUrl, relayProtocol);
		this.#socket.addEventListener("error", () => this.close());
		this.#socket.addEventListener("close", () => this.close());
		this.#socket.addEventListener("message", ({ data }) => {
			if (this.#ended || typeof data !== "string") return;
			try {
				this.#receive(object(JSON.parse(data)));
			} catch {
				this.close();
			}
		});
	}

	static async open(credentials: RelayCredentials, signal: AbortSignal): Promise<CloudRelay> {
		let relay: CloudRelay | undefined;
		try {
			relay = new CloudRelay(credentials);
			await receive(relay.#ready.promise, signal, 25_000, "Cloud relay connection");
			return relay;
		} catch (error) {
			relay?.close();
			if (error instanceof CloudError) throw error;
			throw new CloudError("Cloud relay connection failed.");
		}
	}

	close(): void {
		if (this.#ended) return;
		this.#ended = true;
		const error = new CloudError("The cloud relay disconnected.");
		this.#ready.reject(error);
		for (const request of this.#requests.values()) request.reject(error);
		this.#requests.clear();
		this.#chunks.clear();
		this.#closed.resolve();
		this.#socket.close();
	}

	#send(frame: JsonObject): void {
		if (this.#ended || this.#socket.readyState !== WebSocket.OPEN)
			throw new CloudError("The cloud relay is disconnected.");
		this.#socket.send(JSON.stringify(frame));
	}

	#publish(data: JsonObject): number {
		const ackId = ++this.#ack;
		this.#send({ type: "sendToGroup", group: this.#credentials.toHost, ackId, dataType: "json", noEcho: true, data });
		return ackId;
	}

	#receive(frame: JsonObject): void {
		if (frame.type === "system" && frame.event === "connected") {
			for (const group of [this.#credentials.broadcast, this.#credentials.toClient]) {
				const ackId = ++this.#ack;
				this.#joins.add(ackId);
				this.#send({ type: "joinGroup", group, ackId });
			}
			return;
		}
		if (frame.type === "ack") {
			if (frame.success !== true && object(frame.error).name !== "Duplicate") {
				this.close();
				return;
			}
			if (typeof frame.ackId === "number" && this.#joins.delete(frame.ackId) && this.#joins.size === 0) {
				this.#openingAck = this.#publish({ kind: "capabilities", accepts: ["batch"] });
			} else if (frame.ackId === this.#openingAck) {
				this.#ready.resolve();
			}
			return;
		}
		if (frame.type !== "message" || frame.from !== "group") return;
		if (typeof frame.sequenceId === "number" && Number.isSafeInteger(frame.sequenceId)) {
			const duplicate = frame.sequenceId <= this.#sequence;
			this.#sequence = Math.max(this.#sequence, frame.sequenceId);
			this.#send({ type: "sequenceAck", sequenceId: this.#sequence });
			if (duplicate) return;
		}
		if (frame.group !== this.#credentials.toClient && frame.group !== this.#credentials.broadcast) return;
		const envelope = object(frame.data);
		const { generation } = envelope;
		if (this.#generation !== undefined && generation !== undefined && generation !== this.#generation) return;
		switch (envelope.kind) {
			case "message":
				this.#message(object(envelope.data), generation);
				break;
			case "batch":
				if (Array.isArray(envelope.items) && envelope.items.length <= 256) {
					for (const message of envelope.items) this.#message(object(message), generation);
				}
				break;
			case "chunk": {
				const group = string(envelope.group_id);
				const { seq, total } = envelope;
				const bytes = string(envelope.bytes);
				if (
					!group ||
					!bytes ||
					bytes.length > 1_000_000 ||
					typeof seq !== "number" ||
					typeof total !== "number" ||
					!Number.isSafeInteger(seq) ||
					!Number.isSafeInteger(total) ||
					seq < 0 ||
					seq >= total ||
					total > maxChunks
				)
					return;
				const key = `${generation ?? ""}:${group}`;
				if (!this.#chunks.has(key) && this.#chunks.size >= 4)
					throw new CloudError("Cloud relay exceeded its pending frame limit.");
				const parts = this.#chunks.get(key) ?? new Map<number, Buffer>();
				parts.set(seq, Buffer.from(bytes, "base64"));
				this.#chunks.set(key, parts);
				if (parts.size === total) {
					this.#chunks.delete(key);
					const complete = Array.from({ length: total }, (_, index) => parts.get(index) ?? Buffer.alloc(0));
					this.#message(object(JSON.parse(Buffer.concat(complete).toString("utf8"))), generation);
				}
				break;
			}
			case "closed":
				if (frame.group === this.#credentials.toClient && this.#generation !== undefined) this.close();
				break;
		}
	}

	#message(message: JsonObject, generation: unknown): void {
		if (message.jsonrpc !== "2.0") return;
		if (typeof message.method === "string") {
			if (typeof message.id === "number" || typeof message.id === "string") {
				// The host never gets local resources or credentials through client RPCs.
				this.#publish({
					kind: "message",
					data: {
						jsonrpc: "2.0",
						id: message.id,
						error: { code: -32601, message: "Client method unavailable" },
					},
				});
			} else if (message.method === "action") {
				this.onAction?.(object(message.params));
			}
			return;
		}
		if (typeof message.id !== "number") return;
		const request = this.#requests.get(message.id);
		if (!request) return;
		if (message.error) {
			request.reject(new AhpError(request.method, object(message.error).code));
		} else {
			if (request.method === "initialize") {
				this.#generation = generation;
				this.#publish({ kind: "capabilities", accepts: ["batch"] });
			}
			request.resolve(object(message.result));
		}
	}

	async request(method: string, params: JsonObject, signal: AbortSignal): Promise<JsonObject> {
		const id = ++this.#requestId;
		const pending = { method, ...Promise.withResolvers<JsonObject>() };
		this.#requests.set(id, pending);
		try {
			this.#publish({ kind: "message", data: { jsonrpc: "2.0", id, method, params } });
			return await receive(pending.promise, signal, 35_000, `Cloud session ${method}`);
		} finally {
			this.#requests.delete(id);
		}
	}

	dispatch(channel: string, action: JsonObject): number {
		const clientSeq = ++this.#clientSeq;
		this.#publish({
			kind: "message",
			data: {
				jsonrpc: "2.0",
				method: "dispatchAction",
				params: { channel, clientSeq, action },
			},
		});
		return clientSeq;
	}
}
