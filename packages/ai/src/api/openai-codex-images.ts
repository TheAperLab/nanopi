/**
 * Image generation through the Codex Responses endpoint's hosted
 * `image_generation` tool. A ChatGPT OAuth session draws with its own
 * subscription, so this is its own image api rather than a local carrier
 * smuggled into a chat model.
 *
 * The request follows the streaming Codex path that oh-my-pi uses for hosted
 * images: the same auth/account headers plus Codex session headers, a streamed
 * `/codex/responses` request with `instructions`, and a hosted tool carrying
 * `action` / `output_format`. `image_generation_call` results are collected from
 * `response.output_item.done` and `response.completed` events.
 */

import type { AssistantImages, ImageModel, ImagesContext, ImagesFunction, ImagesOptions, Usage } from "../types.ts";
import { calculateCost } from "../utils/cost.ts";
import { formatProviderError, normalizeProviderError, truncateErrorText } from "../utils/error-body.ts";
import { headersToRecord } from "../utils/headers.ts";
import { getNanoPiUserAgent } from "../utils/nanopi-user-agent.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { uuidv7 } from "../utils/uuid.ts";

const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const JWT_CLAIM_PATH = "https://api.openai.com/auth" as const;
const REQUEST_IDENTITY_METADATA_KEY = "nanopi.requestIdentity";
const RESPONSES_LITE_HEADER = "x-openai-internal-codex-responses-lite";
const MAX_ERROR_BODY_CHARS = 4000;
// Codex's hosted image tool is invoked under a chat model; an image catalog id
// like `gpt-image-1` is not accepted by the ChatGPT-account Codex endpoint.
const DEFAULT_CODEX_CARRIER_MODEL = "gpt-6.1-sol";
const IMAGE_SYSTEM_INSTRUCTION =
	"You are an AI image generator. Generate images based on user descriptions. Focus on creating high-quality, visually appealing images that match the user's request.";

interface CodexImageIdentity {
	sessionId: string;
	threadId: string;
}

interface ImageGenerationCall {
	type: "image_generation_call";
	result?: string | null;
	status?: string | null;
	size?: string;
	quality?: string;
}

interface CodexImageResponse {
	id?: string;
	status?: string;
	output?: Array<ImageGenerationCall | { type?: string }>;
	usage?: {
		input_tokens?: number;
		output_tokens?: number;
		total_tokens?: number;
		input_tokens_details?: { cached_tokens?: number | null; cache_write_tokens?: number | null } | null;
		output_tokens_details?: { reasoning_tokens?: number };
	};
	error?: { message?: string; code?: string | number } | null;
}

interface CodexImageEvent {
	type?: string;
	item?: ImageGenerationCall | { type?: string };
	response?: CodexImageResponse;
	error?: { message?: string } | null;
	message?: string;
}

interface ParsedResponse extends CodexImageResponse {
	/** Raw response text on a non-2xx response, used for diagnostics. */
	body?: string;
}

function extractAccountId(token: string): string {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) throw new Error("Invalid token");
		const payload = JSON.parse(atob(parts[1]));
		const accountId = payload?.[JWT_CLAIM_PATH]?.chatgpt_account_id;
		if (!accountId) throw new Error("No account ID in token");
		return accountId;
	} catch {
		throw new Error("Failed to extract accountId from token");
	}
}

function resolveCodexUrl(baseUrl?: string): string {
	const raw = baseUrl && baseUrl.trim().length > 0 ? baseUrl : DEFAULT_CODEX_BASE_URL;
	const normalized = raw.replace(/\/+$/, "");
	if (normalized.endsWith("/codex/responses")) return normalized;
	if (normalized.endsWith("/codex")) return `${normalized}/responses`;
	return `${normalized}/codex/responses`;
}

