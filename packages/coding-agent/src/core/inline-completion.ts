/**
 * Editor inline completion ("Copilot-style"): given the text before and after the
 * cursor, return the text that belongs between them.
 *
 * Sources, chosen by `completion.model`:
 *
 * - `auto` (the default): the first OAuth sign-in that can serve a suggestion.
 *   GitHub Copilot is tried first (GitHub user token → `api.github.com/copilot_internal/v2/token`
 *   → a fill-in-the-middle engine). Then every provider with a stored OAuth
 *   credential (Anthropic, DeepSeek account, Kimi Code, Kiro, xAI, Meta,
 *   Antigravity, Devin, ChatGPT, OpenRouter): those have no FIM endpoint, so the
 *   prefix and suffix go into one chat turn and the model's text is the middle.
 *   API-key providers are not part of `auto`.
 * - `github-copilot`: only the Copilot fill-in-the-middle engine.
 * - `<provider>/<modelId>`: a fill-in-the-middle model through the model runtime.
 *   The request is `POST {baseUrl}/completions` with `{ model, prompt, suffix,
 *   max_tokens }`; `completion.baseUrl` overrides the model's chat base URL when
 *   the FIM endpoint lives elsewhere (DeepSeek: `https://api.deepseek.com/beta`).
 *
 * The GitHub user token comes from the same credential order `nanopi cloud` uses
 * (`gh`, a stored Copilot OAuth credential, the environment, `.netrc`).
 */

import type { Api, Context, Model } from "@nanopi/pi-ai";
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

/**
 * Chat models have no fill-in-the-middle endpoint, so the two halves of the file
 * go into one user turn and the model is told to answer with the middle only.
 * The markers keep the boundary unambiguous: an instruction in prose would leave
 * the model guessing where the cursor is inside the text it was given.
 */
const CHAT_SYSTEM_PROMPT = [
	"You are a code completion engine.",
	"You receive the file text before the cursor (<prefix>) and after it (<suffix>).",
	"Reply with only the code that belongs at the cursor.",
	"No explanation, no markdown fence, no repetition of the surrounding code.",
	"If nothing fits, reply with an empty string.",
].join(" ");

/** How the completion source is chosen; `auto` and `github-copilot` are not chat providers. */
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
	modelRuntime: Pick<
		ModelRuntime,
		"getModel" | "getAuth" | "completeSimple" | "listCredentials" | "getAvailableSnapshot" | "getModels"
	>;
	/** `completion.model` and friends from settings.json. */
	settings: { model?: CompletionSourceSetting; baseUrl?: string; maxTokens?: number; temperature?: number };
	fetch?: typeof globalThis.fetch;
	/**
	 * Provider of the session's current model. When that provider is signed in
	 * with OAuth it is tried before the others, so the account the user picked
	 * for chat is the one completing code.
	 */
	preferredProvider?: string;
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

/** Drop a markdown fence a chat model wrapped its answer in. */
function stripFences(text: string): string {
	const match = /^\s*```[^\n]*\n([\s\S]*?)\n?```\s*$/u.exec(text);
	return match ? (match[1] ?? "") : text;
}

/**
 * Trim a suggestion to what an editor can insert at the cursor. Models often
 * repeat the line that follows the cursor, and accepting that would duplicate
 * it.
 */
export function trimSuggestion(text: string, suffix: string): string {
	let value = stripFences(text).replace(/\s+$/u, "");
	const line = (suffix.split(/\r?\n/u, 1)[0] ?? "").trimEnd();
	if (line.length > 0 && value.endsWith(line)) value = value.slice(0, value.length - line.length).replace(/\s+$/u, "");
	return value;
}

