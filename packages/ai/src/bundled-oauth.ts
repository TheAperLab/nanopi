import { anthropicOAuth } from "./auth/oauth/anthropic.ts";
import { antigravityOAuth } from "./auth/oauth/antigravity.ts";
import { deepseekOAuth } from "./auth/oauth/deepseek.ts";
import { devinOAuth } from "./auth/oauth/devin.ts";
import { kimiCodingOAuth } from "./auth/oauth/kimi-coding.ts";
import { kiroOAuth } from "./auth/oauth/kiro.ts";
import { registerBundledOAuthFlowLoaders } from "./auth/oauth/load.ts";
import { metaOAuth } from "./auth/oauth/meta.ts";
import { openaiChatGPTOAuth } from "./auth/oauth/openai-chatgpt.ts";
import { openaiCodexOAuth } from "./auth/oauth/openai-codex.ts";
import { openRouterOAuth } from "./auth/oauth/openrouter.ts";
import { xaiOAuth } from "./auth/oauth/xai.ts";

/** Register OAuth flows statically embedded in standalone single-file bundles. */
export function registerBundledOAuthFlows(): void {
	registerBundledOAuthFlowLoaders({
		anthropic: () => anthropicOAuth,
		antigravity: () => antigravityOAuth,
		deepseek: () => deepseekOAuth,
		devin: () => devinOAuth,
		openaiCodex: () => openaiCodexOAuth,
		openaiChatGPT: () => openaiChatGPTOAuth,
		openrouter: () => openRouterOAuth,
		kimiCoding: () => kimiCodingOAuth,
		kiro: () => kiroOAuth,
		meta: () => metaOAuth,
		xai: () => xaiOAuth,
	});
}
