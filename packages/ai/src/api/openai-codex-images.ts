/**
 * Image generation through the Codex Responses endpoint's hosted
 * `image_generation` tool. A ChatGPT OAuth session draws with its own
 * subscription, so this is its own image api rather than a local carrier
 * smuggled into a chat model.
 *
 * Unlike openrouter-images, this uses a non-streaming `/responses` request:
 * the hosted tool puts its result in an `image_generation_call` output item,
 * which the Responses streaming protocol does not surface as an image block.
 * The request is otherwise shaped like the SSE Codex chat request (same auth,
 * account and attribution headers) so the backend accepts it identically.
 */

import type { AssistantImages, ImageModel, ImagesContext, ImagesFunction, ImagesOptions, Usage } from "../types.ts";
import { calculateCost } from "../utils/cost.ts";
import { formatProviderError, normalizeProviderError } from "../utils/error-body.ts";
import { headersToRecord } from "../utils/headers.ts";
import { getNanoPiUserAgent } from "../utils/nanopi-user-agent.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";

const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const JWT_CLAIM_PATH = "https://api.openai.com/auth" as const;
// Codex's hosted image tool is invoked under a chat model; an image catalog id
// like `gpt-image-1` is not accepted by the ChatGPT-account Codex endpoint.
const DEFAULT_CODEX_CARRIER_MODEL = "gpt-6.1-sol";

interface ImageGenerationCall {
	type: "image_generation_call";
	result?: string | null;
	status?: string | null;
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

function buildHeaders(model: ImageModel<string>, apiKey: string, options?: ImagesOptions): Headers {
	const accountId = extractAccountId(apiKey);
	const headers = new Headers({
		originator: "nanopi",
		"User-Agent": getNanoPiUserAgent(),
		Authorization: `Bearer ${apiKey}`,
		"chatgpt-account-id": accountId,
		"OpenAI-Beta": "responses=experimental",
		accept: "application/json",
		"content-type": "application/json",
	});
	for (const [name, value] of Object.entries({ ...model.headers, ...options?.headers })) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
	// Authentication and account identity are canonical: caller/model headers
	// may add values but cannot swap the logical request identity.
	headers.set("Authorization", `Bearer ${apiKey}`);
	headers.set("chatgpt-account-id", accountId);
	return headers;
}

function buildInput(context: ImagesContext): unknown[] {
	const content = context.input.map((item) => {
		if (item.type === "text") {
			return { type: "input_text" as const, text: sanitizeSurrogates(item.text) };
		}
		return {
			type: "input_image" as const,
			image_url: `data:${item.mimeType};base64,${item.data}`,
		};
	});
	return [{ role: "user", content }];
}

function parseUsage(response: CodexImageResponse, model: ImageModel<string>): Usage | undefined {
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

function failureMessage(response: CodexImageResponse, status: number): string {
	const raw = response.error?.message;
	const message = typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
	if (message) return message;
	if (response.status === "incomplete" || response.status === "failed") {
		return `Codex image generation ${response.status}`;
	}
	return `Codex image generation failed with HTTP ${status}`;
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

		const body = {
			model: resolveCarrierModel(model, options),
			store: false,
			stream: false,
			input: buildInput(context),
			tools: [{ type: "image_generation" }],
			tool_choice: { type: "image_generation" },
		};
		const nextBody = await options?.onPayload?.(body, model);
		const requestBody = (nextBody ?? body) as typeof body;

		const { data: response, response: rawResponse } = await retryProviderRequest(
			() =>
				(options?.fetch ?? globalThis.fetch)(resolveCodexUrl(model.baseUrl), {
					method: "POST",
					headers: buildHeaders(model, apiKey, options),
					body: JSON.stringify(requestBody),
					...(options?.signal ? { signal: options.signal } : {}),
				}).then(async (res) => ({
					data: (await res.json()) as CodexImageResponse,
					response: res,
				})),
			{
				maxRetries: options?.maxRetries,
				maxRetryDelayMs: options?.maxRetryDelayMs,
				signal: options?.signal,
				onErrorResponse: options?.onErrorResponse,
			},
			model,
		);
		await options?.onResponse?.({ status: rawResponse.status, headers: headersToRecord(rawResponse.headers) }, model);

		output.responseId = response.id;
		output.usage = parseUsage(response, model);

		if (!rawResponse.ok || response.error) {
			output.stopReason = "error";
			output.errorMessage = failureMessage(response, rawResponse.status);
			return output;
		}

		for (const item of response.output ?? []) {
			if (item.type !== "image_generation_call") continue;
			const call = item as ImageGenerationCall;
			if (typeof call.result !== "string" || call.result.length === 0) continue;
			output.output.push({ type: "image", mimeType: "image/png", data: call.result });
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
