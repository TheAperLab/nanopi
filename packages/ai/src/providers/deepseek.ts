import { openAICompletionsApi } from "../api/openai-completions.lazy.ts";
import { envApiKeyAuth, lazyOAuth } from "../auth/helpers.ts";
import { loadDeepseekOAuth } from "../auth/oauth/load.ts";
import { createProvider, type Provider } from "../models.ts";
import { DEEPSEEK_MODELS } from "./deepseek.models.ts";

export function deepseekProvider(): Provider<"openai-completions"> {
	return createProvider({
		id: "deepseek",
		name: "DeepSeek",
		baseUrl: "https://api.deepseek.com",
		auth: {
			apiKey: envApiKeyAuth("DeepSeek API key", ["DEEPSEEK_API_KEY"]),
			oauth: lazyOAuth({
				name: "DeepSeek account",
				isSubscription: false,
				loginLabel: "Sign in with DeepSeek",
				load: loadDeepseekOAuth,
			}),
		},
		models: Object.values(DEEPSEEK_MODELS),
		api: openAICompletionsApi(),
	});
}
