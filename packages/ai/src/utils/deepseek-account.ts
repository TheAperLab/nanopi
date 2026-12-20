/** Shared DeepSeek Platform account headers and origin, used by login and balance queries. */

import { getProviderEnvValue } from "./provider-env.ts";

const DEFAULT_PLATFORM_ORIGIN = "https://platform.deepseek.com";
/** Header carrying the account token on every request the token authenticates. */
export const DEEPSEEK_ACCOUNT_TOKEN_HEADER = "x-dsh-auth-token";

export function getDeepseekPlatformOrigin(): string {
	return (getProviderEnvValue("DEEPSEEK_PLATFORM_ORIGIN") || DEFAULT_PLATFORM_ORIGIN).replace(/\/+$/, "");
}

export function wireDeepseekLocale(): "zh_CN" | "en_US" {
	const value = getProviderEnvValue("LC_ALL") || getProviderEnvValue("LANG") || "";
	return value.toLowerCase().startsWith("zh") ? "zh_CN" : "en_US";
}

/** Client identity headers expected by the Platform on account requests. */
export function deepseekClientHeaders(): Record<string, string> {
	return {
		"x-client-platform": "web",
		"x-client-bundle-id": "",
		"x-client-locale": wireDeepseekLocale(),
		"x-client-timezone-offset": String(-new Date().getTimezoneOffset() * 60),
	};
}

/** Headers for an authenticated account query such as the wallet summary. */
export function deepseekAccountHeaders(token: string): Record<string, string> {
	return {
		...deepseekClientHeaders(),
		"x-client-version": getProviderEnvValue("DEEPSEEK_CLIENT_VERSION") || "nanopi",
		Accept: "application/json",
		[DEEPSEEK_ACCOUNT_TOKEN_HEADER]: token,
	};
}
