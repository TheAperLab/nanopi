/**
 * DeepSeek account OAuth flow.
 *
 * Mirrors the DeepSeek Harness browser login: `auth_init` returns a Platform
 * authorize URL for PKCE/state, the browser approves there and redirects to a
 * one-shot loopback callback, and `auth_exchange` trades the code for the
 * account token. The token is not an API key: it authenticates DeepSeek API
 * requests as an `x-dsh-auth-token` header, and the Platform side owns it as
 * the account's app-managed Harness key. It has no expiry or refresh flow.
 *
 * NOTE: This module uses node:http (via callback-server.ts) for the OAuth callback server.
 * It is only intended for CLI use, not browser environments.
 */

import { arch, platform, release } from "node:os";
import { getProviderEnvValue } from "../../utils/provider-env.ts";
import type { OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "../types.ts";
import { startOAuthCallbackServer } from "./callback-server.ts";
import { generatePKCE } from "./pkce.ts";

const DEFAULT_PLATFORM_ORIGIN = "https://platform.deepseek.com";
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
/** Header carrying the account token on every request the token authenticates. */
export const DEEPSEEK_ACCOUNT_TOKEN_HEADER = "x-dsh-auth-token";

type JsonObject = Record<string, unknown>;

function getPlatformOrigin(): string {
	return (getProviderEnvValue("DEEPSEEK_PLATFORM_ORIGIN") || DEFAULT_PLATFORM_ORIGIN).replace(/\/+$/, "");
}

function getCallbackHost(): string {
	return getProviderEnvValue("NANOPI_OAUTH_CALLBACK_HOST") || "127.0.0.1";
}

function requestSignal(signal: AbortSignal): AbortSignal {
	return AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), signal]);
}

function wireLocale(): "zh_CN" | "en_US" {
	const value = getProviderEnvValue("LC_ALL") || getProviderEnvValue("LANG") || "";
	return value.toLowerCase().startsWith("zh") ? "zh_CN" : "en_US";
}

function timezoneOffsetSeconds(): string {
	return String(-new Date().getTimezoneOffset() * 60);
}

function clientHeaders(): Record<string, string> {
	return {
		"x-client-platform": "web",
		"x-client-bundle-id": "",
		"x-client-locale": wireLocale(),
		"x-client-timezone-offset": timezoneOffsetSeconds(),
	};
}

async function readJson(response: Response): Promise<JsonObject | null> {
	try {
		const json = (await response.json()) as unknown;
		return json && typeof json === "object" && !Array.isArray(json) ? (json as JsonObject) : null;
	} catch {
		return null;
	}
}

/** The Platform answers `{code, data: {biz_code, biz_data}}`; non-zero biz codes are failures. */
async function requestPlatform(
	origin: string,
	method: string,
	body: unknown,
	signal: AbortSignal,
): Promise<JsonObject> {
	const response = await fetch(`${origin}/auth-api/v0/dsh/${method}`, {
		method: "POST",
		redirect: "error",
		headers: { ...clientHeaders(), accept: "application/json", "content-type": "application/json" },
		body: JSON.stringify(body),
		signal: requestSignal(signal),
	});
	const json = await readJson(response);
	if (!response.ok) {
		throw new Error(`DeepSeek ${method} failed with status ${response.status}`);
	}
	const envelope = json?.code === 0 ? (json.data as JsonObject | undefined) : undefined;
	if (envelope?.biz_code !== 0) {
		const detail = typeof envelope?.biz_msg === "string" && envelope.biz_msg ? `: ${envelope.biz_msg}` : "";
		throw new Error(`DeepSeek ${method} was rejected${detail}`);
	}
	const data = envelope.biz_data;
	if (!data || typeof data !== "object" || Array.isArray(data)) {
		throw new Error(`Invalid DeepSeek ${method} response`);
	}
	return data as JsonObject;
}

