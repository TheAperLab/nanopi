import type { WebuiServer } from "./supervisor.ts";

// Inline completion against the `nanopi webui` child the panel already runs.
// The server owns the model choice, credentials and FIM prompt policy; the
// extension only turns the document around the cursor into `POST /completions`
// with the session bearer token and hands the text back to the editor.

/** Document text before and after the cursor, capped to what one keystroke may send. */
export interface CompletionPrompt {
	prefix: string;
	suffix: string;
	/** Path relative to the workspace folder; some providers want a file name, and an absolute path has no business leaving the machine. */
	filename?: string;
	/** VS Code language id of the document (`typescript`, `typescriptreact`, ...). */
	language?: string;
}

export interface CompletionResult {
	text: string;
	/** The source that answered: `github-copilot`, `kiro`, `deepseek/<model>` or `<provider>/<modelId>`. */
	source?: string;
	error?: string;
}

export const MAX_PREFIX_CHARS = 6_000;
export const MAX_SUFFIX_CHARS = 1_500;

/** Trim a document's text around the cursor offset to the caps above. */
export function promptAround(text: string, offset: number): CompletionPrompt {
	return {
		prefix: text.slice(Math.max(0, offset - MAX_PREFIX_CHARS), offset),
		suffix: text.slice(offset, offset + MAX_SUFFIX_CHARS),
	};
}

/**
 * Requests one suggestion from the webui server. Never throws: an editor asks
 * on every pause in typing, so failures come back as an empty suggestion with
 * the reason attached instead of an unhandled rejection.
 */
export async function requestCompletion(
	server: Pick<WebuiServer, "url">,
	prompt: CompletionPrompt,
	options: { signal?: AbortSignal; fetch?: typeof globalThis.fetch; maxTokens?: number } = {},
): Promise<CompletionResult> {
	const launch = new URL(server.url);
	const token = launch.searchParams.get("token") ?? "";
	if (!token) return { text: "", error: "the webui server has no session token" };
	const requestFetch = options.fetch ?? globalThis.fetch;
	try {
		const response = await requestFetch(`${launch.origin}/completions`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
			body: JSON.stringify({
				prefix: prompt.prefix,
				suffix: prompt.suffix,
				...(prompt.filename === undefined ? {} : { filename: prompt.filename }),
				...(prompt.language === undefined ? {} : { language: prompt.language }),
				...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
			}),
			signal: options.signal,
		});
		if (!response.ok) return { text: "", error: `completion request failed (${response.status})` };
		const data = (await response.json()) as { text?: unknown; source?: unknown; error?: unknown };
		return {
			text: typeof data.text === "string" ? data.text : "",
			...(typeof data.source === "string" ? { source: data.source } : {}),
			...(typeof data.error === "string" ? { error: data.error } : {}),
		};
	} catch (error) {
		if (options.signal?.aborted) return { text: "" };
		return { text: "", error: error instanceof Error ? error.message : String(error) };
	}
}
