/**
 * Editor inline completion ("Copilot-style"): given the text before and after the
 * cursor, return the text that belongs between them.
 *
 * Two sources:
 *
 * - `github-copilot`: GitHub's fill-in-the-middle completion endpoint. The GitHub
 *   user token comes from the same credential order `nanopi cloud` uses (`gh`, a
 *   stored Copilot OAuth credential, the environment, `.netrc`) and is exchanged
 *   for a short-lived Copilot token on `api.github.com/copilot_internal/v2/token`.
 *   The endpoint is `POST {proxy}/v1/engines/gpt-4o-copilot/completions` with
 *   `prompt`/`suffix` and streaming `choices[].text` chunks.
 * - `<provider>/<modelId>`: a fill-in-the-middle model through the model runtime,
 *   so any configured provider and any OAuth login works. The request is
 *   `POST {baseUrl}/completions` with `{ model, prompt, suffix, max_tokens }`;
 *   `completion.baseUrl` overrides the model's chat base URL when the FIM
 *   endpoint lives elsewhere (DeepSeek: `https://api.deepseek.com/beta`).
 */

import type { Api, Model } from "@nanopi/pi-ai";
import { firstGitHubToken } from "../cloud/github-auth.ts";
import type { ModelRuntime } from "./model-runtime.ts";

const COPILOT_TOKEN_URL = "https://api.github.com/copilot_internal/v2/token";
const COPILOT_PROXY_URL = "https://copilot-proxy.githubusercontent.com";
const COPILOT_ENGINE_PATH = "/v1/engines/gpt-4o-copilot/completions";
const COPILOT_HEADERS = {
	"User-Agent": "GitHubCopilotChat/0.35.0",
	"Editor-Version": "vscode/1.107.0",
	"Editor-Plugin-Version": "copilot-chat/0.35.0",
	"Copilot-Integration-Id": "vscode-chat",
	"Copilot-Language-Server-Version": "1.27.0",
	"X-GitHub-Api-Version": "2024-12-15",
} as const;
/** Reuse a Copilot token until a minute before it expires. */
const COPILOT_TOKEN_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
/** One keystroke should not upload a whole file: keep the tail of the prefix and the head of the suffix. */
export const MAX_PREFIX_CHARS = 6_000;
export const MAX_SUFFIX_CHARS = 1_500;
/** Fallback for `completion.maxTokens`; a default, not a ceiling: the setting wins. */
const DEFAULT_MAX_TOKENS = 256;

/** How the completion source is chosen; `"github-copilot"` is not a chat provider. */
export type CompletionSourceSetting = string | undefined;

export interface CompletionRequest {
	/** Text before the cursor. */
	prefix: string;
	/** Text after the cursor. */
	suffix: string;
	maxTokens?: number;
	signal?: AbortSignal;
}

export interface CompletionResult {
	text: string;
	/** `github-copilot` or `<provider>/<modelId>`. */
	source: string;
}

export interface CompletionDeps {
	modelRuntime: Pick<ModelRuntime, "getModel" | "getAuth">;
	/** `completion.model` and friends from settings.json. */
	settings: { model?: CompletionSourceSetting; baseUrl?: string; maxTokens?: number; temperature?: number };
	fetch?: typeof globalThis.fetch;
	/** Cancels the request. */
	signal?: AbortSignal;
}

interface CopilotTokenResponse {
	token?: unknown;
	expires_at?: unknown;
	endpoints?: { proxy?: unknown };
}

/** Trim the prompt to the caps above. */
export function trimPrompt(prefix: string, suffix: string): { prefix: string; suffix: string } {
	return {
		prefix: prefix.length > MAX_PREFIX_CHARS ? prefix.slice(-MAX_PREFIX_CHARS) : prefix,
		suffix: suffix.length > MAX_SUFFIX_CHARS ? suffix.slice(0, MAX_SUFFIX_CHARS) : suffix,
	};
}

/**
 * Trim a suggestion to what an editor can insert at the cursor. Models often
 * repeat the line that follows the cursor, and accepting that would duplicate
 * it.
 */
