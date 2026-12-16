/**
 * Display-only grouping for the two official OpenAI sign-in flows. Their
 * protocols and stored credentials stay separate; only the login selectors
 * present one choice.
 */

/** Provider ids whose OAuth login is one of the two OpenAI flows. */
const OPENAI_LOGIN_PROVIDER_IDS = new Set(["openai", "openai-codex"]);

/**
 * Whether the provider participates in the collapsed OpenAI login group.
 * Only OAuth rows are grouped; `openai` API-key login stays on its own.
 */
export function isOpenAILoginProvider(providerId: string, authType: "oauth" | "api_key"): boolean {
	return authType === "oauth" && OPENAI_LOGIN_PROVIDER_IDS.has(providerId);
}

/** Provider ids that can log in with a Sign in with ChatGPT flow. */
const CHATGPT_LOGIN_PROVIDER_IDS = new Set(["openai"]);

/**
 * Display name and button label for the collapsed OpenAI login row. The
 * preferred row keeps its real id so the existing login/logout plumbing works
 * unchanged; only its display text changes.
 */
export function openAILoginDisplay<T extends { id: string; name: string; loginLabel?: string }>(provider: T): T {
	if (!CHATGPT_LOGIN_PROVIDER_IDS.has(provider.id)) return provider;
	return { ...provider, name: "OpenAI", loginLabel: "Sign in with ChatGPT" };
}

/**
 * Replace both OpenAI OAuth rows with one row that opens the ChatGPT sign-in.
 * Other rows keep their order; the replacement sits where the first OpenAI row
 * was. Callers must only use this on login lists — logout still needs one row
 * per stored credential.
 */
export function collapseOpenAILoginProviders<T>(
	providers: readonly T[],
	getId: (provider: T) => string,
	preferred: T | undefined,
): T[] {
	const collapsed: T[] = [];
	let inserted = false;
	for (const provider of providers) {
		if (getId(provider) !== "openai" && getId(provider) !== "openai-codex") {
			collapsed.push(provider);
			continue;
		}
		if (inserted) continue;
		if (preferred && getId(preferred) === "openai") {
			collapsed.push(preferred);
		} else {
			collapsed.push(provider);
		}
		inserted = true;
	}
	return collapsed;
}
