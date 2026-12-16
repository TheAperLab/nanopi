/**
 * Editor inline completion ("Copilot-style"): given the text before and after the
 * cursor, return the text that belongs between them.
 *
 * Sources, chosen by `completion.model`:
 *
 * - `auto` (the default): the first OAuth sign-in that can serve a suggestion.
 *   GitHub Copilot is tried first (GitHub user token → `api.github.com/copilot_internal/v2/token`
 *   → a fill-in-the-middle engine). Then every provider with a stored OAuth
 *   credential, the session's own provider first, each through its own
 *   completion adapter (see `PROVIDER_COMPLETIONS`): DeepSeek's account token
 *   answers its FIM endpoint (`POST https://api.deepseek.com/beta/completions`)
 *   and Kiro answers the CodeWhisperer completions route its OAuth scope already
 *   covers (`POST {origin}/generatecompletions`). A provider with no completion
 *   endpoint is skipped rather than asked through a chat turn: one chat turn per
 *   keystroke costs a second, and its answer needs prose and fence trimming to
 *   be insertable at all. API-key providers are not part of `auto` either.
 * - `github-copilot`: only the Copilot fill-in-the-middle engine.
 * - `<provider>/<modelId>`: a FIM model through the model runtime, or the
 *   provider's own completion adapter when it has one. The generic request is
 *   `POST {baseUrl}/completions` with `{ model, prompt, suffix, max_tokens }`;
 *   `completion.baseUrl` overrides the model's chat base URL when the FIM
 *   endpoint lives elsewhere (DeepSeek: `https://api.deepseek.com/beta`).
 *
 * The GitHub user token comes from the same credential order `nanopi cloud` uses
 * (`gh`, a stored Copilot OAuth credential, the environment, `.netrc`).
 */

import type { Api, Model, ModelAuth } from "@nanopi/pi-ai";
import { firstGitHubToken } from "../cloud/github-auth.ts";
import { stripTrailingRun } from "../utils/text.ts";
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
/** DeepSeek's fill-in-the-middle endpoint lives under `/beta`, not on the chat base URL. */
const DEEPSEEK_FIM_BASE_URL = "https://api.deepseek.com/beta";
/** The models the DeepSeek FIM docs list, cheapest first. */
const DEEPSEEK_FIM_MODELS = ["deepseek-flash", "deepseek-v4-pro"];
/** CodeWhisperer accepts a fixed set of language names; VS Code's ids differ for a few. */
const CODEWHISPERER_LANGUAGE_ALIASES: Record<string, string> = {
	javascriptreact: "javascript",
	typescriptreact: "typescript",
	shellscript: "shell",
	terraform: "tf",
	hcl: "tf",
};

/** How the completion source is chosen; `auto` and `github-copilot` are not provider ids. */
export type CompletionSourceSetting = string | undefined;

export interface CompletionRequest {
	/** Text before the cursor. */
	prefix: string;
	/** Text after the cursor. */
	suffix: string;
	/** Path the editor knows the file by; relative, so no absolute path leaves the machine. */
	filename?: string;
	/** Language id of the file (VS Code's `languageId`); providers that want one map it themselves. */
	language?: string;
	maxTokens?: number;
	signal?: AbortSignal;
}

export interface CompletionResult {
	text: string;
	/** The source that answered: `github-copilot`, `kiro`, `deepseek/<model>` or `<provider>/<modelId>`. */
	source: string;
}

