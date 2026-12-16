/**
 * Stand-in for `inline-completion/index.ts` in a build whose flavor drops the
 * `inline-completion` component (buildconfig.json).
 *
 * The editor completion endpoint (`POST /completions` in the webui server) is
 * the only caller, and the module pulls the GitHub credential readers in with
 * it, so a flavor that ships neither the completion endpoint nor the cloud
 * chat swaps this file in at resolve time (scripts/build-components.mjs).
 *
 * Two checks keep this file in step with `inline-completion/index.ts`:
 * validateComponentStubExports (scripts/build-components.mjs) compares the
 * export names at build time, and
 * packages/coding-agent/test/component-stub-types.test.ts compares the
 * signatures under `pnpm run check`. The test compares the value exports one
 * by one, so a new export in the barrel needs its own `Same<...>` line there —
 * its key set assertion only catches the name, not the signature. Only
 * `trimPrompt` keeps its real body; `completeInline` reports the build flavor
 * instead of answering.
 */

import type { ModelRuntime } from "../core/model-runtime.ts";

export const MAX_PREFIX_CHARS = 6_000;
export const MAX_SUFFIX_CHARS = 1_500;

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

const MESSAGE =
	'Inline completion is not included in this build (buildconfig.json component "inline-completion" is disabled)';

/** Trim the prompt to the caps above. */
export function trimPrompt(prefix: string, suffix: string): { prefix: string; suffix: string } {
	return {
		prefix: prefix.length > MAX_PREFIX_CHARS ? prefix.slice(-MAX_PREFIX_CHARS) : prefix,
		suffix: suffix.length > MAX_SUFFIX_CHARS ? suffix.slice(0, MAX_SUFFIX_CHARS) : suffix,
	};
}

/** Trim a suggestion to what an editor can insert at the cursor. */
export function trimSuggestion(text: string, _suffix: string): string {
	return text;
}

/** Test hook: forget the cached GitHub token and Copilot sessions. */
export function resetCompletionCaches(): void {}

/** Append every `choices[0].text` delta of an OpenAI-style completions stream. */
export function parseCompletionStream(_body: string): string {
	return "";
}

/** `{ completions: [{ content }] }` or `{ predictions: [{ completion: { content } }] }`. */
export function parseCodeWhispererCompletion(_raw: string): string {
	return "";
}

/**
 * Ask the configured source for the text between `prefix` and `suffix`.
 * Throws: this build carries no completion source.
 */
export async function completeInline(_request: CompletionRequest, _deps: CompletionDeps): Promise<CompletionResult> {
	throw new Error(MESSAGE);
}