/** One chat turn asking for the text between the two halves of the file. */
export function buildChatPrompt(prefix: string, suffix: string): string {
	return `<prefix>\n${prefix}\n</prefix>\n<suffix>\n${suffix}\n</suffix>`;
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

async function copilotSource(
	requestFetch: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<CompletionSource | undefined> {
	const githubToken = await cachedGitHubToken(signal);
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

async function fimSource(
	modelRef: string,
	deps: CompletionDeps,
	signal: AbortSignal,
): Promise<CompletionSource | undefined> {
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

/** `completion.maxTokens` is the default, not a ceiling: an explicit request wins. */
function maxTokensFor(request: CompletionRequest, deps: CompletionDeps): number {
	return request.maxTokens ?? deps.settings.maxTokens ?? DEFAULT_MAX_TOKENS;
}

async function completeViaFim(
	source: CompletionSource,
	request: CompletionRequest,
	deps: CompletionDeps,
	requestFetch: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<string> {
	const prompt = trimPrompt(request.prefix, request.suffix);
	const response = await requestFetch(source.url, {
		method: "POST",
		headers: { "content-type": "application/json", ...source.headers },
		body: JSON.stringify({
			...source.body,
			prompt: prompt.prefix,
			suffix: prompt.suffix,
			max_tokens: maxTokensFor(request, deps),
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
	return contentType.includes("text/event-stream") || raw.startsWith("data:")
		? parseCompletionStream(raw)
		: parseCompletionBody(raw);
}

/**
 * One chat turn against a model the user signed in to with OAuth. Providers with
 * a fill-in-the-middle endpoint do not come through here; this is the fallback
 * that lets an account login answer a completion without one.
 */
async function completeViaChat(
	model: Model<Api>,
	request: CompletionRequest,
	deps: CompletionDeps,
	signal: AbortSignal,
): Promise<string> {
	const prompt = trimPrompt(request.prefix, request.suffix);
	const context: Context = {
		systemPrompt: CHAT_SYSTEM_PROMPT,
		messages: [{ role: "user", content: buildChatPrompt(prompt.prefix, prompt.suffix), timestamp: Date.now() }],
	};
	const message = await deps.modelRuntime.completeSimple(model, context, {
		signal,
		maxTokens: maxTokensFor(request, deps),
		temperature: deps.settings.temperature ?? 0,
	});
	if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "deferred") {
		throw new Error(message.errorMessage ?? `Completion request failed (${message.stopReason})`);
	}
	return message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("");
}

/**
 * One model to try for an OAuth provider: the cheapest chat model the provider
 * lists, so a keystroke does not bill the flagship model. Cost is the catalog's
 * output price; subscription providers report 0 and keep catalog order.
 */
function chatModelFor(providerId: string, deps: CompletionDeps): Model<Api> | undefined {
	// The availability snapshot already applied the provider's account filter (a
	// ChatGPT free plan does not reach the paid tiers); the plain catalog is the
	// fallback for a provider whose check has not run yet.
	const snapshot = deps.modelRuntime.getAvailableSnapshot().filter((model) => model.provider === providerId);
	const models = snapshot.length > 0 ? snapshot : deps.modelRuntime.getModels(providerId);
	return [...models].sort((a, b) => a.cost.output - b.cost.output || a.cost.input - b.cost.input)[0];
}

/**
 * Providers with a stored OAuth credential: the session's own provider first,
 * then the rest in id order so the pick does not depend on store order. A
 * credential of any other type is left out: `auto` is for OAuth sign-ins only.
 */
async function oauthProviders(deps: CompletionDeps, signal: AbortSignal): Promise<string[]> {
	const credentials = await deps.modelRuntime.listCredentials({ signal });
	const ids = credentials
		.filter((entry) => entry.type === "oauth")
		.map((entry) => entry.providerId)
		.sort();
	const preferred = deps.preferredProvider;
	if (preferred && ids.includes(preferred)) return [preferred, ...ids.filter((id) => id !== preferred)];
	return ids;
}

/**
 * Ask the configured source for the text between `prefix` and `suffix`.
 * Throws when no source is configured or the request fails; callers serving an
 * editor turn failures into an empty suggestion.
 */
export async function completeInline(request: CompletionRequest, deps: CompletionDeps): Promise<CompletionResult> {
	const setting = deps.settings.model;
	if (setting === "") throw new Error("Inline completion is disabled (completion.model is empty)");
	const requestFetch = deps.fetch ?? globalThis.fetch;
	const signal = combineSignals(request.signal ?? deps.signal);

	if (setting !== undefined && setting !== "auto" && setting !== "github-copilot") {
		// `<provider>/<modelId>`: an explicit fill-in-the-middle endpoint.
		const source = await fimSource(setting, deps, signal).catch((error) => {
			throw new Error(errorMessage(error));
		});
		if (!source) throw new Error(`Completion model "${setting}" is not available`);
		const text = await completeViaFim(source, request, deps, requestFetch, signal);
		return { text: trimSuggestion(text, request.suffix), source: source.source };
	}

	if (setting === "github-copilot") {
		const source = await copilotSource(requestFetch, signal).catch((error) => {
			throw new Error(errorMessage(error));
		});
		if (!source) throw new Error("No GitHub sign-in for GitHub Copilot completions.");
		const text = await completeViaFim(source, request, deps, requestFetch, signal);
		return { text: trimSuggestion(text, request.suffix), source: source.source };
	}

	// `auto`: Copilot's fill-in-the-middle engine first, then any OAuth sign-in.
	const errors: string[] = [];
	try {
		const source = await copilotSource(requestFetch, signal);
		if (source) {
			const text = await completeViaFim(source, request, deps, requestFetch, signal);
			return { text: trimSuggestion(text, request.suffix), source: source.source };
		}
	} catch (error) {
		errors.push(`github-copilot: ${errorMessage(error)}`);
	}

	for (const providerId of await oauthProviders(deps, signal)) {
		signal.throwIfAborted();
		const model = chatModelFor(providerId, deps);
		if (!model) continue;
		try {
			const text = await completeViaChat(model, request, deps, signal);
			return { text: trimSuggestion(text, request.suffix), source: `${model.provider}/${model.id}` };
		} catch (error) {
			errors.push(`${model.provider}/${model.id}: ${errorMessage(error)}`);
		}
	}
	throw new Error(
		errors.length > 0
			? `Inline completion failed: ${errors.join("; ")}`
			: "No OAuth sign-in for inline completion. Sign in with `/login <provider>` or set completion.model to a provider/model id.",
	);
}

function parseCompletionBody(raw: string): string {
	try {
		const data = JSON.parse(raw) as { choices?: Array<{ text?: unknown }> };
		return typeof data.choices?.[0]?.text === "string" ? data.choices[0].text : "";
	} catch {
		return "";
	}
}
