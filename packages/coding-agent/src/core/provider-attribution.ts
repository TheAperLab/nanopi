import type { Api, Model, ProviderHeaders } from "@nanopi/pi-ai";
import { matchesHostname } from "@nanopi/pi-ai/utils/endpoint";
import type { SettingsManager } from "./settings-manager.ts";

const OPENROUTER_HOST = "openrouter.ai";
const NVIDIA_NIM_HOST = "integrate.api.nvidia.com";
const CLOUDFLARE_API_HOST = "api.cloudflare.com";
const CLOUDFLARE_AI_GATEWAY_HOST = "gateway.ai.cloudflare.com";

function isOpenRouterModel(model: Model<Api>): boolean {
	return model.provider === "openrouter" || matchesHostname(model.baseUrl, OPENROUTER_HOST);
}

function isNvidiaNimModel(model: Model<Api>): boolean {
	return model.provider === "nvidia" || matchesHostname(model.baseUrl, NVIDIA_NIM_HOST);
}

function isCloudflareModel(model: Model<Api>): boolean {
	return (
		model.provider === "cloudflare-workers-ai" ||
		model.provider === "cloudflare-ai-gateway" ||
		matchesHostname(model.baseUrl, CLOUDFLARE_API_HOST) ||
		matchesHostname(model.baseUrl, CLOUDFLARE_AI_GATEWAY_HOST)
	);
}

function getDefaultAttributionHeaders(model: Model<Api>): Record<string, string> | undefined {
	if (isOpenRouterModel(model)) {
		return {
			"HTTP-Referer": "https://github.com/NekoSekaiMoe/nanopi",
			"X-OpenRouter-Title": "nanopi",
			"X-OpenRouter-Categories": "cli-agent",
		};
	}

	if (isNvidiaNimModel(model)) {
		return {
			"X-BILLING-INVOKE-ORIGIN": "nanopi",
		};
	}

	if (isCloudflareModel(model)) {
		return {
			"User-Agent": "pi-coding-agent",
		};
	}

	return undefined;
}

/**
 * Headers every request to `model` carries. Headers the caller supplies are merged on top,
 * per request. An installation that turned attribution off sends none.
 */
export function getProviderAttributionHeaders(
	model: Model<Api>,
	settingsManager: SettingsManager,
): ProviderHeaders | undefined {
	if (!settingsManager.getEnableProviderAttribution()) return undefined;
	const merged: ProviderHeaders = getDefaultAttributionHeaders(model) ?? {};
	return Object.keys(merged).length > 0 ? merged : undefined;
}

export function mergeProviderAttributionHeaders(
	model: Model<Api> | undefined,
	settingsManager: SettingsManager,
	...headerSources: Array<ProviderHeaders | undefined>
): ProviderHeaders | undefined {
	const merged: ProviderHeaders = model ? { ...getProviderAttributionHeaders(model, settingsManager) } : {};

	for (const headers of headerSources) {
		if (headers) {
			Object.assign(merged, headers);
		}
	}

	return Object.keys(merged).length > 0 ? merged : undefined;
}
