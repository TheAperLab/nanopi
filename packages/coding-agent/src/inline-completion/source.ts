/**
 * The transport every completion source shares: one POST, and the pieces that
 * describe it. Sources differ in where the request goes, which headers carry
 * the credential, the body shape and how to read the answer; `CompletionSource`
 * holds those four so the call itself is written once.
 *
 * GitHub Copilot's fill-in-the-middle engine and the DeepSeek adapter send the
 * same OpenAI-shaped body to an endpoint of their own, so they build their
 * source with `openAiFimSource` rather than each assembling the body and the
 * response handling again.
 */

import { parseOpenAiCompletion } from "./parse.ts";
import type { CompletionContext, CompletionSource } from "./types.ts";

const REQUEST_TIMEOUT_MS = 15_000;

/** Cancels the request on either the caller's abort or the fixed timeout. */
export function combineSignals(signal: AbortSignal | undefined, timeoutMs = REQUEST_TIMEOUT_MS): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * An OpenAI-shaped fill-in-the-middle source: `prompt` + `suffix` in, SSE
 * `choices[0].text` (or one JSON body) back.
 *
 * `model` is omitted when undefined: Copilot's engine takes the engine id from
 * the URL and its body never carried a `model` field.
 */
export function openAiFimSource(input: {
	source: string;
	url: string;
	headers: Record<string, string>;
	model?: string;
}): CompletionSource {
	return {
		source: input.source,
		url: input.url,
		headers: input.headers,
		buildBody: ({ prompt, limits }) => ({
			...(input.model === undefined ? {} : { model: input.model }),
			prompt: prompt.prefix,
			suffix: prompt.suffix,
			max_tokens: limits.maxTokens,
			temperature: limits.temperature,
			stream: true,
		}),
		parse: parseOpenAiCompletion,
	};
}

/**
 * Auth headers for a provider request. `null` in the header set is the adapter's
 * way of suppressing a default header (DeepSeek's account login does this for
 * Authorization), so it has to be honored here too or the placeholder key would
 * be sent alongside the real credential.
 */
export function authHeaders(auth: {
	apiKey?: string;
	headers?: Record<string, string | null>;
}): Record<string, string> {
	const headers: Record<string, string> = {};
	const suppressed = new Set<string>();
	for (const [name, value] of Object.entries(auth.headers ?? {})) {
		const lower = name.toLowerCase();
		if (value === null) suppressed.add(lower);
		else headers[name] = value;
	}
	const hasAuthorization = Object.keys(headers).some((name) => name.toLowerCase() === "authorization");
	if (auth.apiKey && !hasAuthorization && !suppressed.has("authorization")) {
		headers.Authorization = `Bearer ${auth.apiKey}`;
	}
	return headers;
}

/**
 * `completion.baseUrl` is documented as a base and may be written either way, so
 * a value that already ends in `/completions` is the endpoint itself and must not
 * get a second segment.
 */
export function completionsEndpoint(baseUrl: string): string {
	return baseUrl.endsWith("/completions") ? baseUrl : `${baseUrl}/completions`;
}

/**
 * One HTTP completion request: the source decides the URL, the auth headers, the
 * body shape and how to read the answer, so providers with their own completion
 * endpoint (Copilot's engine, DeepSeek FIM, Kiro/CodeWhisperer) share every part
 * around that.
 */
export async function completeViaSource(
	source: CompletionSource,
	context: CompletionContext,
	requestFetch: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<string> {
	const response = await requestFetch(source.url, {
		method: "POST",
		headers: { "content-type": "application/json", ...source.headers },
		body: JSON.stringify(source.buildBody(context)),
		signal,
	});
	if (!response.ok) {
		const text = await response.text().catch(() => "");
		throw new Error(`Completion request failed (${response.status}): ${text.slice(0, 300)}`);
	}
	return source.parse(await response.text(), response.headers.get("content-type") ?? "");
}