function resolveIdentity(options?: ImagesOptions): CodexImageIdentity {
	if (options?.codexRequestIdentity) {
		const { sessionId, threadId } = options.codexRequestIdentity;
		if (sessionId.length > 0 && threadId.length > 0) return { sessionId, threadId };
	}
	const value = options?.metadata?.[REQUEST_IDENTITY_METADATA_KEY];
	if (value && typeof value === "object") {
		const identity = value as Partial<CodexImageIdentity>;
		if (
			typeof identity.sessionId === "string" &&
			identity.sessionId.length > 0 &&
			typeof identity.threadId === "string" &&
			identity.threadId.length > 0
		) {
			return { sessionId: identity.sessionId, threadId: identity.threadId };
		}
	}
	const id = uuidv7();
	return { sessionId: id, threadId: id };
}

function buildHeaders(
	model: ImageModel<string>,
	apiKey: string,
	identity: CodexImageIdentity,
	options?: ImagesOptions,
): Headers {
	const accountId = extractAccountId(apiKey);
	const headers = new Headers({
		originator: "nanopi",
		"User-Agent": getNanoPiUserAgent(),
		Authorization: `Bearer ${apiKey}`,
		"chatgpt-account-id": accountId,
		accept: "text/event-stream",
		"content-type": "application/json",
		[RESPONSES_LITE_HEADER]: "true",
		"session-id": identity.sessionId,
		"thread-id": identity.threadId,
		"x-client-request-id": identity.sessionId,
	});
	for (const [name, value] of Object.entries({ ...model.headers, ...options?.headers })) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
	// Authentication and Codex session identity are canonical: caller/model
	// headers may add values but cannot swap the logical request identity.
	headers.set("Authorization", `Bearer ${apiKey}`);
	headers.set("chatgpt-account-id", accountId);
	headers.set(RESPONSES_LITE_HEADER, "true");
	headers.set("session-id", identity.sessionId);
	headers.set("thread-id", identity.threadId);
	headers.set("x-client-request-id", identity.sessionId);
	// HTTP requests do not carry OpenAI-Beta; oh-my-pi only sends it on the
	// WebSocket handshake.
	headers.delete("OpenAI-Beta");
	headers.delete("openai-beta");
	return headers;
}

function buildInput(context: ImagesContext): unknown[] {
	const content = context.input.map((item) => {
		if (item.type === "text") {
			return { type: "input_text" as const, text: sanitizeSurrogates(item.text) };
		}
		return {
			type: "input_image" as const,
			detail: "auto",
			image_url: `data:${item.mimeType};base64,${item.data}`,
		};
	});
	return [{ role: "user", content }];
}

/** Codex ignores `size` on the tool unless it is a concrete pixel dimension. */
function resolveImageSize(options?: ImagesOptions): string | undefined {
	const size = options?.size?.trim();
	if (size && /^\d+x\d+$/.test(size)) return size;
	const ratio = options?.aspectRatio?.trim();
	const match = ratio?.match(/^(\d+):(\d+)$/);
	if (!match) return undefined;
	const width = Number(match[1]);
	const height = Number(match[2]);
	if (width === height) return "1024x1024";
	return width > height ? "1536x1024" : "1024x1536";
}

