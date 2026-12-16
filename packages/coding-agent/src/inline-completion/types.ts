/**
 * Shapes shared by the editor inline completion path: what a caller asks for
 * (`CompletionRequest`), what it gets back (`CompletionResult`), what the
 * caller supplies (`CompletionDeps`), and the hand-off between the source
 * selection in `index.ts` and the providers in `providers.ts`.
 */

import type { ModelRuntime } from "../core/model-runtime.ts";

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

/**
 * One HTTP completion request: where to send it, with which auth headers, the
 * body to send, and how to read the suggestion out of the answer. Providers
 * disagree on all four, so a source owns them instead of the caller.
 */
export interface CompletionSource {
	source: string;
	url: string;
	headers: Record<string, string>;
	buildBody: (context: CompletionContext) => Record<string, unknown>;
	parse: (raw: string, contentType: string) => string;
}

/** The two halves of the file around the cursor, already trimmed to the caps. */
export interface PromptHalves {
	prefix: string;
	suffix: string;
}

/** What an adapter needs to shape its request: the halves, the request's metadata, and the limits. */
export interface CompletionContext {
	prompt: PromptHalves;
	request: CompletionRequest;
	limits: { maxTokens: number; temperature: number };
}
