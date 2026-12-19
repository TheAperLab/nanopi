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
 * - `openai` or `devin`, optionally with `/modelId`: ask the signed-in chat
 *   model for insertion text through its normal provider API.
 * - `<provider>/<modelId>`: a FIM model through the model runtime, or the
 *   provider's own completion adapter when it has one. The generic request is
 *   `POST {baseUrl}/completions` with `{ model, prompt, suffix, max_tokens }`;
 *   `completion.baseUrl` overrides the model's chat base URL when the FIM
 *   endpoint lives elsewhere (DeepSeek: `https://api.deepseek.com/beta`).
 *
 * The pieces live beside this file: `types.ts` (the shapes), `prompt.ts` (the
 * trimming), `source.ts` (the shared FIM POST), `copilot.ts`,
 * `providers.ts` (the per-provider adapters) and `parse.ts` (reading answers).
 * See `README.md` for the request and response contract.
 */

import type { Api, Model } from "@nanopi/pi-ai";
import { stripTrailingRun } from "../utils/text.ts";
import { copilotSource } from "./copilot.ts";
import fileLanguageIds from "./languages.json" with { type: "json" };
import { trimPrompt, trimSuggestion } from "./prompt.ts";
import { completeViaChat, PROVIDER_COMPLETIONS, type ProviderCompletion } from "./providers.ts";
import { authHeaders, completeViaSource, completionsEndpoint, errorMessage, openAiFimSource } from "./source.ts";
import type {
	CompletionContext,
	CompletionDeps,
	CompletionRequest,
	CompletionResult,
	CompletionSource,
} from "./types.ts";

export { resetCompletionCaches } from "./copilot.ts";
export { parseCodeWhispererCompletion, parseCompletionStream } from "./parse.ts";
export { MAX_PREFIX_CHARS, MAX_SUFFIX_CHARS, trimPrompt, trimSuggestion } from "./prompt.ts";
export type { CompletionDeps, CompletionRequest, CompletionResult, CompletionSourceSetting } from "./types.ts";

/** Fallback for `completion.maxTokens`; a default, not a ceiling: the setting wins. */
const DEFAULT_MAX_TOKENS = 256;

const FILE_LANGUAGE_IDS: Record<string, string> = fileLanguageIds;

/** Best-effort VS Code language id for a workspace-relative path. */
function languageIdForFile(filename: string | undefined): string | undefined {
	if (!filename) return undefined;
	const slash = Math.max(filename.lastIndexOf("/"), filename.lastIndexOf("\\"));
	const dot = filename.lastIndexOf(".");
	if (dot <= slash + 1) return undefined;
	const extension = filename.slice(dot).toLowerCase();
	return FILE_LANGUAGE_IDS[extension] ?? extension.slice(1);
}

/** One completion request may take this long: an endpoint that never answers must not hold a keystroke. */
const REQUEST_TIMEOUT_MS = 15_000;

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
		return adapter({ model, auth: auth.auth, baseUrlOverride: override });
	}
	const baseUrl = stripTrailingRun(override ?? auth.auth.baseUrl ?? model.baseUrl, "/");
	return openAiFimSource({
		source: modelRef,
		url: completionsEndpoint(baseUrl),
		headers: authHeaders(auth.auth),
		model: model.id,
	});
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
 * One source asked and its answer turned into a result: the suggestion trimmed
 * to what an editor can insert, tagged with the source that answered.
 */
async function askSource(
	source: CompletionSource,
	context: CompletionContext,
	request: CompletionRequest,
	requestFetch: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<CompletionResult> {
	const text = await completeViaSource(source, context, requestFetch, signal);
	return { text: trimSuggestion(text, request.suffix), source: source.source };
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
	const source = adapter({
		model,
		auth: auth.auth,
		baseUrlOverride: deps.settings.baseUrl,
	});
	return askSource(source, completionContext(request, deps), request, requestFetch, signal);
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
	// The request's own abort (an editor that moved on) and a hard timeout, so a
	// hung endpoint cannot hold a keystroke open.
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
	// VS Code sends document.languageId; editors without one send only the path.
	const resolved =
		request.language === undefined && request.filename !== undefined
			? { ...request, language: languageIdForFile(request.filename) }
			: request;
	const context = completionContext(resolved, deps);

	if (setting !== undefined && setting !== "auto" && setting !== "github-copilot") {
		const chat = await completeViaChat(setting, context, deps, signal);
		if (chat) return chat;
		// `<provider>/<modelId>`: one named model, through its adapter or the
		// generic FIM endpoint.
		const source = await modelSource(setting, deps, signal).catch((error) => {
			throw new Error(errorMessage(error));
		});
		if (!source) throw new Error(`Completion model "${setting}" is not available`);
		return askSource(source, context, resolved, requestFetch, signal);
	}

	if (setting === "github-copilot") {
		const source = await copilotSource(requestFetch, signal).catch((error) => {
			throw new Error(errorMessage(error));
		});
		if (!source) throw new Error("No GitHub sign-in for GitHub Copilot completions.");
		return askSource(source, context, resolved, requestFetch, signal);
	}

	// `auto`: Copilot's fill-in-the-middle engine first, then every OAuth sign-in
	// that has a completion adapter of its own.
	const errors: string[] = [];
	try {
		const source = await copilotSource(requestFetch, signal);
		if (source) return await askSource(source, context, resolved, requestFetch, signal);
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
			return await completeFromProvider(providerId, adapter, resolved, deps, requestFetch, signal);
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