/** Only the Platform's own authorize page is opened in the browser. */
function authorizeUrl(value: unknown, origin: string): string {
	if (typeof value !== "string" || !value) throw new Error("DeepSeek auth_init returned no authorize URL");
	const url = new URL(value);
	if (url.origin !== new URL(origin).origin || url.pathname !== "/dsh/authorize") {
		throw new Error("DeepSeek auth_init returned an unexpected authorize URL");
	}
	return url.href;
}

async function exchangeCode(
	origin: string,
	code: string,
	verifier: string,
	redirectUri: string,
	deviceId: string,
	signal: AbortSignal,
): Promise<OAuthCredential> {
	const data = await requestPlatform(
		origin,
		"auth_exchange",
		{
			code,
			code_verifier: verifier,
			redirect_uri: redirectUri,
			device_id: deviceId,
			device_model: `${platform()}-${arch()}`,
			os_version: `${platform()} ${release()}`,
		},
		signal,
	);
	const token = data.token;
	if (typeof token !== "string" || !token) throw new Error("DeepSeek auth_exchange returned no token");
	return { type: "oauth", access: token, refresh: "", expires: Number.MAX_SAFE_INTEGER };
}

async function cancelAuthorization(origin: string, authorizeId: string, verifier: string): Promise<void> {
	try {
		await requestPlatform(
			origin,
			"auth_cancel",
			{ authorize_id: authorizeId, code_verifier: verifier },
			new AbortController().signal,
		);
	} catch {
		// The attempt is already over locally; a failed remote cancel changes nothing.
	}
}

async function loginDeepSeek(
	interaction: ProviderAuthInteraction,
	options?: { getDeviceId?: () => string },
): Promise<OAuthCredential> {
	const origin = getPlatformOrigin();
	const { verifier, challenge } = await generatePKCE();
	const state = crypto.randomUUID();
	// Set as soon as the callback server binds; `complete` only runs once the browser redirects there.
	let redirectUri = "";
	const callback = await startOAuthCallbackServer({
		providerName: "DeepSeek",
		host: getCallbackHost(),
		port: 0,
		path: "/oauth/callback",
		state,
		complete: async (code) => {
			const deviceId = options?.getDeviceId?.() ?? crypto.randomUUID();
			return exchangeCode(origin, code, verifier, redirectUri, deviceId, interaction.signal);
		},
		signal: interaction.signal,
		timeoutMs: LOGIN_TIMEOUT_MS,
	});
	redirectUri = callback.redirectUri;
	let authorizeId: string | undefined;
	try {
		const init = await requestPlatform(
			origin,
			"auth_init",
			{
				code_challenge: challenge,
				code_challenge_method: "S256",
				state,
				redirect_uri: redirectUri,
				locale: wireLocale(),
				login_source: "web",
			},
			interaction.signal,
		);
		authorizeId = typeof init.authorize_id === "string" ? init.authorize_id : undefined;
		const url = authorizeUrl(init.authorize_url, origin);
		interaction.notify({
			type: "auth_url",
			url,
			instructions: "Complete sign-in in your browser. nanopi will save the credentials and finish automatically.",
		});
		const credential = await callback.wait();
		if (!credential) throw new Error("Missing DeepSeek authorization code");
		return credential;
	} catch (error) {
		if (authorizeId) void cancelAuthorization(origin, authorizeId, verifier);
		if (interaction.signal.aborted) throw new Error("Login cancelled");
		throw error;
	} finally {
		callback.close();
	}
}

export const deepseekOAuth: OAuthAuth = {
	name: "DeepSeek account",
	// Not a subscription: the token spends the account's Platform balance.
	isSubscription: false,
	loginLabel: "Sign in with DeepSeek",

	login: loginDeepSeek,

	async refresh(credential) {
		return credential;
	},

	async toAuth(credential) {
		return {
			headers: {
				[DEEPSEEK_ACCOUNT_TOKEN_HEADER]: credential.access,
				// The account token replaces key auth; the SDK placeholder must not reach the API.
				Authorization: null,
			},
		};
	},
};