export interface CompletionDeps {
	modelRuntime: Pick<ModelRuntime, "getModel" | "getAuth" | "listCredentials" | "getAvailableSnapshot" | "getModels">;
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

/**
 * Trim a suggestion to what an editor can insert at the cursor. Models often
 * repeat the line that follows the cursor, and accepting that would duplicate
 * it.
 */
export function trimSuggestion(text: string, suffix: string): string {
	let value = text.trimEnd();
	const line = (suffix.split(/\r?\n/u, 1)[0] ?? "").trimEnd();
	if (line.length > 0 && value.endsWith(line)) value = value.slice(0, value.length - line.length).trimEnd();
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

/**
 * One HTTP completion request: where to send it, with which auth headers, the
 * body to send, and how to read the suggestion out of the answer. Providers
 * disagree on all four, so a source owns them instead of the caller.
 */
interface CompletionSource {
	source: string;
	url: string;
	headers: Record<string, string>;
	buildBody: (context: CompletionContext) => Record<string, unknown>;
	parse: (raw: string, contentType: string) => string;
}

/** The two halves of the file around the cursor, already trimmed to the caps. */
interface PromptHalves {
	prefix: string;
	suffix: string;
}

/** What an adapter needs to shape its request: the halves, the request's metadata, and the limits. */
interface CompletionContext {
	prompt: PromptHalves;
	request: CompletionRequest;
	limits: { maxTokens: number; temperature: number };
}

/**
 * The OpenAI-style completions body: `prompt` + `suffix`, SSE `choices[0].text` back.
 * `model` is omitted when undefined: Copilot's engine takes the engine id from the
 * URL and its body never carried a `model` field.
 */
function openAiCompletionBody(model?: string): CompletionSource["buildBody"] {
	return ({ prompt, limits }) => ({
		...(model === undefined ? {} : { model }),
		prompt: prompt.prefix,
		suffix: prompt.suffix,
		max_tokens: limits.maxTokens,
		temperature: limits.temperature,
		stream: true,
	});
}

/** A completions answer is either an SSE stream of `choices[0].text` deltas or one JSON body. */
function parseOpenAiCompletion(raw: string, contentType: string): string {
	return contentType.includes("text/event-stream") || raw.startsWith("data:")
		? parseCompletionStream(raw)
		: parseCompletionBody(raw);
}

/**
 * Auth headers for a provider request. `null` in the header set is the adapter's
 * way of suppressing a default header (DeepSeek's account login does this for
 * Authorization), so it has to be honored here too or the placeholder key would
 * be sent alongside the real credential.
 */
function authHeaders(auth: { apiKey?: string; headers?: Record<string, string | null> }): Record<string, string> {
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

async function copilotSource(
	requestFetch: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<CompletionSource | undefined> {
	const githubToken = await cachedGitHubToken(signal);
	if (!githubToken) return undefined;
	const session = await copilotToken(githubToken, requestFetch, signal);
	return {
		source: "github-copilot",
		url: `${stripTrailingRun(session.proxyUrl, "/")}${COPILOT_ENGINE_PATH}`,
		headers: {
			Authorization: `Bearer ${session.token}`,
			...COPILOT_HEADERS,
			"Openai-Organization": "github-copilot",
			"OpenAI-Intent": "copilot-ghost",
		},
		// No `model`: the engine id is in the URL and Copilot's body never had one.
		buildBody: openAiCompletionBody(),
		parse: parseOpenAiCompletion,
	};
}

/**
 * A provider's own completion endpoint, built from the auth resolution the caller
 * already has. The caller checked the sign-in before calling.
 */
type ProviderCompletion = (input: {
	model: Model<Api>;
	auth: ModelAuth;
	context: CompletionContext;
	/** `completion.baseUrl`, when the user set one; the adapter's own default otherwise. */
	baseUrlOverride: string | undefined;
}) => CompletionSource;

/**
 * Completion adapters keyed by provider id. These are the only providers that
 * serve a completion endpoint of their own, so they are the only ones `auto`
 * asks: a chat turn per keystroke costs a second and its answer needs prose and
 * markdown-fence trimming before it can be inserted, which is why the chat
 * fallback is gone.
 *
 * - `deepseek`: DeepSeek's FIM Completion API (Beta), `POST /beta/completions`
 *   with `{ model, prompt, suffix, max_tokens, temperature, stream }`. The
 *   account login's `x-dsh-auth-token` authenticates this route (it is the same
 *   account grant as the chat endpoint), so the adapter must not swap it for a
 *   bearer key: a fake token there answers 401 `invalid dsh token`, not 404.
 * - `kiro`: the CodeWhisperer completions route the sign-in's own
 *   `codewhisperer:completions` scope is issued for,
 *   `POST {model-host}/generatecompletions` with `{ fileContext: {
 *   leftFileContent, rightFileContent, filename, programmingLanguage: {
 *   languageName } }, maxResults: 1, predictionTypes: ["COMPLETIONS"] }`. The
 *   response is `{ completions: [{ content }] }` or `{ predictions: [{
 *   completion: { content } }] }`. CodeWhisperer wants a file name and one of
 *   its own language names, which is why `CompletionRequest` carries `filename`
 *   and `language`.
 */
const PROVIDER_COMPLETIONS: Record<string, ProviderCompletion> = {
	deepseek: ({ model, auth, baseUrlOverride }) => {
		// `completion.baseUrl` overrides the FIM base; the model's chat base URL
		// (`https://api.deepseek.com`) is not the FIM endpoint, so it is not a
		// fallback here. Either the base (`…/beta`) or the endpoint itself
		// (`…/beta/completions`) is accepted, as in the generic branch.
		const baseUrl = stripTrailingRun(baseUrlOverride ?? DEEPSEEK_FIM_BASE_URL, "/");
		// The FIM endpoint takes only the two models its docs list; anything else
		// configured for chat falls to the cheapest one instead of a 400.
		const modelId = DEEPSEEK_FIM_MODELS.includes(model.id) ? model.id : DEEPSEEK_FIM_MODELS[0];
		return {
			source: `deepseek/${modelId}`,
			url: completionsEndpoint(baseUrl),
			headers: authHeaders(auth),
			buildBody: openAiCompletionBody(modelId),
			parse: parseOpenAiCompletion,
		};
	},
	kiro: ({ model, auth }) => {
		return {
			source: "kiro",
			url: `${codewhispererOrigin(model, auth)}/generatecompletions`,
			headers: { ...authHeaders(auth), accept: "application/json" },
			buildBody: (sent) => ({
				fileContext: codeWhispererFileContext(sent),
				maxResults: 1,
				predictionTypes: ["COMPLETIONS"],
			}),
			parse: parseCodeWhispererCompletion,
		};
	},
};

/**
 * The host the CodeWhisperer completions route lives on. The region is the one
 * the sign-in was issued in, not the catalog's: the catalog lists only
 * `q.us-east-1.amazonaws.com`, while Kiro's OAuth `toAuth` puts the
 * credential's own `apiEndpoint` into the auth's base URL, so an enterprise
 * install in eu-central-1 reaches `q.eu-central-1.amazonaws.com`. An api-key
 * sign-in has no region and falls back to the model's base URL.
 */
function codewhispererOrigin(model: Model<Api>, auth: ModelAuth): string {
	try {
		return new URL(auth.baseUrl ?? model.baseUrl).origin;
	} catch {
		return "https://q.us-east-1.amazonaws.com";
	}
}

function codeWhispererLanguage(language: string | undefined): string {
	if (!language) return "plaintext";
	return CODEWHISPERER_LANGUAGE_ALIASES[language] ?? language;
}

function codeWhispererFileContext({ prompt, request }: CompletionContext): Record<string, unknown> {
	return {
		leftFileContent: prompt.prefix,
		rightFileContent: prompt.suffix,
		filename: request.filename ?? "",
		programmingLanguage: { languageName: codeWhispererLanguage(request.language) },
	};
}

/** `{ completions: [{ content }] }` or `{ predictions: [{ completion: { content } }] }`. */
export function parseCodeWhispererCompletion(raw: string): string {
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return "";
	}
	if (typeof data !== "object" || data === null) return "";
	const body = data as {
		completions?: Array<{ content?: unknown }>;
		predictions?: Array<{ completion?: { content?: unknown } }>;
	};
	for (const prediction of body.predictions ?? []) {
		const content = prediction?.completion?.content;
		if (typeof content === "string") return content;
	}
	for (const completion of body.completions ?? []) {
		if (typeof completion?.content === "string") return completion.content;
	}
	return "";
}

/**
 * `completion.baseUrl` is documented as a base and may be written either way, so
 * a value that already ends in `/completions` is the endpoint itself and must not
 * get a second segment.
 */
function completionsEndpoint(baseUrl: string): string {
	return baseUrl.endsWith("/completions") ? baseUrl : `${baseUrl}/completions`;
}

/**
 * `<provider>/<modelId>`: a model the runtime knows. The provider's own
 * completion adapter wins when it has one (DeepSeek's model goes to the FIM
 * endpoint, not to the chat base URL); otherwise the generic FIM request is
 * `POST {baseUrl}/completions`, with `completion.baseUrl` overriding the model's
 * chat base URL.
 */
async function modelSource(
	modelRef: string,
	deps: CompletionDeps,
	request: CompletionRequest,
	signal: AbortSignal,
): Promise<CompletionSource | undefined> {
	const slash = modelRef.indexOf("/");
	if (slash <= 0) return undefined;
	const providerId = modelRef.slice(0, slash);
	const model = deps.modelRuntime.getModel(providerId, modelRef.slice(slash + 1));
	if (!model) return undefined;
	const auth = await deps.modelRuntime.getAuth(model, { signal });
	if (!auth) return undefined;
	const override = deps.settings.baseUrl;
	const adapter = PROVIDER_COMPLETIONS[providerId];
	if (adapter) {
		return adapter({ model, auth: auth.auth, context: completionContext(request, deps), baseUrlOverride: override });
	}
	const baseUrl = stripTrailingRun(override ?? auth.auth.baseUrl ?? model.baseUrl, "/");
	return {
		source: modelRef,
		url: completionsEndpoint(baseUrl),
		headers: authHeaders(auth.auth),
		buildBody: openAiCompletionBody(model.id),
		parse: parseOpenAiCompletion,
	};
}

/** `completion.maxTokens` is the default, not a ceiling: an explicit request wins. */
function maxTokensFor(request: CompletionRequest, deps: CompletionDeps): number {
	return request.maxTokens ?? deps.settings.maxTokens ?? DEFAULT_MAX_TOKENS;
}

/** The trimmed prompt and the limits one request carries, shared by every source kind. */
function completionContext(request: CompletionRequest, deps: CompletionDeps): CompletionContext {
	return {
		prompt: trimPrompt(request.prefix, request.suffix),
		request,
		limits: { maxTokens: maxTokensFor(request, deps), temperature: deps.settings.temperature ?? 0 },
	};
}

/**
 * One HTTP completion request: the source decides the URL, the auth headers, the
 * body shape and how to read the answer, so providers with their own completion
 * endpoint (DeepSeek FIM, Kiro/CodeWhisperer) share every part around that.
 */
async function completeViaSource(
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

/**
 * A catalog model of the provider, used to ask the runtime for the sign-in's
 * auth. `auto` has no chat model choice of its own any more, so the first model
 * the provider lists is enough; the availability snapshot comes first because
 * it already applied the provider's account filter.
 */
function providerModel(providerId: string, deps: CompletionDeps): Model<Api> | undefined {
	const snapshot = deps.modelRuntime.getAvailableSnapshot().filter((model) => model.provider === providerId);
	if (snapshot.length > 0) return snapshot[0];
	return deps.modelRuntime.getModels(providerId)[0];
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
 * One OAuth provider through its own completion adapter (DeepSeek FIM,
 * Kiro/CodeWhisperer). Throws when the provider has no model in the catalog to
 * resolve its sign-in against or the resolution returns nothing, so the caller
 * reports that provider's reason instead of skipping it silently.
 */
async function completeFromProvider(
	providerId: string,
	adapter: ProviderCompletion,
	request: CompletionRequest,
	deps: CompletionDeps,
	requestFetch: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<CompletionResult> {
	const model = providerModel(providerId, deps);
	if (!model) throw new Error("no model in the catalog to resolve the sign-in against");
	const auth = await deps.modelRuntime.getAuth(model, { signal });
	if (!auth) throw new Error("the stored sign-in did not resolve to a credential");
	const context = completionContext(request, deps);
	const source = adapter({
		model,
		auth: auth.auth,
		context,
		baseUrlOverride: deps.settings.baseUrl,
	});
	const text = await completeViaSource(source, context, requestFetch, signal);
	return { text: trimSuggestion(text, request.suffix), source: source.source };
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
	const context = completionContext(request, deps);

	if (setting !== undefined && setting !== "auto" && setting !== "github-copilot") {
		// `<provider>/<modelId>`: one named model, through its adapter or the
		// generic FIM endpoint.
		const source = await modelSource(setting, deps, request, signal).catch((error) => {
			throw new Error(errorMessage(error));
		});
		if (!source) throw new Error(`Completion model "${setting}" is not available`);
		const text = await completeViaSource(source, context, requestFetch, signal);
		return { text: trimSuggestion(text, request.suffix), source: source.source };
	}

	if (setting === "github-copilot") {
		const source = await copilotSource(requestFetch, signal).catch((error) => {
			throw new Error(errorMessage(error));
		});
		if (!source) throw new Error("No GitHub sign-in for GitHub Copilot completions.");
		const text = await completeViaSource(source, context, requestFetch, signal);
		return { text: trimSuggestion(text, request.suffix), source: source.source };
	}

	// `auto`: Copilot's fill-in-the-middle engine first, then every OAuth sign-in
	// that has a completion adapter of its own.
	const errors: string[] = [];
	try {
		const source = await copilotSource(requestFetch, signal);
		if (source) {
			const text = await completeViaSource(source, context, requestFetch, signal);
			return { text: trimSuggestion(text, request.suffix), source: source.source };
		}
	} catch (error) {
		errors.push(`github-copilot: ${errorMessage(error)}`);
	}

	const signedIn = await oauthProviders(deps, signal);
	for (const providerId of signedIn) {
		const adapter = PROVIDER_COMPLETIONS[providerId];
		// A provider without a completion endpoint is not asked at all: a chat
		// turn per keystroke is too slow to be a suggestion.
		if (!adapter) continue;
		signal.throwIfAborted();
		try {
			return await completeFromProvider(providerId, adapter, request, deps, requestFetch, signal);
		} catch (error) {
			errors.push(`${providerId}: ${errorMessage(error)}`);
		}
	}
	if (errors.length > 0) throw new Error(`Inline completion failed: ${errors.join("; ")}`);
	if (signedIn.length > 0) {
		throw new Error(
			`No OAuth sign-in with a completion endpoint for inline completion (signed in: ${signedIn.join(", ")}). Set completion.model to "<provider>/<modelId>" for a FIM endpoint.`,
		);
	}
	throw new Error(
		"No OAuth sign-in for inline completion. Sign in with `/login <provider>` or set completion.model to a provider/model id.",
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
