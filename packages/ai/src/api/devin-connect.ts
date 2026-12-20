import { randomBytes, randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import {
	assertConnectRequestFrame,
	bytesField,
	decodeProto,
	doubleField,
	encodeConnectRequest,
	messageField,
	readConnectFrames,
	uintField,
} from "../devin/connect-wire.ts";
import { DEVIN_CONNECT_URL } from "../devin/endpoint.ts";
import { DEVIN_SESSION_TOKEN_PREFIX, parseDevinSessionToken } from "../devin/session-token.ts";
import type {
	AssistantMessage,
	ImageContent,
	Model,
	SimpleStreamOptions,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingContent,
	ToolCall,
	TranscriptContext,
} from "../types.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { calculateCost } from "../utils/cost.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { parseToolCallArguments } from "../utils/json-parse.ts";
import { contentText } from "../utils/text.ts";
import { getCurrentSystemPrompt, getCurrentTools } from "../utils/transcript.ts";
import { transformMessages } from "./transform-messages.ts";

const TIMEOUT_MS = 10 * 60_000;
const CLIENT_NAME = "nanopi";
const CLIENT_VERSION = "1.0.0"; // Version of nanopi's Devin Connect adapter.
const CLIENT_FINGERPRINT = randomBytes(366).toString("hex");
const SIGN_IN = "Sign in with `nanopi auth login --provider devin`.";

type DevinModel = Model<"devin-connect">;
type PendingToolCall = { id: string; name: string; args: Buffer[]; error?: string };

function chatMessage(source: number, fields: readonly Buffer[]): Buffer {
	return messageField(3, [bytesField(1, randomUUID()), uintField(2, source), ...fields]);
}

function imageFields(content: string | (TextContent | ImageContent)[]): Buffer[] {
	if (typeof content === "string") return [];
	return content.flatMap((part) =>
		part.type === "image" ? [messageField(10, [bytesField(1, part.data), bytesField(2, part.mimeType)])] : [],
	);
}

/** GetChatMessage fields follow WindsurfAPI's direct Connect transport. */
function encodeRequest(
	model: DevinModel,
	context: TranscriptContext,
	token: string,
	options: SimpleStreamOptions,
): Buffer<ArrayBuffer> {
	const toolChoice: unknown = options.toolChoice;
	if (toolChoice !== undefined && toolChoice !== "auto" && toolChoice !== "none") {
		throw new Error(
			`Devin Connect does not support toolChoice ${JSON.stringify(toolChoice)}; expected "auto" or "none"`,
		);
	}
	const tools = options.toolChoice === "none" ? [] : getCurrentTools(context.messages);
	const prompt = getCurrentSystemPrompt(context.messages) || (tools.length ? "You are a helpful assistant." : "");
	const level = model.thinkingLevelMap;
	const selector = level?.[options.reasoning ?? "off"] ?? level?.medium ?? level?.high ?? model.id;
	const fields = [
		messageField(1, [
			bytesField(1, CLIENT_NAME),
			bytesField(2, CLIENT_VERSION),
			bytesField(3, token),
			bytesField(4, "en"),
			bytesField(5, process.platform === "win32" ? "windows" : process.platform),
			bytesField(7, CLIENT_VERSION),
			bytesField(12, CLIENT_NAME),
			bytesField(31, CLIENT_FINGERPRINT),
		]),
		bytesField(2, prompt),
	];
	for (const message of transformMessages(context.messages, model)) {
		if (message.role === "user") {
			fields.push(chatMessage(1, [bytesField(3, contentText(message.content)), ...imageFields(message.content)]));
		} else if (message.role === "assistant") {
			for (const part of message.content) {
				if (part.type === "text") fields.push(chatMessage(2, [bytesField(3, part.text)]));
				if (part.type === "toolCall") {
					fields.push(
						chatMessage(2, [
							messageField(6, [
								bytesField(1, part.id),
								bytesField(2, part.name),
								bytesField(3, JSON.stringify(part.arguments)),
							]),
						]),
					);
				}
			}
		} else if (message.role === "toolResult") {
			fields.push(
				chatMessage(4, [
					bytesField(3, contentText(message.content) || "[tool result]"),
					bytesField(7, message.toolCallId),
					...(message.isError ? [uintField(9, 1)] : []),
					...imageFields(message.content),
				]),
			);
		}
	}
	const maxTokens = options.maxTokens ?? Math.min(model.maxTokens, 8192);
	if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new Error("Invalid Devin Connect output token limit");
	const contextWindow =
		Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : 128_000;
	const temperature = options.temperature ?? 1;
	if (!Number.isFinite(temperature)) throw new Error("Invalid Devin Connect temperature");
	fields.push(
		uintField(7, 5),
		messageField(8, [
			uintField(1, 1),
			uintField(2, maxTokens),
			uintField(3, contextWindow),
			doubleField(5, Math.max(0.001, temperature)),
			uintField(7, 40),
			doubleField(8, 0.95),
		]),
		messageField(15, [bytesField(1, randomUUID()), uintField(2, 1), uintField(3, 4)]),
		bytesField(16, options.sessionId || randomUUID()),
		uintField(20, 1),
		bytesField(21, selector),
	);
	for (const tool of tools) {
		fields.push(
			messageField(10, [
				bytesField(1, tool.name),
				bytesField(2, tool.description),
				bytesField(3, JSON.stringify(tool.parameters)),
			]),
		);
	}
	return encodeConnectRequest(Buffer.concat(fields));
}

function connectHeaders(model: DevinModel, token: string, options: StreamOptions): Headers {
	const headers = new Headers(model.headers);
	for (const [name, value] of Object.entries(options.headers ?? {})) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
	for (const name of ["host", "content-length", "transfer-encoding", "connect-content-encoding"]) headers.delete(name);
	headers.set("accept", "*/*");
	headers.set("content-type", "application/connect+proto");
	headers.set("connect-protocol-version", "1");
	headers.set("connect-accept-encoding", "gzip");
	headers.set("user-agent", "connect-es/2.0.0");
	// This RPC uses the session credential in its own Basic format, not Bearer or RFC 7617.
	headers.set("authorization", `Basic ${token}-${token}`);
	return headers;
}

function checkTrailer(payload: Buffer): void {
	let trailer: Record<string, unknown>;
	try {
		trailer = JSON.parse(payload.toString("utf8"));
		if (!trailer || typeof trailer !== "object" || Array.isArray(trailer)) throw new Error();
	} catch {
		throw new Error("Invalid Devin Connect end frame");
	}
	// Connect defines success as an end frame that omits `error`; `{"error": null}` is invalid.
	if (!Object.hasOwn(trailer, "error")) return;
	const error = trailer.error;
	if (typeof error !== "object" || error === null || Array.isArray(error)) {
		throw new Error("Invalid Devin Connect end frame");
	}
	const code = (error as { code?: unknown }).code;
	if (typeof code !== "string") throw new Error("Invalid Devin Connect end frame");
	switch (code) {
		case "unauthenticated":
			throw new Error(`Devin Connect could not authenticate the session. ${SIGN_IN}`);
		case "permission_denied":
			throw new Error("Devin Connect denied access to this model or request");
		case "resource_exhausted":
			throw new Error("Devin Connect rate limit or account quota reached");
		case "unavailable":
			throw new Error("Devin Connect is temporarily unavailable");
		default:
			throw new Error(`Devin Connect rejected the request (code: ${code})`);
	}
}

async function consume(
	body: ReadableStream<Uint8Array>,
	model: DevinModel,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	signal: AbortSignal,
): Promise<"stop" | "length" | "toolUse"> {
	const decoder = { text: new StringDecoder("utf8"), thinking: new StringDecoder("utf8") };
	let block: TextContent | ThinkingContent | undefined;
	let finish: number | undefined;
	let sawUsage = false;
	let cacheReadReported = false;
	let cacheWriteReported = false;
	const calls = new Map<string, PendingToolCall>();
	let lastCall: PendingToolCall | undefined;
	const closeBlock = () => {
		if (!block) return;
		stream.push({
			type: `${block.type}_end`,
			contentIndex: output.content.length - 1,
			content: block.type === "text" ? block.text : block.thinking,
			partial: output,
		});
		block = undefined;
	};
	const append = (type: "text" | "thinking", delta: string) => {
		if (!delta) return;
		if (block?.type !== type) {
			closeBlock();
			block = type === "text" ? { type, text: "" } : { type, thinking: "" };
			output.content.push(block);
			stream.push({ type: `${type}_start`, contentIndex: output.content.length - 1, partial: output });
		}
		if (block.type === "text") block.text += delta;
		else block.thinking += delta;
		stream.push({ type: `${type}_delta`, contentIndex: output.content.length - 1, delta, partial: output });
	};
	const finalizeUsage = () => {
		const usage = output.usage;
		if (sawUsage) {
			usage.cacheReported = cacheReadReported || cacheWriteReported;
			usage.cacheUnknown = cacheReadReported ? 0 : usage.input;
		}
		usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		calculateCost(model, usage);
	};
	stream.push({ type: "start", partial: output });
	for await (const { payload, end } of readConnectFrames(body, signal)) {
		if (end) {
			checkTrailer(payload);
			break;
		}
		const fields = decodeProto(payload);
		for (const [tag, type] of [
			[9, "thinking"],
			[3, "text"],
		] as const) {
			for (const field of fields.get(tag) ?? []) {
				if (Buffer.isBuffer(field)) append(type, decoder[type].write(field));
			}
		}
		const stop = fields.get(5)?.at(-1);
		if (typeof stop === "bigint") finish = Number(stop);
		for (const call of fields.get(6) ?? []) {
			if (!Buffer.isBuffer(call)) continue;
			const parts = decodeProto(call);
			const id = parts.get(1)?.at(-1);
			if (Buffer.isBuffer(id) && id.length) {
				const key = id.toString("utf8");
				lastCall = calls.get(key) ?? { id: key, name: "", args: [] };
				calls.set(key, lastCall);
			}
			if (!lastCall) throw new Error("Devin Connect sent a tool fragment without a call id");
			const name = parts.get(2)?.at(-1);
			if (Buffer.isBuffer(name)) lastCall.name ||= name.toString("utf8");
			const args = parts.get(3)?.at(-1) ?? parts.get(4)?.at(-1);
			if (Buffer.isBuffer(args)) lastCall.args.push(args);
			const error = parts.get(5)?.at(-1);
			if (Buffer.isBuffer(error)) lastCall.error = error.toString("utf8");
		}
		const usageFields = fields.get(7) ?? [];
		for (const meta of usageFields) {
			if (!Buffer.isBuffer(meta)) continue;
			const usage = decodeProto(meta);
			for (const [tag, key] of [
				[2, "input"],
				[3, "output"],
				[4, "cacheWrite"],
				[5, "cacheRead"],
			] as const) {
				const value = usage.get(tag)?.at(-1);
				if (typeof value === "bigint" && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
					output.usage[key] = Number(value);
					sawUsage = true;
					if (key === "cacheRead") cacheReadReported = true;
					if (key === "cacheWrite") cacheWriteReported = true;
				}
			}
			const responseModel = usage.get(9)?.at(-1);
			if (Buffer.isBuffer(responseModel)) output.responseModel = responseModel.toString("utf8");
		}
		if (usageFields.length > 0) finalizeUsage();
	}
	append("thinking", decoder.thinking.end());
	append("text", decoder.text.end());
	closeBlock();
	if (finish === undefined) throw new Error("Devin Connect response is missing its stop reason");
	output.rawStopReason = String(finish);
	if (finish === 11) throw new Error("Devin Connect filtered the response");
	if (finish === 13) throw new Error("Devin Connect returned a failed response");
	finalizeUsage();
	if (finish === 1 || finish === 3 || finish === 5 || finish === 9) return "length";
	if (finish === 10 && !calls.size) throw new Error("Devin Connect response is missing its tool call");
	for (const { id, name, args, error } of calls.values()) {
		if (!name) throw new Error("Devin Connect response is missing a tool name");
		const contentIndex = output.content.length;
		const toolCall: ToolCall = { type: "toolCall", id, name, arguments: {} };
		output.content.push(toolCall);
		stream.push({ type: "toolcall_start", contentIndex, partial: output });
		const json = Buffer.concat(args).toString("utf8");
		if (json) stream.push({ type: "toolcall_delta", contentIndex, delta: json, partial: output });
		Object.assign(toolCall, parseToolCallArguments(json));
		if (error) toolCall.argumentsError = error;
		stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
	}
	return calls.size ? "toolUse" : "stop";
}

export const streamSimple: StreamFunction<"devin-connect", SimpleStreamOptions> = (model, context, options = {}) => {
	const stream = new AssistantMessageEventStream();
	const output: AssistantMessage = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [],
		stopReason: "pending",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
	void (async () => {
		let response: Response | undefined;
		let deadline: AbortSignal | undefined;
		try {
			// Never send a Devin session to a configured gateway or follow a redirect.
			if (model.baseUrl !== DEVIN_CONNECT_URL) throw new Error("Devin Connect only supports the official endpoint");
			options.signal?.throwIfAborted();
			if (!options.apiKey?.startsWith(DEVIN_SESSION_TOKEN_PREFIX)) throw new Error(`No Devin session. ${SIGN_IN}`);
			const { token, expires } = parseDevinSessionToken(options.apiKey);
			if (expires <= Date.now()) throw new Error(`Devin session expired. ${SIGN_IN}`);
			deadline = AbortSignal.timeout(options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : TIMEOUT_MS);
			const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
			const generated = encodeRequest(model, context, token, options);
			let body = generated;
			if (options.onPayload) {
				signal.throwIfAborted();
				const replacement = await raceWithAbortSignal(
					Promise.resolve(options.onPayload(Buffer.from(generated), model)),
					signal,
				);
				if (replacement !== undefined) {
					if (!(replacement instanceof Uint8Array)) {
						throw new Error("Devin Connect payload replacement must be a Uint8Array");
					}
					body = Buffer.from(replacement);
					assertConnectRequestFrame(body);
				}
			}
			if (expires <= Date.now()) throw new Error(`Devin session expired. ${SIGN_IN}`);
			signal.throwIfAborted();
			const headers = connectHeaders(model, token, options);
			let request: Promise<Response> | undefined;
			try {
				request = (options.fetch ?? fetch)(DEVIN_CONNECT_URL, {
					method: "POST",
					headers,
					body,
					redirect: "error",
					signal,
				});
				response = await raceWithAbortSignal(request, signal);
			} catch {
				// A transport that ignores the signal may still resolve; drop its body.
				void request?.then(
					(late) => {
						void late.body?.cancel().catch(() => undefined);
					},
					() => undefined,
				);
				throw new Error("Devin Connect request failed");
			}
			const summary = { status: response.status, headers: Object.fromEntries(response.headers) };
			if (!response.ok) {
				if (options.onErrorResponse) {
					await raceWithAbortSignal(Promise.resolve(options.onErrorResponse(summary, model)), signal);
				}
				throw new Error(
					`Devin Connect request failed (HTTP ${response.status})${response.status === 401 ? `. ${SIGN_IN}` : ""}`,
				);
			}
			if (options.onResponse) {
				await raceWithAbortSignal(Promise.resolve(options.onResponse(summary, model)), signal);
			}
			if (
				!response.body ||
				response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/connect+proto"
			) {
				throw new Error("Devin Connect did not return a protobuf stream");
			}
			output.stopReason = await consume(response.body, model, output, stream, signal);
			signal.throwIfAborted();
			stream.push({ type: "done", reason: output.stopReason, message: output });
		} catch (error) {
			output.stopReason = options.signal?.aborted ? "aborted" : "error";
			output.errorMessage =
				output.stopReason === "aborted"
					? "Request aborted"
					: deadline?.aborted
						? "Devin Connect request timed out"
						: error instanceof Error
							? error.message
							: "Devin Connect failed";
			stream.push({ type: "error", reason: output.stopReason, error: output });
		} finally {
			// A body whose cancel never settles must not keep the terminal event from firing.
			void response?.body?.cancel().catch(() => undefined);
			stream.end(output);
		}
	})();
	return stream;
};

export const stream: StreamFunction<"devin-connect"> = streamSimple;
