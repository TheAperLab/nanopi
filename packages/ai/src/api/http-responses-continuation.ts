/**
 * HTTP Responses `previous_response_id` state.
 *
 * Continuation is scoped to the exact request identity that produced the stored
 * response: api, base URL, credential, model and window id. A mismatch either
 * 404s or, worse, continues another account's context. The window id changes on
 * compaction and model switch, which seals those boundaries.
 *
 * State is process-local by design. Reconnect, idle timeout and restart fall
 * back to a full replay; durable checkpoints are a separate, rejected decision
 * (see .agents/notes/rejected/feature/2026-10-20-checkpointed-responses-continuation.md).
 */

import type OpenAI from "openai";
import { registerSessionResourceCleanup } from "../session-resources.ts";
import type { Model } from "../types.ts";
import { shortHash } from "../utils/hash.ts";
import { type ConvertResponsesToolsOptions, convertResponsesMessages } from "./openai-responses-shared.ts";

interface HttpResponsesContinuationScope {
	sessionId: string;
	window: ContinuationWindow;
	route: string;
}

interface ContinuationEntry {
	responseId: string;
	route: string;
	/** Full request body sent with the stored response, without `previous_response_id`. */
	body: Record<string, unknown>;
	/** The stored response's output, converted to Responses input items. */
	responseItems: unknown[];
}

interface ContinuationWindow {
	id: string;
	checkpoint?: ContinuationEntry;
	backoff?: { route: string; until: number };
}

const continuations = new Map<string, ContinuationWindow>();
const REQUEST_IDENTITY_METADATA_KEY = "nanopi.requestIdentity";
const CONTINUATION_BACKOFF_MS = 5 * 60_000;
const CONTINUATION_AUTH_HEADERS = [
	"api-key",
	"authorization",
	"cf-aig-authorization",
	"chatgpt-account-id",
	"openai-organization",
	"openai-project",
	"x-api-key",
];

registerSessionResourceCleanup((sessionId) => {
	if (sessionId === undefined) {
		continuations.clear();
		return;
	}
	continuations.delete(sessionId);
});

