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

import type { Api, Model, ModelAuth } from "@nanopi/pi-ai";
import { stripTrailingRun } from "../utils/text.ts";
import { parseCodeWhispererCompletion } from "./parse.ts";
import { authHeaders, completionsEndpoint, openAiFimSource } from "./source.ts";
import type { CompletionContext, CompletionSource } from "./types.ts";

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

/**
 * A provider's own completion endpoint, built from the auth resolution the caller
 * already has. The caller checked the sign-in before calling.
 */
export type ProviderCompletion = (input: {
	model: Model<Api>;
	auth: ModelAuth;
	context: CompletionContext;
	/** `completion.baseUrl`, when the user set one; the adapter's own default otherwise. */
	baseUrlOverride: string | undefined;
}) => CompletionSource;

export const PROVIDER_COMPLETIONS: Record<string, ProviderCompletion> = {
	deepseek: ({ model, auth, baseUrlOverride }) => {
		// `completion.baseUrl` overrides the FIM base; the model's chat base URL
		// (`https://api.deepseek.com`) is not the FIM endpoint, so it is not a
		// fallback here. Either the base (`…/beta`) or the endpoint itself
		// (`…/beta/completions`) is accepted, as in the generic branch.
		const baseUrl = stripTrailingRun(baseUrlOverride ?? DEEPSEEK_FIM_BASE_URL, "/");
		// The FIM endpoint takes only the two models its docs list; anything else
		// configured for chat falls to the cheapest one instead of a 400.
		const modelId = DEEPSEEK_FIM_MODELS.includes(model.id) ? model.id : DEEPSEEK_FIM_MODELS[0];
		return openAiFimSource({
			source: `deepseek/${modelId}`,
			url: completionsEndpoint(baseUrl),
			headers: authHeaders(auth),
			model: modelId,
		});
	},
	kiro: ({ model, auth }) => ({
		source: "kiro",
		url: `${codewhispererOrigin(model, auth)}/generatecompletions`,
		headers: { ...authHeaders(auth), accept: "application/json" },
		buildBody: (sent) => ({
			fileContext: codeWhispererFileContext(sent),
			maxResults: 1,
			predictionTypes: ["COMPLETIONS"],
		}),
		parse: parseCodeWhispererCompletion,
	}),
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
