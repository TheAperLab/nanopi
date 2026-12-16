const AUTH_CLAIM = "https://api.openai.com/auth";

/** Read the account id from a resolved Codex access token for ChatGPT backend requests. */
export function getOpenAICodexAccountId(token: string): string | undefined {
	const parts = token.split(".");
	if (parts.length !== 3 || !parts[1]) return undefined;
	try {
		const payload: { [AUTH_CLAIM]?: { chatgpt_account_id?: unknown } } | null = JSON.parse(
			atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")),
		);
		const accountId = payload?.[AUTH_CLAIM]?.chatgpt_account_id;
		return typeof accountId === "string" ? accountId.trim() || undefined : undefined;
	} catch {
		return undefined;
	}
}
