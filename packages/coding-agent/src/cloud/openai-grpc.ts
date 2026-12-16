import { type ClientHttp2Session, connect, sensitiveHeaders } from "node:http2";

const cloudOrigin = "https://codex-cloud-backend.chatgpt.com";
const threadService = "/oaiproto.codex_app_server_backend.ThreadService/";
const maxFrameBytes = 64 * 1024 * 1024;

export class CloudRpcError extends Error {
	readonly status: string | undefined;
	constructor(status?: string) {
		super(status === "16" ? "OpenAI rejected the cloud login." : "OpenAI cloud request failed.");
		this.status = status;
	}
}

type ThreadMethod =
	| "Prewarm"
	| "UpdateConfig"
	| "ListTurns"
	| "ListItems"
	| "AddUserMessage"
	| "InterruptTurn"
	| "Attach";

export class OpenAICloudTransport {
	readonly #headers: { authorization: string; "chatgpt-account-id": string };
	readonly #connect: () => ClientHttp2Session;
	#session: ClientHttp2Session | undefined;

	constructor(token: string, accountId: string, open = () => connect(cloudOrigin)) {
		this.#headers = { authorization: `Bearer ${token}`, "chatgpt-account-id": accountId };
		this.#connect = open;
	}

	async unary(method: Exclude<ThreadMethod, "Attach">, payload: Buffer, signal: AbortSignal): Promise<Buffer> {
		let reply: Buffer | undefined;
		for await (const frame of this.#request(method, payload, signal)) {
			if (reply) throw new CloudRpcError();
			reply = frame;
		}
		if (!reply) throw new CloudRpcError();
		return reply;
	}

	attach(payload: Buffer, signal: AbortSignal, onReady?: () => void): AsyncIterable<Buffer> {
		return this.#request("Attach", payload, signal, onReady);
	}

	close(): void {
		this.#session?.destroy();
		this.#session = undefined;
	}

	async *#request(
		method: ThreadMethod,
		payload: Buffer,
		signal: AbortSignal,
		onReady?: () => void,
	): AsyncGenerator<Buffer> {
		signal.throwIfAborted();
		if (payload.length > maxFrameBytes) throw new CloudRpcError();
		if (!this.#session || this.#session.closed || this.#session.destroyed) {
			this.#session = this.#connect();
			this.#session.on("error", () => {});
		}
		const stream = this.#session.request(
			{
				":method": "POST",
				":path": `${threadService}${method}`,
				"content-type": "application/grpc",
				te: "trailers",
				...this.#headers,
				[sensitiveHeaders]: Object.keys(this.#headers),
			},
			{ signal },
		);
		// A deadline covers native RPC setup without expiring a connected event stream.
		const timer = setTimeout(() => stream.destroy(new CloudRpcError()), 150_000);
		let status: string | undefined;
		stream.on("response", (headers) => {
			if (method === "Attach") clearTimeout(timer);
			if (headers[":status"] !== 200) {
				stream.destroy(
					new CloudRpcError(headers[":status"] === 401 ? "16" : headers[":status"] === 403 ? "7" : undefined),
				);
				return;
			}
			if (typeof headers["grpc-status"] === "string" && headers["grpc-status"] !== "0")
				status = headers["grpc-status"];
			if (!status) onReady?.();
		});
		stream.on("trailers", (headers) => {
			if (typeof headers["grpc-status"] === "string") status = headers["grpc-status"];
		});
		const header = Buffer.alloc(5);
		header.writeUInt32BE(payload.length, 1);
		stream.end(Buffer.concat([header, payload]));
		let headerSize = 0;
		let frame: Buffer | undefined;
		let frameSize = 0;
		try {
			for await (const chunk of stream as AsyncIterable<Buffer>) {
				let offset = 0;
				while (offset < chunk.length) {
					if (!frame) {
						const copied = chunk.copy(header, headerSize, offset, offset + 5 - headerSize);
						headerSize += copied;
						offset += copied;
						if (headerSize < 5) break;
						const size = header.readUInt32BE(1);
						if (header[0] !== 0 || size > maxFrameBytes) throw new CloudRpcError();
						frame = Buffer.alloc(size);
						frameSize = 0;
					}
					const copied = chunk.copy(frame, frameSize, offset, offset + frame.length - frameSize);
					offset += copied;
					frameSize += copied;
					if (frameSize === frame.length) {
						yield frame;
						frame = undefined;
						headerSize = 0;
					}
				}
			}
			if (status !== "0" || frame || headerSize) throw new CloudRpcError(status);
		} catch (error) {
			signal.throwIfAborted();
			throw error instanceof CloudRpcError ? error : new CloudRpcError(status);
		} finally {
			clearTimeout(timer);
			stream.destroy();
		}
	}
}