export function stableStringify(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

/** Window id carried by agent requests; empty outside the agent loop. */
export function getHttpResponsesWindowId(metadata: Record<string, unknown> | undefined): string {
	const identity = metadata?.[REQUEST_IDENTITY_METADATA_KEY];
	if (!identity || typeof identity !== "object") return "";
	const windowId = (identity as { windowId?: unknown }).windowId;
	return typeof windowId === "string" ? windowId : "";
}

interface ContinuationRequest {
	api: string;
	model: string;
	sessionId?: string;
	windowId?: string;
	metadata?: Record<string, unknown>;
}

export async function prepareSdkHttpResponsesContinuation(
	client: Pick<OpenAI, "buildRequest">,
	request: ContinuationRequest,
): Promise<HttpResponsesContinuationScope | undefined> {
	if (!request.sessionId) return undefined;
	// Resolve the SDK's actual authentication headers and URL without serializing the transcript.
	const { req, url } = await client.buildRequest({
		method: "post",
		path: "/responses",
		body: { model: request.model },
		__security: { bearerAuth: true },
	});
	return prepareHttpResponsesContinuation({ ...request, url, headers: req.headers });
}

export function prepareHttpResponsesContinuation(
	request: ContinuationRequest & { url: string; headers: Headers },
): HttpResponsesContinuationScope | undefined {
	const { sessionId } = request;
	if (!sessionId) return undefined;

	const credential = shortHash(JSON.stringify(CONTINUATION_AUTH_HEADERS.map((name) => request.headers.get(name))));
	const route = JSON.stringify([request.api, request.url, request.model, credential]);
	const windowId = request.windowId ?? getHttpResponsesWindowId(request.metadata);
	let window = continuations.get(sessionId);
	if (window?.id !== windowId) {
		// An in-flight request can still hold the previous window object.
		if (window) window.checkpoint = undefined;
		window = { id: windowId, backoff: window?.backoff };
		continuations.set(sessionId, window);
	}
	if (window.backoff?.route === route && window.backoff.until > Date.now()) return undefined;
	return { sessionId, window, route };
}

export function setHttpResponsesContinuation(
	scope: HttpResponsesContinuationScope,
	responseId: string,
	body: Record<string, unknown>,
	responseItems: unknown[],
): void {
	const { sessionId, window, route } = scope;
	if (continuations.get(sessionId) !== window) return;
	if (window.backoff?.route === route && window.backoff.until > Date.now()) return;
	const storedBody = withoutPreviousResponseId(body);
	window.checkpoint = {
		responseId,
		route,
		body: storedBody,
		responseItems: [...responseItems],
	};
}

export function clearHttpResponsesContinuation(scope: HttpResponsesContinuationScope | undefined): void {
	if (scope && scope.window.checkpoint?.route === scope.route) scope.window.checkpoint = undefined;
}

export function backOffHttpResponsesContinuation(
	scope: HttpResponsesContinuationScope | undefined,
	responseId: string,
): void {
	const entry = scope?.window.checkpoint;
	if (!scope || entry?.route !== scope.route || entry.responseId !== responseId) return;
	scope.window.checkpoint = undefined;
	scope.window.backoff = { route: scope.route, until: Date.now() + CONTINUATION_BACKOFF_MS };
}

/**
 * Strip the response chain id from a full request body. `previous_response_id`
 * belongs to a continuation request, never to the baseline used for matching or
 * for a full replay fallback.
 */
export function withoutPreviousResponseId(body: Record<string, unknown>): Record<string, unknown> {
	const sanitized = { ...body };
	delete sanitized.previous_response_id;
	return sanitized;
}

/**
 * Remove the trailing `configuration_update` that `convertResponsesMessages`
 * appends when mid-conversation effort updates are enabled. It is a replay-only
 * marker, not a stored response output item, so it must not appear in the
 * continuation prefix: a full replay appends a fresh one at the very end, after
 * the new turn's items, not before them.
 */
function withoutTrailingConfigurationUpdate(items: readonly unknown[]): unknown[] {
	if (items.length === 0) return [...items];
	const last = items[items.length - 1];
	const isConfigurationUpdate =
		last !== null && typeof last === "object" && (last as { type?: unknown }).type === "configuration_update";
	return isConfigurationUpdate ? items.slice(0, -1) : [...items];
}

/**
 * Whether `body` continues the stored request exactly. Every field but `input`
 * must be unchanged, and `input` must be the stored input followed by the stored
 * response's output, then new items. Returns the items to send with
 * `previous_response_id` when it matches, undefined to replay the full input.
 */
export function httpResponsesContinuationDelta(
	scope: HttpResponsesContinuationScope | undefined,
	body: Record<string, unknown>,
): { previousResponseId: string; input: unknown[] } | undefined {
	if (!scope || continuations.get(scope.sessionId) !== scope.window) return undefined;
	const entry = scope.window.checkpoint;
	if (!entry?.responseId || entry.route !== scope.route) return undefined;

	const current = withoutPreviousResponseId(body);
	const baseline = { ...entry.body };
	delete baseline.input;
	const currentWithoutInput = { ...current };
	delete currentWithoutInput.input;
	if (stableStringify(baseline) !== stableStringify(currentWithoutInput)) return undefined;

	const previousInput = Array.isArray(entry.body.input) ? entry.body.input : [];
	const known = [...withoutTrailingConfigurationUpdate(previousInput), ...entry.responseItems];
	const currentInput = Array.isArray(current.input) ? current.input : undefined;
	if (!currentInput || currentInput.length < known.length) return undefined;
	for (let index = 0; index < known.length; index++) {
		if (stableStringify(known[index]) !== stableStringify(currentInput[index])) return undefined;
	}

	return { previousResponseId: entry.responseId, input: currentInput.slice(known.length) };
}

const PREVIOUS_RESPONSE_NOT_FOUND = "previous_response_not_found";

/**
 * Server says the stored response id is gone or unusable. OpenAI returns 404 with
 * `previous_response_not_found`; gateways that do not retain `store: false`
 * responses can answer 400 with the same reason. Only these count, so an
 * unrelated 4xx is not silently retried with a full replay.
 */
export function isPreviousResponseNotFoundError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const norm = error as { status?: unknown; message?: string; body?: unknown; error?: unknown };
	if (norm.status !== 404 && norm.status !== 400) return false;
	const text = `${norm.message ?? ""} ${typeof norm.body === "string" ? norm.body : ""} ${stableStringify(norm.error ?? "")}`;
	return (
		text.toLowerCase().includes(PREVIOUS_RESPONSE_NOT_FOUND) ||
		/previous.?response[^.]*(not found|invalid|does not exist)/i.test(text)
	);
}

/**
 * Convert the assistant message to the Responses input items that a full replay
 * would produce. Converts the context with and without the message and returns
 * the difference, so position-derived ids and tool items stay identical to the
 * replay path.
 */
export function httpResponsesAssistantItems<TApi extends string>(
	model: Pick<Model<TApi>, "provider" | "api" | "id">,
	contextWithMessage: Parameters<typeof convertResponsesMessages>[1],
	contextWithoutMessage: Parameters<typeof convertResponsesMessages>[1],
	allowedToolCallProviders: ReadonlySet<string>,
	options?: {
		includeSystemPrompt?: boolean;
		supportsMidConvoSystemMessages?: boolean;
		supportsAdditionalTools?: boolean;
		supportsToolSearch?: boolean;
		toolOptions?: ConvertResponsesToolsOptions;
		grammarToolInputProperties?: ReadonlyMap<string, string>;
		configurationUpdateEffort?: string;
	},
): unknown[] {
	const convert = (context: Parameters<typeof convertResponsesMessages>[1]) =>
		convertResponsesMessages(model as never, context, allowedToolCallProviders, {
			includeSystemPrompt: options?.includeSystemPrompt ?? false,
			grammarToolInputProperties: options?.grammarToolInputProperties,
			supportsMidConvoSystemMessages: options?.supportsMidConvoSystemMessages,
			supportsAdditionalTools: options?.supportsAdditionalTools,
			supportsToolSearch: options?.supportsToolSearch,
			toolOptions: options?.toolOptions,
			configurationUpdateEffort: options?.configurationUpdateEffort,
		});
	// Both conversions append the same trailing configuration_update when effort
	// updates are enabled. Drop it before diffing so the assistant's own items
	// (including any configuration_update it produced) align with a full replay.
	const withItems = withoutTrailingConfigurationUpdate(convert(contextWithMessage));
	const withoutItems = withoutTrailingConfigurationUpdate(convert(contextWithoutMessage));
	return withItems.slice(withoutItems.length);
}
