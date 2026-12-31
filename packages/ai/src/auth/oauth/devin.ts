import { randomBytes } from "node:crypto";
import { fetchDevinCatalog, toCatalogMetadata } from "../../devin/catalog.ts";
import { DEVIN_SESSION_TOKEN_PREFIX, parseDevinSessionToken } from "../../devin/session-token.ts";
import type { OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "../types.ts";
import { startOAuthCallbackServer } from "./callback-server.ts";
import { generatePKCE } from "./pkce.ts";

// Same authorize and exchange endpoints as WindsurfAPI's local Devin sign-in.
const AUTHORIZE_URL = "https://app.devin.ai/auth/cli/continue";
const TOKEN_URL = "https://api.devin.ai/auth/cli/token";
const SIGN_IN = "Sign in again with `nanopi auth login --provider devin --cloud`.";

async function exchange(code: string, verifier: string, signal: AbortSignal): Promise<OAuthCredential> {
	if (signal.aborted) throw new Error("Login cancelled");
	if (code.length > 4096 || !/^[A-Za-z0-9._~-]+$/.test(code)) throw new Error("Invalid Devin authorization code");
	const deadline = AbortSignal.timeout(20_000);
	const exchangeSignal = AbortSignal.any([signal, deadline]);
	let response: Response | undefined;
	let body: unknown;
	try {
		response = await fetch(TOKEN_URL, {
			method: "POST",
			redirect: "error",
			headers: { accept: "application/json", "content-type": "application/json" },
			body: JSON.stringify({ code, code_verifier: verifier }),
			signal: exchangeSignal,
		});
		if (response.ok) body = await response.json();
		else await response.body?.cancel();
		exchangeSignal.throwIfAborted();
	} catch {
		if (signal.aborted) throw new Error("Login cancelled");
		if (deadline.aborted) throw new Error("Devin token exchange timed out");
		throw new Error(response ? "Devin token exchange returned an invalid response" : "Devin token exchange failed");
	}
	if (!response.ok) throw new Error(`Devin rejected the authorization code (HTTP ${response.status})`);
	const { token, expires } = parseDevinSessionToken(
		body && typeof body === "object" && "token" in body ? body.token : undefined,
	);
	if (expires <= Date.now()) throw new Error(`Devin session expired. ${SIGN_IN}`);
	return { type: "oauth", access: token, refresh: "", expires };
}

/** Fetch account-scoped catalog/quota data. Failures keep the stored credential unchanged. */
async function withDevinCatalog(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
	if (!credential.access.startsWith(DEVIN_SESSION_TOKEN_PREFIX)) return credential;
	try {
		const catalog = await fetchDevinCatalog(credential.access, signal);
		return { ...credential, devinCatalog: toCatalogMetadata(catalog) };
	} catch {
		return credential;
	}
}

async function login(interaction: ProviderAuthInteraction): Promise<OAuthCredential> {
	const { verifier, challenge } = await generatePKCE();
	const state = randomBytes(32).toString("base64url");
	const completion = new AbortController();
	const signal = AbortSignal.any([interaction.signal, completion.signal]);
	const callback = await startOAuthCallbackServer({
		providerName: "Devin",
		host: "127.0.0.1",
		port: 0,
		path: "/callback",
		state,
		timeoutMs: 5 * 60_000,
		signal,
		complete: (code) => exchange(code, verifier, signal),
	});
	try {
		if (signal.aborted) throw new Error("Login cancelled");
		const url = new URL(AUTHORIZE_URL);
		url.search = new URLSearchParams({
			redirect_uri: callback.redirectUri,
			state,
			prompt: "select_account",
			code_challenge: challenge,
			code_challenge_method: "S256",
		}).toString();
		interaction.notify({
			type: "auth_url",
			url: url.href,
			instructions: "Complete sign-in in a browser that can reach this machine's local callback port.",
		});
		const credential = await callback.wait();
		if (!credential) throw new Error("Missing Devin authorization code");
		// The same abort signal covers catalog discovery and callback cleanup.
		return await withDevinCatalog(credential, signal);
	} finally {
		callback.close();
		completion.abort();
	}
}

export const devinOAuth: OAuthAuth = {
	name: "Devin",
	loginLabel: "Sign in with Devin",
	isSubscription: true,
	login,
	async refresh() {
		throw new Error(`Devin sessions cannot be refreshed. ${SIGN_IN}`);
	},
	refreshAvailability: withDevinCatalog,
	async toAuth(credential) {
		if (!credential.access.startsWith(DEVIN_SESSION_TOKEN_PREFIX)) {
			throw new Error(`Stored credential is not a Devin session. ${SIGN_IN}`);
		}
		const { token, expires } = parseDevinSessionToken(credential.access);
		if (expires <= Date.now()) throw new Error(`Devin session expired. ${SIGN_IN}`);
		return { apiKey: token };
	},
};
