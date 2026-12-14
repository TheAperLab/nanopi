import type { OAuthAuth, ProviderAuthInteraction } from "../types.ts";

type GitHubCopilotOAuth = OAuthAuth & {
	loginUser(interaction: Pick<ProviderAuthInteraction, "signal" | "notify">): Promise<string>;
};

// Injected by the bundle/single-file build scripts from buildconfig.json
// flavors. Absent in source checkouts and npm installs (every flow present).
declare const NANOPI_BUILD_COMPONENTS: Record<string, boolean> | undefined;

function isOAuthFlowBundled(flow: string): boolean {
	return typeof NANOPI_BUILD_COMPONENTS === "undefined" || NANOPI_BUILD_COMPONENTS[`oauth/${flow}`] !== false;
}

/**
 * Loads an OAuth flow module through a variable specifier so bundlers cannot
 * follow the import into Node-only flow code (`node:http` callback servers,
 * `node:crypto` PKCE). The `.ts`/`.js` rewrite keeps the trick working from
 * both source and built output.
 */
const importOAuthModule = (specifier: string): Promise<unknown> => {
	const flow = specifier.slice(2).replace(/\.ts$/, "");
	if (!isOAuthFlowBundled(flow)) {
		throw new Error(`OAuth flow "${flow}" is not included in this build`);
	}
	const runtimeSpecifier = import.meta.url.endsWith(".js") ? specifier.replace(/\.ts$/, ".js") : specifier;
	return import(runtimeSpecifier);
};

type OAuthFlowLoaders = {
	anthropic: () => OAuthAuth | Promise<OAuthAuth>;
	devin: () => OAuthAuth | Promise<OAuthAuth>;
	antigravity: () => OAuthAuth | Promise<OAuthAuth>;
	openaiCodex: () => OAuthAuth | Promise<OAuthAuth>;
	openaiChatGPT: () => OAuthAuth | Promise<OAuthAuth>;
	githubCopilot: () => GitHubCopilotOAuth | Promise<GitHubCopilotOAuth>;
	openrouter: () => OAuthAuth | Promise<OAuthAuth>;
	kimiCoding: () => OAuthAuth | Promise<OAuthAuth>;
	kiro: () => OAuthAuth | Promise<OAuthAuth>;
	meta: () => OAuthAuth | Promise<OAuthAuth>;
	xai: () => OAuthAuth | Promise<OAuthAuth>;
};

let bundledLoaders: OAuthFlowLoaders | undefined;

/** Registers statically bundled OAuth flows for standalone single-file bundles. */
export function registerBundledOAuthFlowLoaders(loaders: OAuthFlowLoaders): void {
	bundledLoaders = loaders;
}

export const loadAnthropicOAuth = async (): Promise<OAuthAuth> => {
	if (bundledLoaders) return bundledLoaders.anthropic();
	return ((await importOAuthModule("./anthropic.ts")) as { anthropicOAuth: OAuthAuth }).anthropicOAuth;
};

export const loadDevinOAuth = async (): Promise<OAuthAuth> => {
	if (bundledLoaders) return bundledLoaders.devin();
	return ((await importOAuthModule("./devin.ts")) as { devinOAuth: OAuthAuth }).devinOAuth;
};

export const loadAntigravityOAuth = async (): Promise<OAuthAuth> => {
	if (bundledLoaders) return bundledLoaders.antigravity();
	return ((await importOAuthModule("./antigravity.ts")) as { antigravityOAuth: OAuthAuth }).antigravityOAuth;
};

export const loadOpenAICodexOAuth = async (): Promise<OAuthAuth> => {
	if (bundledLoaders) return bundledLoaders.openaiCodex();
	return ((await importOAuthModule("./openai-codex.ts")) as { openaiCodexOAuth: OAuthAuth }).openaiCodexOAuth;
};

export const loadOpenAIChatGPTOAuth = async (): Promise<OAuthAuth> => {
	if (bundledLoaders) return bundledLoaders.openaiChatGPT();
	return ((await importOAuthModule("./openai-chatgpt.ts")) as { openaiChatGPTOAuth: OAuthAuth }).openaiChatGPTOAuth;
};

export const loadGitHubCopilotOAuth = async (): Promise<GitHubCopilotOAuth> => {
	if (bundledLoaders) return bundledLoaders.githubCopilot();
	return ((await importOAuthModule("./github-copilot.ts")) as { githubCopilotOAuth: GitHubCopilotOAuth })
		.githubCopilotOAuth;
};

export const loadOpenRouterOAuth = async (): Promise<OAuthAuth> => {
	if (bundledLoaders) return bundledLoaders.openrouter();
	return ((await importOAuthModule("./openrouter.ts")) as { openRouterOAuth: OAuthAuth }).openRouterOAuth;
};

export const loadKimiCodingOAuth = async (): Promise<OAuthAuth> => {
	if (bundledLoaders) return bundledLoaders.kimiCoding();
	return ((await importOAuthModule("./kimi-coding.ts")) as { kimiCodingOAuth: OAuthAuth }).kimiCodingOAuth;
};

export const loadKiroOAuth = async (): Promise<OAuthAuth> => {
	if (bundledLoaders) return bundledLoaders.kiro();
	return ((await importOAuthModule("./kiro.ts")) as { kiroOAuth: OAuthAuth }).kiroOAuth;
};

export const loadMetaOAuth = async (): Promise<OAuthAuth> => {
	if (bundledLoaders) return bundledLoaders.meta();
	return ((await importOAuthModule("./meta.ts")) as { metaOAuth: OAuthAuth }).metaOAuth;
};

export const loadXaiOAuth = async (): Promise<OAuthAuth> => {
	if (bundledLoaders) return bundledLoaders.xai();
	return ((await importOAuthModule("./xai.ts")) as { xaiOAuth: OAuthAuth }).xaiOAuth;
};