function parseUsage(response: Pick<CodexImageResponse, "usage">, model: ImageModel<string>): Usage | undefined {
	if (!response.usage) return undefined;
	const details = response.usage.input_tokens_details;
	const cacheReadReported = typeof details?.cached_tokens === "number";
	const cached = details?.cached_tokens ?? 0;
	const cacheWrite = details?.cache_write_tokens ?? 0;
	const input = Math.max(0, (response.usage.input_tokens ?? 0) - cached - cacheWrite);
	const usage: Usage = {
		input,
		output: response.usage.output_tokens ?? 0,
		cacheRead: cached,
		cacheWrite,
		cacheReported: cacheReadReported || typeof details?.cache_write_tokens === "number",
		cacheUnknown: cacheReadReported ? 0 : input,
		reasoning: response.usage.output_tokens_details?.reasoning_tokens ?? 0,
		totalTokens: response.usage.total_tokens ?? 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	return usage;
}

/**
 * The `model` field Codex expects for a hosted `image_generation` request.
 * Prefer the caller's current chat model so the draw uses the account's selected
 * model, falling back to a known Codex chat model for direct image-API callers.
 */
function resolveCarrierModel(model: ImageModel<string>, options?: ImagesOptions): string {
	const carrier = options?.carrierModel;
	if (carrier && carrier.provider === model.provider && carrier.id.trim().length > 0) return carrier.id;
	return DEFAULT_CODEX_CARRIER_MODEL;
}

function errorMessage(text: string): string {
	try {
		const parsed = JSON.parse(text) as { detail?: string; error?: { message?: string } };
		return parsed.detail ?? parsed.error?.message ?? text;
	} catch {
		return text;
	}
}

function failureMessage(response: CodexImageResponse, status: number, ok: boolean, body?: string): string {
	const raw = response.error?.message;
	const message = typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
	// In-band SSE errors (`error` / `response.failed`) travel with HTTP 200; the
	// status is transport metadata, not the failure reason. Only HTTP failures
	// get the `HTTP <status>` prefix, matching the Non-2xx body contract.
	const detail =
		message ?? (response.status === "incomplete" || response.status === "failed" ? response.status : "failed");
	if (!ok) {
		const base = `Codex image generation failed with HTTP ${status}: ${detail}`;
		if (body && !base.includes(body)) return `${base}: ${truncateErrorText(body, MAX_ERROR_BODY_CHARS)}`;
		return base;
	}
	return `Codex image generation failed with ${detail}`;
}

/** Minimal SSE framing: split `data:` lines into JSON events. */
async function* readSseEvents(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<unknown> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	const flush = (): unknown[] => {
		const events: unknown[] = [];
		// Drain every complete line in one pass. A single network chunk can carry
		// several SSE frames; stopping at the first blank line would strand the
		// rest in the buffer and lose `response.completed`.
		for (;;) {
			const separator = buffer.indexOf("\n");
			if (separator === -1) break;
			const line = buffer.slice(0, separator).replace(/\r$/, "");
			buffer = buffer.slice(separator + 1);
			if (!line.startsWith("data:")) continue;
			const data = line.slice("data:".length).trim();
			if (data.length === 0 || data === "[DONE]") continue;
			try {
				events.push(JSON.parse(data));
			} catch {
				// Ignore malformed frames; a usable completion still decides the result.
			}
		}
		return events;
	};
	try {
		while (true) {
			if (signal?.aborted) throw new Error("Request was aborted");
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			for (;;) {
				const events = flush();
				if (events.length === 0) break;
				for (const event of events) yield event;
			}
		}
		buffer += decoder.decode();
		for (;;) {
			const events = flush();
			if (events.length === 0) break;
			for (const event of events) yield event;
		}
	} finally {
		reader.releaseLock();
	}
}

function collectResponse(response: CodexImageResponse): CodexImageResponse {
	const output: Array<ImageGenerationCall | { type?: string }> = [];
	for (const item of response.output ?? []) {
		if (item.type !== "image_generation_call") continue;
		const call = item as ImageGenerationCall;
		if (typeof call.result === "string" && call.result.length > 0) output.push(call);
	}
	return { ...response, output };
}

async function parseStream(body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<CodexImageResponse> {
	const fallback: ImageGenerationCall[] = [];
	let completed: CodexImageResponse | undefined;
	let failed: CodexImageResponse["error"];
	for await (const eventValue of readSseEvents(body, signal)) {
		const event = eventValue as CodexImageEvent;
		if (event.type === "error") {
			const message = event.error?.message ?? event.message ?? "OpenAI image request failed";
			failed = { message };
			break;
		}
		if (event.type === "response.failed") {
			failed = event.response?.error ?? { message: "OpenAI image request failed" };
			break;
		}
		if (event.type === "response.output_item.done" && event.item?.type === "image_generation_call") {
			const call = event.item as ImageGenerationCall;
			if (typeof call.result === "string" && call.result.length > 0) fallback.push(call);
		}
		if ((event.type === "response.completed" || event.type === "response.done") && event.response) {
			completed = event.response;
		}
	}
	if (failed) return { error: failed };
	const response = completed ?? { output: fallback };
	const collected = collectResponse(response);
	return collected.output && collected.output.length > 0 ? collected : { ...response, output: fallback };
}

/** Image generation over ChatGPT OAuth using the hosted Responses tool. */
export const generateImages: ImagesFunction<ImagesOptions> = async (
	model: ImageModel<string>,
	context: ImagesContext,
	options?: ImagesOptions,
) => {
	const output: AssistantImages = {
		api: model.api,
		provider: model.provider,
		model: model.id,
		output: [],
		stopReason: "stop",
		timestamp: Date.now(),
	};

	try {
		const apiKey = options?.apiKey;
		if (!apiKey) throw new Error(`No API key for provider: ${model.provider}`);
		const identity = resolveIdentity(options);
		const input = buildInput(context);
		const hasInputImage = context.input.some((item) => item.type === "image");
		const size = resolveImageSize(options);
		const body = {
			model: resolveCarrierModel(model, options),
			store: false,
			stream: true,
			// The Lite header makes the backend validate reasoning.context;
			// without it the request is rejected with HTTP 400.
			reasoning: { context: "all_turns" },
			instructions: IMAGE_SYSTEM_INSTRUCTION,
			input,
			tools: [
				{
					type: "image_generation",
					action: hasInputImage ? "edit" : "generate",
					output_format: "webp",
					...(size ? { size } : {}),
				},
			],
			tool_choice: { type: "image_generation" },
		};
		const nextBody = await options?.onPayload?.(body, model);
		const requestBody = (nextBody ?? body) as typeof body;

		const { data, response: rawResponse } = await retryProviderRequest(
			() =>
				(options?.fetch ?? globalThis.fetch)(resolveCodexUrl(model.baseUrl), {
					method: "POST",
					headers: buildHeaders(model, apiKey, identity, options),
					body: JSON.stringify(requestBody),
					...(options?.signal ? { signal: options.signal } : {}),
				}).then(async (res) => {
					if (!res.ok) {
						const text = await res.text();
						return {
							data: { error: { message: errorMessage(text) }, body: text } as ParsedResponse,
							response: res,
						};
					}
					// A JSON body also exposes getReader(), so it must not be treated as
					// SSE: the data:-only parser would drop the image and report "no image".
					const isSse = res.headers.get("content-type")?.includes("text/event-stream") ?? false;
					const data: ParsedResponse =
						isSse && res.body ? await parseStream(res.body, options?.signal) : { output: [] };
					if (!isSse) {
						const text = await res.text();
						try {
							Object.assign(data, JSON.parse(text) as CodexImageResponse);
						} catch {
							Object.assign(data, { error: { message: errorMessage(text) } });
						}
					}
					return { data, response: res };
				}),
			{
				maxRetries: options?.maxRetries,
				maxRetryDelayMs: options?.maxRetryDelayMs,
				signal: options?.signal,
				onErrorResponse: options?.onErrorResponse,
				// Codex image errors are terminal: a rejected tool config or exhausted
				// quota will not change on retry. Throttles are surfaced to the caller.
				noRetryStatuses: [408, 409, 429],
			},
			model,
		);
		await options?.onResponse?.({ status: rawResponse.status, headers: headersToRecord(rawResponse.headers) }, model);

		output.responseId = data.id;
		output.usage = parseUsage(data, model);

		if (!rawResponse.ok || data.error) {
			output.stopReason = "error";
			output.errorMessage = failureMessage(data, rawResponse.status, rawResponse.ok, data.body);
			return output;
		}

		for (const item of data.output ?? []) {
			if (item.type !== "image_generation_call") continue;
			const call = item as ImageGenerationCall;
			if (typeof call.result !== "string" || call.result.length === 0) continue;
			output.output.push({ type: "image", mimeType: "image/webp", data: call.result });
		}

		if (output.output.length === 0) {
			output.stopReason = "error";
			output.errorMessage = "The Codex image tool returned no image.";
		}
		return output;
	} catch (error) {
		output.stopReason = options?.signal?.aborted ? "aborted" : "error";
		output.errorMessage = formatProviderError(normalizeProviderError(error));
		return output;
	}
};
