/**
 * GitHub Copilot fill-in-the-middle: the GitHub user token comes from the same
 * credential order `nanopi cloud` uses (`gh`, a stored Copilot OAuth credential,
 * the environment, `.netrc`), is exchanged for a short-lived Copilot token, and
 * that token asks the Copilot proxy's engine.
 */

import { githubTokenReaders } from "../cloud/github-auth.ts";
import { stripTrailingRun } from "../utils/text.ts";
import { openAiFimSource } from "./source.ts";
import type { CompletionSource } from "./types.ts";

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
const GITHUB_TOKEN_TTL_MS = 60_000;
const GITHUB_TOKEN_MISS_TTL_MS = 10_000;

interface CopilotTokenResponse {
	token?: unknown;
	expires_at?: unknown;
	endpoints?: { proxy?: unknown };
}

class CopilotCredentialRejection extends Error {}

/** Copilot token cache, keyed by the GitHub user token it was exchanged for. */
const copilotTokens = new Map<string, { token: string; expiresAt: number; proxyUrl: string }>();

/**
 * Cache the GitHub credential accepted by Copilot. This avoids starting `gh`
 * or repeating a rejected exchange for each pause in typing.
 */
const githubTokenCache: { token: string | undefined; expiresAt: number } = { token: undefined, expiresAt: 0 };

/** Test hook: forget the cached GitHub token and Copilot sessions. */
export function resetCompletionCaches(): void {
	githubTokenCache.token = undefined;
	githubTokenCache.expiresAt = 0;
	copilotTokens.clear();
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
	if (!response.ok) {
		const message = `GitHub Copilot token exchange failed (${response.status})`;
		const rateLimited =
			response.headers.has("retry-after") ||
			response.headers.get("x-ratelimit-remaining") === "0" ||
			(response.status === 403 && /\brate limit\b/i.test(await response.text()));
		if (!rateLimited && (response.status === 401 || response.status === 403)) {
			throw new CopilotCredentialRejection(message);
		}
		throw new Error(message);
	}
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

/**
 * The Copilot completion source, or undefined when no GitHub token resolves.
 * The engine id is in the URL and Copilot's body never carried a `model`.
 */
export async function copilotSource(
	requestFetch: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<CompletionSource | undefined> {
	signal.throwIfAborted();
	const cacheValid = githubTokenCache.expiresAt > Date.now();
	const cached = cacheValid ? githubTokenCache.token : undefined;
	if (cacheValid && cached === undefined) return undefined;

	const readers = githubTokenReaders(signal, { deviceSignIn: false });
	if (cached !== undefined) readers.unshift(() => cached);
	const tried = new Set<string>();
	let rejection: CopilotCredentialRejection | undefined;
	for (const read of readers) {
		signal.throwIfAborted();
		const candidate = await read();
		if (!candidate || tried.has(candidate)) continue;
		tried.add(candidate);
		try {
			const session = await copilotToken(candidate, requestFetch, signal);
			signal.throwIfAborted();
			if (candidate !== cached) {
				githubTokenCache.token = candidate;
				githubTokenCache.expiresAt = Date.now() + GITHUB_TOKEN_TTL_MS;
			}
			return openAiFimSource({
				source: "github-copilot",
				url: `${stripTrailingRun(session.proxyUrl, "/")}${COPILOT_ENGINE_PATH}`,
				headers: {
					Authorization: `Bearer ${session.token}`,
					...COPILOT_HEADERS,
					"Openai-Organization": "github-copilot",
					"OpenAI-Intent": "copilot-ghost",
				},
			});
		} catch (error) {
			if (!(error instanceof CopilotCredentialRejection)) throw error;
			rejection ??= error;
			if (githubTokenCache.token === candidate) githubTokenCache.expiresAt = 0;
		}
	}
	if (rejection) throw rejection;
	githubTokenCache.token = undefined;
	githubTokenCache.expiresAt = Date.now() + GITHUB_TOKEN_MISS_TTL_MS;
	return undefined;
}