export function trimSuggestion(text: string, suffix: string): string {
	let value = text.replace(/\s+$/u, "");
	const line = (suffix.split(/\r?\n/u, 1)[0] ?? "").trimEnd();
	if (line.length > 0 && value.endsWith(line)) value = value.slice(0, value.length - line.length).replace(/\s+$/u, "");
	return value;
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs = REQUEST_TIMEOUT_MS): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Copilot token cache, keyed by the GitHub user token it was exchanged for. */
const copilotTokens = new Map<string, { token: string; expiresAt: number; proxyUrl: string }>();

/**
 * The GitHub user token lookup runs `gh auth token` (a subprocess) and reads
 * `.netrc`, so it is cached too: an editor asks on every pause in typing, and a
 * spawn per keystroke would dominate the latency. Misses are cached briefly as
 * well so a machine without a GitHub login does not re-spawn `gh` for each one.
 */
const githubTokenCache: { token: string | undefined; expiresAt: number } = { token: undefined, expiresAt: 0 };
const GITHUB_TOKEN_TTL_MS = 60_000;

/** Test hook: forget the cached GitHub token and Copilot sessions. */
export function resetCompletionCaches(): void {
	githubTokenCache.token = undefined;
	githubTokenCache.expiresAt = 0;
	copilotTokens.clear();
}

async function cachedGitHubToken(signal: AbortSignal, missTtlMs = 10_000): Promise<string | undefined> {
	if (githubTokenCache.expiresAt > Date.now()) return githubTokenCache.token;
	const token = await firstGitHubToken(signal);
	githubTokenCache.token = token;
	githubTokenCache.expiresAt = Date.now() + (token === undefined ? missTtlMs : GITHUB_TOKEN_TTL_MS);
	return token;
}

