/**
 * OpenAI Responses API token sharing through Sign in with ChatGPT.
 *
 * This public-client flow uses no client secret and sends the resulting user
 * access token directly to api.openai.com.
 *
 * First login registers a client dynamically (`client_id=dynamic_agent_client`);
 * the callback returns the issued client ID, which is stored with the
 * credential. Later logins reauthorize with that ID: OpenAI binds the
 * registration to the agent host (`ext_agent_host_id`) and answers a repeated
 * dynamic registration for a known host with `invalid_grant` at the exchange.
 */

import { randomBytes } from "node:crypto";
import { getProviderEnvValue } from "../../utils/provider-env.ts";
import { fetchChatGPTModelIds } from "../chatgpt-models.ts";
import type { LoginOptions, OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "../types.ts";
import { startOAuthCallbackServer } from "./callback-server.ts";
import { generatePKCE } from "./pkce.ts";

// every login registers a new client with this ID; OpenAI returns the issued client ID in the callback
const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const AGENT_NAME_HINT = "nanopi";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const RESOURCE = "https://api.openai.com/v1";
const CALLBACK_HOST = getProviderEnvValue("NANOPI_OAUTH_CALLBACK_HOST") || "127.0.0.1";
const CALLBACK_PORT = 1455;
const CALLBACK_PATH = "/auth/callback";
const DIRECT_TOKEN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_TOKEN_SCOPE}`;
// ChatGPT appends this allowlisted suffix to the `state` it echoes on some sign-ins (for example
// when the account came from a life-sciences onboarding entry point). OpenAI's own CLI accepts and
// strips it before comparing; any other suffix is still a state mismatch.
// See https://cnb.cool/shinytale/agent/nanopi/-/issues/854.
const ONBOARDING_STATE_SUFFIX = ".onboarding_entrypoint=life_sciences";
// Refresh this long before the real expiry so a request never starts with a token about to expire.
const EXPIRY_MARGIN_MS = 3 * 60 * 1000;

type AuthorizationResult = {
	code: string;
	/** The client ID the code exchange must use. */
	clientId: string;
};

type TokenResponse = {
	access_token?: unknown;
	refresh_token?: unknown;
	expires_in?: unknown;
	id_token?: unknown;
	scope?: unknown;
};

function randomValue(): string {
	return randomBytes(32).toString("base64url");
}

function clientIdFromCallback(url: URL, expectedClientId: string | undefined): string {
	const callbackClientId = url.searchParams.get("client_id")?.trim();
	if (expectedClientId === undefined) {
		// Dynamic registration: the callback carries the newly issued client ID.
		if (!callbackClientId) {
			throw new Error("OpenAI OAuth registration callback did not contain an issued client ID");
		}
		return callbackClientId;
	}
	// Reauthorization may omit client_id; retain the ID this attempt started with.
	// A different ID would replace the account's registration, which the flow rejects.
	if (callbackClientId === undefined) return expectedClientId;
	if (callbackClientId !== expectedClientId) {
		throw new Error(
			"OpenAI OAuth callback returned a different client ID than the one this sign-in started with. Log out first to connect a different ChatGPT account.",
		);
	}
	return expectedClientId;
}

/** Token-endpoint failure carrying the parsed OAuth `error` code, when present. */
class OAuthTokenRequestError extends Error {
	readonly status: number;
	readonly errorCode: string | undefined;

	constructor(status: number, errorCode: string | undefined, message: string) {
		super(message);
		this.name = "OAuthTokenRequestError";
		this.status = status;
		this.errorCode = errorCode;
	}
}

function isInvalidGrantError(error: unknown): boolean {
	return error instanceof OAuthTokenRequestError && error.errorCode === "invalid_grant";
}

async function requestToken(body: URLSearchParams, signal: AbortSignal): Promise<TokenResponse> {
	const response = await fetch(TOKEN_URL, {
		method: "POST",
		headers: {
			accept: "application/json",
			"content-type": "application/x-www-form-urlencoded",
		},
		body,
		signal,
	});
	if (!response.ok) {
		const responseBody = await response.text().catch(() => "");
		let errorCode: string | undefined;
		try {
			const parsed: unknown = JSON.parse(responseBody);
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				const error = (parsed as { error?: unknown }).error;
				if (typeof error === "string" && error.trim().length > 0) errorCode = error.trim();
			}
		} catch {
			// Non-JSON error bodies keep only the raw text in the message below.
		}
		throw new OAuthTokenRequestError(
			response.status,
			errorCode,
			`OpenAI OAuth token request failed (${response.status}): ${responseBody || response.statusText}`,
		);
	}
	const data: unknown = await response.json();
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		throw new Error("OpenAI OAuth token response must be an object");
	}
	return data as TokenResponse;
}

function requireTokenString(value: unknown, field: "access_token" | "refresh_token" | "scope"): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`OpenAI OAuth token response has invalid ${field}`);
	}
	return value;
}

function credentialFromTokenResponse(token: TokenResponse, clientId: string): OAuthCredential {
	const access = requireTokenString(token.access_token, "access_token");
	const refresh = requireTokenString(token.refresh_token, "refresh_token");
	const scope = requireTokenString(token.scope, "scope");
	if (typeof token.expires_in !== "number" || !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
		throw new Error("OpenAI OAuth token response has invalid expires_in");
	}
	const scopes = scope.trim().split(/\s+/).filter(Boolean);
	if (!scopes.includes(DIRECT_TOKEN_SCOPE)) {
		throw new Error(`OpenAI OAuth grant did not include ${DIRECT_TOKEN_SCOPE}`);
	}
	return {
		type: "oauth",
		access,
		refresh,
		expires: Date.now() + token.expires_in * 1000 - EXPIRY_MARGIN_MS,
		clientId,
		scopes,
	};
}

async function exchangeAuthorizationCode(
	code: string,
	verifier: string,
	clientId: string,
	redirectUri: string,
	signal: AbortSignal,
): Promise<OAuthCredential> {
	const token = await requestToken(
		new URLSearchParams({
			grant_type: "authorization_code",
			client_id: clientId,
			code,
			code_verifier: verifier,
			redirect_uri: redirectUri,
			resource: RESOURCE,
		}),
		signal,
	);
	// nanopi does not use the ID token to identify the user or read profile data.
	// Keep the presence check as part of the token-response contract.
	if (typeof token.id_token !== "string" || token.id_token.trim().length === 0) {
		throw new Error("OpenAI OAuth token response did not contain an ID token");
	}
	return credentialFromTokenResponse(token, clientId);
}

async function refreshAccessToken(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
	const clientId = credential.clientId;
	if (typeof clientId !== "string" || clientId.trim().length === 0) {
		throw new Error("Stored OpenAI OAuth credential does not contain an issued client ID; reconnect ChatGPT");
	}
	const token = await requestToken(
		new URLSearchParams({
			grant_type: "refresh_token",
			client_id: clientId,
			refresh_token: credential.refresh,
			resource: RESOURCE,
		}),
		signal,
	);
	return credentialFromTokenResponse(token, clientId);
}

/** OpenAI identifies each installation ("agent host") by a stable URI such as `urn:uuid:<uuid>`. */
function agentHostId(deviceId: string | undefined): string {
	if (!deviceId || !UUID_PATTERN.test(deviceId)) {
		throw new Error("Sign in with ChatGPT requires a device ID (UUID) for this installation");
	}
	return `urn:uuid:${deviceId.toLowerCase()}`;
}

/** The saved issued client ID for a reauthorization attempt, if the store has one. */
function storedIssuedClientId(credential: OAuthCredential | undefined): string | undefined {
	const clientId = credential?.clientId;
	if (typeof clientId !== "string") return undefined;
	const trimmed = clientId.trim();
	// `dynamic_agent_client` is the registration entrypoint, never a stored issued ID.
	return trimmed.length === 0 || trimmed === DYNAMIC_CLIENT_ID ? undefined : trimmed;
}

/** One browser round-trip: fresh PKCE/state/nonce and a loopback callback server. */
async function runAuthorizationAttempt(
	interaction: ProviderAuthInteraction,
	inputs: { hostId: string; clientId: string | undefined; agentName: string | undefined },
): Promise<{ code: string; clientId: string; verifier: string; redirectUri: string }> {
	const isDynamicRegistration = inputs.clientId === undefined;
	const { verifier, challenge } = await generatePKCE();
	const state = randomValue();
	const nonce = randomValue();
	const startCallbackServer = (port: number) =>
		startOAuthCallbackServer<AuthorizationResult>({
			providerName: "ChatGPT",
			host: CALLBACK_HOST,
			port,
			path: CALLBACK_PATH,
			// The advertised redirect keeps 127.0.0.1 even when the bind host is overridden.
			redirectHost: "127.0.0.1",
			state: (received) => received === state || received === state + ONBOARDING_STATE_SUFFIX,
			// A callback that names another client is refused on the page, but the login keeps waiting.
			invalidCallbackMessage: (url) => {
				try {
					clientIdFromCallback(url, inputs.clientId);
					return undefined;
				} catch (error) {
					return error instanceof Error ? error.message : "Invalid callback";
				}
			},
			complete: async (code, url) => ({ code, clientId: clientIdFromCallback(url, inputs.clientId) }),
			signal: interaction.signal,
		});
	// Without this server, the browser's callback would reach whatever else holds the port (another
	// pending login or the Codex CLI). Fail with a clear error instead.
	const callback = await startCallbackServer(CALLBACK_PORT).catch(() => startCallbackServer(0));
	const redirectUri = callback.redirectUri;

	const parameters: Record<string, string> = {
		client_id: inputs.clientId ?? DYNAMIC_CLIENT_ID,
		ext_agent_host_id: inputs.hostId,
		response_type: "code",
		redirect_uri: redirectUri,
		resource: RESOURCE,
		scope: SCOPE,
		state,
		code_challenge: challenge,
		code_challenge_method: "S256",
		nonce,
	};
	// The name hint is registration metadata only; reauthorization with an issued client ID omits it.
	if (isDynamicRegistration) parameters.agent_name_hint = inputs.agentName ?? AGENT_NAME_HINT;
	const authorizationUrl = new URL(AUTHORIZE_URL);
	authorizationUrl.search = new URLSearchParams(parameters).toString();
	interaction.notify({
		type: "auth_url",
		url: authorizationUrl.toString(),
		instructions: "Complete sign-in in your browser. nanopi will save the credentials and finish automatically.",
	});

	try {
		const result = await callback.wait();
		if (!result) throw new Error("Missing authorization code");
		return { code: result.code, clientId: result.clientId, verifier, redirectUri };
	} finally {
		callback.close();
	}
}

/**
 * Store the account's model catalog on the credential. Best effort: without an answer the picker
 * keeps the full bundled catalog because the stored list stays absent.
 */
async function withChatGPTModelIds(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
	const modelIds = await fetchChatGPTModelIds(credential.access, signal);
	return modelIds ? { ...credential, modelIds } : credential;
}

async function loginOpenAIChatGPT(
	interaction: ProviderAuthInteraction,
	options?: LoginOptions,
): Promise<OAuthCredential> {
	const hostId = agentHostId(options?.getDeviceId?.());
	let clientId = storedIssuedClientId(options?.currentCredential);
	try {
		for (;;) {
			const result = await runAuthorizationAttempt(interaction, {
				hostId,
				clientId,
				agentName: options?.agentName,
			});
			interaction.notify({ type: "progress", message: "Exchanging authorization code for tokens..." });
			try {
				const credential = await exchangeAuthorizationCode(
					result.code,
					result.verifier,
					result.clientId,
					result.redirectUri,
					interaction.signal,
				);
				return await withChatGPTModelIds(credential, interaction.signal);
			} catch (error) {
				if (isInvalidGrantError(error) && result.clientId !== clientId) {
					// OpenAI binds the registration to the agent host, so it answers a dynamic
					// registration for an already-registered host with invalid_grant. The documented
					// recovery is to discard the code and restart authorization with the client ID
					// issued for that attempt. After the restart the IDs are equal, so this cannot loop.
					clientId = result.clientId;
					interaction.notify({ type: "progress", message: "Retrying sign-in with the issued client ID..." });
					continue;
				}
				throw error;
			}
		}
	} catch (error) {
		if (interaction.signal.aborted) throw new Error("Login cancelled");
		throw error;
	}
}

export const openaiChatGPTOAuth: OAuthAuth = {
	name: "OpenAI (ChatGPT subscription)",
	isSubscription: true,
	loginLabel: "Sign in with ChatGPT",
	login: loginOpenAIChatGPT,
	refresh: refreshAccessToken,
	// A plan upgrade or downgrade changes which models the account reaches. Re-reading the catalog
	// on each model refresh keeps the picker in step with the current plan.
	refreshAvailability: withChatGPTModelIds,
	async toAuth(credential) {
		return { apiKey: credential.access };
	},
};
