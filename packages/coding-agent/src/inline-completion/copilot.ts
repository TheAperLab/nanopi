/**
 * GitHub Copilot fill-in-the-middle: the GitHub user token comes from the same
 * credential order `nanopi cloud` uses (`gh`, a stored Copilot OAuth credential,
 * the environment, `.netrc`), is exchanged for a short-lived Copilot token, and
 * that token asks the Copilot proxy's engine.
 */

import { firstGitHubToken } from "../cloud/github-auth.ts";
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

interface CopilotTokenResponse {
	token?: unknown;
	expires_at?: unknown;
	endpoints?: { proxy?: unknown };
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

/**
 * The Copilot completion source, or undefined when no GitHub token resolves.
 * The engine id is in the URL and Copilot's body never carried a `model`.
 */
export async function copilotSource(
	requestFetch: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<CompletionSource | undefined> {
	const githubToken = await cachedGitHubToken(signal);
	if (!githubToken) return undefined;
	const session = await copilotToken(githubToken, requestFetch, signal);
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
}
