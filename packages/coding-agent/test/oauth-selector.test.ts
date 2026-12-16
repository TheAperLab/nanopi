import { collapseOpenAILoginProviders, openAILoginDisplay } from "@nanopi/pi-ai/providers/openai-auth-group";
import { setKeybindings } from "@nanopi/pi-tui";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { OAuthSelectorComponent } from "../src/modes/interactive/components/oauth-selector.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("OAuthSelectorComponent", () => {
	beforeAll(() => {
		initTheme();
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	it("projects provider-owned auth options without provider-specific filtering", () => {
		const getLoginProviderOptions = (
			InteractiveMode as unknown as {
				prototype: {
					getLoginProviderOptions(
						this: object,
						authType?: "oauth" | "api_key",
					): Array<{ id: string; name: string; authType: string; method?: { name: string; login?: unknown } }>;
				};
			}
		).prototype.getLoginProviderOptions;
		const providers = [
			{
				id: "anthropic",
				name: "Anthropic",
				auth: {
					oauth: { name: "Anthropic (Claude Pro/Max)", login: async () => ({}) },
					apiKey: { name: "Anthropic API key", login: async () => ({}) },
				},
			},
			{
				id: "google-vertex",
				name: "Google Vertex AI",
				auth: { apiKey: { name: "Google Cloud credentials" } },
			},
		];
		const fakeThis = {
			session: {
				modelRuntime: {
					getProviders: () => providers,
					getProviderAuthStatus: () => ({ configured: false }),
					isUsingOAuth: () => false,
				},
			},
		};

		const apiKeyOptions = getLoginProviderOptions.call(fakeThis, "api_key");
		expect(apiKeyOptions).toMatchObject([
			{
				id: "anthropic",
				name: "Anthropic",
				authType: "api_key",
				method: { name: "Anthropic API key" },
			},
			{
				id: "google-vertex",
				name: "Google Vertex AI",
				authType: "api_key",
				method: { name: "Google Cloud credentials" },
			},
		]);
		expect(getLoginProviderOptions.call(fakeThis, "oauth")).toMatchObject([
			{ id: "anthropic", name: "Anthropic", authType: "oauth" },
		]);
	});

	it("collapses the OpenAI login options to one ChatGPT sign-in row", () => {
		const providers = [
			{ id: "openai", name: "OpenAI", authType: "oauth" as const, loginLabel: "Sign in with ChatGPT" },
			{ id: "openai-codex", name: "OpenAI Codex (legacy)", authType: "oauth" as const },
		];
		const preferred = providers.find((provider) => provider.id === "openai");
		const getId = (provider: (typeof providers)[number]) => provider.id;
		expect(collapseOpenAILoginProviders(providers, getId, preferred && openAILoginDisplay(preferred))).toEqual([
			{ id: "openai", name: "OpenAI", authType: "oauth", loginLabel: "Sign in with ChatGPT" },
		]);
		expect(collapseOpenAILoginProviders(providers, getId, undefined)).toEqual([providers[0]]);
		expect(
			collapseOpenAILoginProviders([providers[1]], getId, providers[1] && openAILoginDisplay(providers[1])),
		).toEqual([providers[1]]);
	});

	it("selects the best fuzzy match after moving then searching", () => {
		const selected: string[] = [];
		const selector = new OAuthSelectorComponent(
			"login",
			[
				{ id: "openai", name: "OpenAI", authType: "api_key" },
				{ id: "anthropic", name: "Anthropic", authType: "api_key" },
			],
			(id) => selected.push(id),
			() => {},
		);

		selector.handleInput("\x1b[B");
		for (const character of "openai") selector.handleInput(character);
		selector.handleInput("\r");

		expect(selected).toEqual(["openai"]);
	});

	it("keeps the selected row while the search query is unchanged", () => {
		const selected: string[] = [];
		const selector = new OAuthSelectorComponent(
			"login",
			[
				{ id: "openai", name: "OpenAI", authType: "api_key" },
				{ id: "anthropic", name: "Anthropic", authType: "api_key" },
				{ id: "google", name: "Google", authType: "api_key" },
			],
			(id) => selected.push(id),
			() => {},
		);

		for (const character of "o") selector.handleInput(character);
		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[D");
		selector.handleInput("\r");

		expect(selected).toEqual(["google"]);
	});

	it("renders an option without compiled auth status as not configured", () => {
		const selector = new OAuthSelectorComponent(
			"login",
			[{ id: "google", name: "Google", authType: "api_key", status: undefined }],
			() => {},
			() => {},
		);

		const output = stripAnsi(selector.render(120).join("\n"));
		expect(output).toContain("not configured");
		expect(output).not.toContain("✓ configured");
	});

	it("shows OAuth auth distinctly in the API key selector", () => {
		const selector = new OAuthSelectorComponent(
			"login",
			[{ id: "anthropic", name: "Anthropic", authType: "api_key", status: { type: "oauth", source: "OAuth" } }],
			() => {},
			() => {},
		);

		const output = stripAnsi(selector.render(120).join("\n"));
		expect(output).toContain("subscription configured");
	});

	it("shows environment API key auth as configured", () => {
		const selector = new OAuthSelectorComponent(
			"login",
			[{ id: "openai", name: "OpenAI", authType: "api_key", status: { type: "api_key", source: "OPENAI_API_KEY" } }],
			() => {},
			() => {},
		);

		const output = stripAnsi(selector.render(120).join("\n"));
		expect(output).toContain("✓ env: OPENAI_API_KEY");
		expect(output).not.toContain("not configured");
	});

	it("shows models.json API key auth as configured", () => {
		const selector = new OAuthSelectorComponent(
			"login",
			[
				{
					id: "local-proxy",
					name: "local-proxy",
					authType: "api_key",
					status: { type: "api_key", source: "key in models.json" },
				},
			],
			() => {},
			() => {},
		);

		expect(stripAnsi(selector.render(120).join("\n"))).toContain("✓ key in models.json");
	});

	it("shows models.json command auth as configured", () => {
		const selector = new OAuthSelectorComponent(
			"login",
			[
				{
					id: "op-proxy",
					name: "op-proxy",
					authType: "api_key",
					status: { type: "api_key", source: "command in models.json" },
				},
			],
			() => {},
			() => {},
		);

		expect(stripAnsi(selector.render(120).join("\n"))).toContain("✓ command in models.json");
	});
});