async function copilotToken(
	githubToken: string,
	requestFetch: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<{ token: string; proxyUrl: string }> {
	const cached = copilotTokens.get(githubToken);
	if (cached && cached.expiresAt - COPILOT_TOKEN_SKEW_MS > Date.now()) return cached;
	const response = await requestFetch(COPILOT_TOKEN_URL, {
		headers: { Accept: "application/json", Authorization: `Bearer ${githubToken}`, ...COPILOT_HEADERS },
		signal,
	});
	if (!response.ok) throw new Error(`GitHub Copilot token exchange failed (${response.status})`);
	const data = (await response.json()) as CopilotTokenResponse;
	if (typeof data.token !== "string" || data.token.length === 0) {
		throw new Error("GitHub Copilot token exchange returned no token");
	}
	const entry = {
		token: data.token,
		expiresAt: typeof data.expires_at === "number" ? data.expires_at * 1000 : 0,
		proxyUrl: typeof data.endpoints?.proxy === "string" ? data.endpoints.proxy : COPILOT_PROXY_URL,
	};
	copilotTokens.set(githubToken, entry);
	return entry;
}

/** Append every `choices[0].text` delta of an OpenAI-style completions stream. */
export function parseCompletionStream(body: string): string {
	let text = "";
	for (const line of body.split(/\r?\n/u)) {
		const payload = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
		if (!payload || payload === "[DONE]" || !payload.startsWith("{")) continue;
		try {
			const chunk = JSON.parse(payload) as { choices?: Array<{ text?: unknown }> };
			const delta = chunk.choices?.[0]?.text;
			if (typeof delta === "string") text += delta;
		} catch {
			// A non-JSON keepalive line; skip it.
		}
	}
	return text;
}

interface CompletionSource {
	source: string;
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

async function resolveSource(
	modelRef: CompletionSourceSetting,
	deps: CompletionDeps,
	githubToken: string | undefined,
	requestFetch: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<CompletionSource | undefined> {
	if (modelRef === undefined || modelRef === "github-copilot") {
		if (!githubToken) return undefined;
		const session = await copilotToken(githubToken, requestFetch, signal);
		return {
			source: "github-copilot",
			url: `${session.proxyUrl.replace(/\/+$/u, "")}${COPILOT_ENGINE_PATH}`,
			headers: {
				Authorization: `Bearer ${session.token}`,
				...COPILOT_HEADERS,
				"Openai-Organization": "github-copilot",
				"OpenAI-Intent": "copilot-ghost",
			},
			body: {},
		};
	}
	const slash = modelRef.indexOf("/");
	const model: Model<Api> | undefined =
		slash > 0 ? deps.modelRuntime.getModel(modelRef.slice(0, slash), modelRef.slice(slash + 1)) : undefined;
	if (!model) return undefined;
	const auth = await deps.modelRuntime.getAuth(model, { signal });
	if (!auth) return undefined;
	// `null` in the header set is the adapter's way of suppressing a default
	// header (DeepSeek's account login does this for Authorization), so it has to
	// be honored here too or the placeholder key would be sent alongside the real
	// credential.
	const headers: Record<string, string> = {};
	const suppressed = new Set<string>();
	for (const [name, value] of Object.entries(auth.auth.headers ?? {})) {
		const lower = name.toLowerCase();
		if (value === null) suppressed.add(lower);
		else headers[name] = value;
	}
	const hasAuthorization = Object.keys(headers).some((name) => name.toLowerCase() === "authorization");
	if (auth.auth.apiKey && !hasAuthorization && !suppressed.has("authorization")) {
		headers.Authorization = `Bearer ${auth.auth.apiKey}`;
	}
	const baseUrl = (deps.settings.baseUrl ?? auth.auth.baseUrl ?? model.baseUrl).replace(/\/+$/u, "");
	return {
		source: modelRef,
		url: baseUrl.endsWith("/completions") ? baseUrl : `${baseUrl}/completions`,
		headers,
		body: { model: model.id },
	};
}

/**
 * Ask the configured source for the text between `prefix` and `suffix`.
 * Throws when no source is configured or the request fails; callers serving an
 * editor turn failures into an empty suggestion.
 */
export async function completeInline(request: CompletionRequest, deps: CompletionDeps): Promise<CompletionResult> {
	if (deps.settings.model === "") throw new Error("Inline completion is disabled (completion.model is empty)");
	const requestFetch = deps.fetch ?? globalThis.fetch;
	const signal = combineSignals(request.signal ?? deps.signal);
	// `getCompletionSettings()` already fills the default in, so the Copilot
	// source is the one to report when the GitHub sign-in is what is missing;
	// only a `provider/modelId` the runtime cannot resolve is "not available".
	const usesCopilot = deps.settings.model === undefined || deps.settings.model === "github-copilot";
	const githubToken = usesCopilot ? await cachedGitHubToken(signal) : undefined;
	const source = await resolveSource(deps.settings.model, deps, githubToken, requestFetch, signal).catch((error) => {
		throw new Error(errorMessage(error));
	});
	if (!source) {
		throw new Error(
			usesCopilot
				? "No GitHub sign-in for GitHub Copilot completions. Set completion.model to a provider/model id."
				: `Completion model "${deps.settings.model}" is not available`,
		);
	}
	const prompt = trimPrompt(request.prefix, request.suffix);
	const response = await requestFetch(source.url, {
		method: "POST",
		headers: { "content-type": "application/json", ...source.headers },
		body: JSON.stringify({
			...source.body,
			prompt: prompt.prefix,
			suffix: prompt.suffix,
			max_tokens: request.maxTokens ?? deps.settings.maxTokens ?? DEFAULT_MAX_TOKENS,
			temperature: deps.settings.temperature ?? 0,
			stream: true,
		}),
		signal,
	});
	if (!response.ok) {
		const text = await response.text().catch(() => "");
		throw new Error(`Completion request failed (${response.status}): ${text.slice(0, 300)}`);
	}
	const contentType = response.headers.get("content-type") ?? "";
	const raw = await response.text();
	const text =
		contentType.includes("text/event-stream") || raw.startsWith("data:")
			? parseCompletionStream(raw)
			: parseCompletionBody(raw);
	return { text: trimSuggestion(text, request.suffix), source: source.source };
}

function parseCompletionBody(raw: string): string {
	try {
		const data = JSON.parse(raw) as { choices?: Array<{ text?: unknown }> };
		return typeof data.choices?.[0]?.text === "string" ? data.choices[0].text : "";
	} catch {
		return "";
	}
}
