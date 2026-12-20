import { strictEqual } from "node:assert";
import type { AuthResult, CredentialInfo } from "@nanopi/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { ModelRegistry } from "../src/core/model-registry.ts";
import {
	formatResetTime,
	formatUsageReport,
	runUsageChecks,
	type UsageCheckContext,
} from "../src/modules/builtin-commands/usage-checks.ts";

const CHATGPT_USAGE_STATUS = "login stored; view usage at https://chatgpt.com/settings/usage";
const DEEPSEEK_BALANCE_URL = "https://platform.deepseek.com/api/v0/users/get_user_summary";
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_ACCOUNT_ID = "codex-account-id";
const CODEX_ACCESS_TOKEN = `header.${Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: CODEX_ACCOUNT_ID } }),
).toString("base64url")}.signature`;

function context(
	auth: Record<string, AuthResult | undefined>,
	responses: Record<string, unknown>,
	stored: readonly CredentialInfo[] = [],
) {
	const modelRegistry = {
		getProviderAuth: vi.fn(async (provider: string) => auth[provider]),
		listCredentials: vi.fn(async () => stored),
	} as unknown as ModelRegistry;
	return {
		modelRegistry,
		now: () => Date.parse("2026-12-03T00:00:00Z"),
		fetch: vi.fn<typeof globalThis.fetch>(async (input) => {
			const url = String(input);
			const payload = responses[url];
			if (payload === undefined) throw new Error(`unexpected URL ${url}`);
			return new Response(JSON.stringify(payload), { status: 200 });
		}),
	} satisfies UsageCheckContext;
}

describe("formatUsageReport", () => {
	it("shows no windows as an explicit error and formats reset times", () => {
		const report = formatUsageReport(
			[
				{ provider: "grok-build", label: "Grok Build", windows: [], error: "not configured" },
				{
					provider: "openai-codex",
					label: "OpenAI Codex",
					windows: [{ label: "5h", usedPercent: 24.6, remainingPercent: 75.4, resetAt: 1796256000 }],
					detail: "plan plus",
				},
			],
			"UTC",
		);
		strictEqual(report.includes("Grok Build: not configured"), true);
		strictEqual(report.includes("OpenAI Codex (plan plus)"), true);
		strictEqual(report.includes("5h: 25% used, resets 2026-12-03 00:00 (GMT+0)"), true);
		strictEqual(formatUsageReport([]), "No quota providers configured");
	});

	it("formats reset times in the given time zone", () => {
		strictEqual(formatResetTime(1796256000, "Asia/Shanghai"), "2026-12-03 08:00 (GMT+8)");
		strictEqual(formatResetTime(1796256000, "UTC"), "2026-12-03 00:00 (GMT+0)");
	});

	it("defaults to the host time zone rather than UTC", () => {
		const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
		strictEqual(formatResetTime(1796256000), formatResetTime(1796256000, host));
		const report = formatUsageReport([
			{ provider: "openai-codex", label: "OpenAI Codex", windows: [{ label: "5h", resetAt: 1796256000 }] },
		]);
		strictEqual(report.includes(`resets ${formatResetTime(1796256000, host)}`), true);
	});
});

describe("runUsageChecks", () => {
	it("reads Grok Build, OpenAI Codex, and Anthropic quota endpoints without model requests", async () => {
		const ctx = context(
			{
				xai: { auth: { apiKey: "xai-token" } },
				openai: { source: "OAuth", auth: { apiKey: "chatgpt-token" } },
				"openai-codex": { source: "OAuth", auth: { apiKey: CODEX_ACCESS_TOKEN } },
				anthropic: { auth: { apiKey: "sk-ant-oat-test" } },
			},
			{
				"https://cli-chat-proxy.grok.com/v1/billing?format=credits": {
					config: {
						planName: "supergrok",
						monthlyLimit: 100,
						used: 20,
						onDemandCap: 50,
						onDemandUsed: 10,
						onDemandEnabled: true,
						currentPeriod: { end: "2026-12-04T00:00:00Z" },
					},
				},
				"https://cli-chat-proxy.grok.com/v1/user?include=subscription": {
					subscriptionTier: "supergrok",
				},
				[CODEX_USAGE_URL]: {
					plan_type: "plus",
					rate_limit: {
						primary_window: { used_percent: 10, reset_after_seconds: 1800 },
						secondary_window: { used_percent: 55, reset_after_seconds: 604800 },
					},
				},
				"https://api.anthropic.com/api/oauth/usage": {
					five_hour: { utilization: 30, resets_at: "2026-12-03T01:00:00Z" },
					seven_day: { utilization: 5, resets_at: "2026-12-10T00:00:00Z" },
				},
			},
		);
		const [grok, chatgpt, codex, anthropic] = await runUsageChecks(ctx);
		expect(formatUsageReport([chatgpt])).toBe("Sign in with ChatGPT: not signed in");
		strictEqual(grok.windows.length, 2);
		strictEqual(grok.windows[0].usedPercent, 20);
		strictEqual(grok.windows[1].usedPercent, 20);
		strictEqual(grok.windows[0].resetAt, 1796342400);
		strictEqual(grok.detail, "plan supergrok, on-demand enabled");
		strictEqual(codex.provider, "openai-codex");
		strictEqual(codex.windows.length, 2);
		strictEqual(codex.detail, "plan plus");
		strictEqual(anthropic.windows[0].resetAt, 1796259600);
		const [, request] = ctx.fetch.mock.calls.find(([url]) => url === CODEX_USAGE_URL) ?? [];
		const headers = new Headers(request?.headers);
		strictEqual(headers.get("Authorization"), `Bearer ${CODEX_ACCESS_TOKEN}`);
		strictEqual(headers.get("ChatGPT-Account-Id"), CODEX_ACCOUNT_ID);
		expect(ctx.modelRegistry.getProviderAuth).not.toHaveBeenCalledWith("openai");
	});

	// PR #73: the ChatGPT settings link and the Codex login hint have independent conditions.
	it.each([
		["no credentials", {}, [], "not signed in"],
		[
			"Sign in with ChatGPT",
			{ openai: { source: "OAuth", auth: { apiKey: "chatgpt-token" } } },
			[{ providerId: "openai", type: "oauth" }],
			CHATGPT_USAGE_STATUS,
		],
		[
			"an OpenAI API key",
			{ openai: { source: "OPENAI_API_KEY", auth: { apiKey: "openai-api-key" } } },
			[{ providerId: "openai", type: "api_key" }],
			"not signed in",
		],
		[
			"a key configured under openai-codex",
			{ "openai-codex": { source: "configured API key", auth: { apiKey: CODEX_ACCESS_TOKEN } } },
			[],
			"not signed in",
		],
	] as const)("does not request Codex usage with %s", async (_title, auth, stored, chatgptStatus) => {
		const ctx = context(auth, {}, stored);
		const [, chatgpt, codex] = await runUsageChecks(ctx);
		strictEqual(codex.windows.length, 0);
		const report = formatUsageReport([chatgpt, codex]);
		expect(report).toBe(
			`Sign in with ChatGPT: ${chatgptStatus}\nOpenAI Codex: not signed in; run nanopi auth login --provider openai-codex`,
		);
		expect(ctx.modelRegistry.getProviderAuth).not.toHaveBeenCalledWith("openai");
		expect(ctx.fetch).not.toHaveBeenCalledWith(CODEX_USAGE_URL, expect.anything());
	});

	it("links to the saved ChatGPT login's Usage settings even when Codex usage is available", async () => {
		const ctx = context(
			{ "openai-codex": { source: "OAuth", auth: { apiKey: CODEX_ACCESS_TOKEN } } },
			{ [CODEX_USAGE_URL]: { rate_limit: { primary_window: { used_percent: 10 } } } },
			[{ providerId: "openai", type: "oauth" }],
		);
		const [, chatgpt, codex] = await runUsageChecks(ctx);
		expect(formatUsageReport([chatgpt, codex])).toBe(
			`Sign in with ChatGPT: ${CHATGPT_USAGE_STATUS}\nOpenAI Codex\n  5h: 10% used`,
		);
	});

	it("does not request Codex usage without a Codex account ID", async () => {
		const ctx = context({ "openai-codex": { source: "OAuth", auth: { apiKey: "header.e30.signature" } } }, {});
		const [, , codex] = await runUsageChecks(ctx);
		strictEqual(codex.windows.length, 0);
		expect(codex.error).toContain("no ChatGPT account ID");
		expect(ctx.fetch).not.toHaveBeenCalledWith(CODEX_USAGE_URL, expect.anything());
	});

	it("reads DeepSeek account balances without treating them as quota windows", async () => {
		const ctx = context(
			{ deepseek: { auth: { headers: { "x-dsh-auth-token": "dsh_account_token" } } } },
			{
				[DEEPSEEK_BALANCE_URL]: {
					code: 0,
					data: {
						biz_code: 0,
						biz_data: {
							normal_wallets: [
								{ currency: "CNY", balance: "12.34" },
								{ currency: "USD", balance: "0E-16" },
							],
							bonus_wallets: [{ currency: "CNY", balance: "5.0000000000000000" }],
						},
					},
				},
			},
		);
		const results = await runUsageChecks(ctx);
		const deepseek = results.find((result) => result.provider === "deepseek")!;
		strictEqual(deepseek.windows.length, 0);
		expect(deepseek.error).toBeUndefined();
		expect(deepseek.detail).toContain("balance: CNY 12.34, USD 0E-16");
		expect(deepseek.detail).toContain("bonus: CNY 5.0000000000000000");
		expect(formatUsageReport([deepseek])).toContain("DeepSeek: balance:");
		const [, request] = ctx.fetch.mock.calls.find(([url]) => url === DEEPSEEK_BALANCE_URL) ?? [];
		const headers = new Headers(request?.headers);
		strictEqual(headers.get("x-dsh-auth-token"), "dsh_account_token");
		expect(headers.get("x-client-version")).toBeTruthy();
	});

	it("treats a missing DeepSeek biz_code as success, matching the login protocol", async () => {
		const ctx = context(
			{ deepseek: { auth: { headers: { "x-dsh-auth-token": "dsh_account_token" } } } },
			{
				[DEEPSEEK_BALANCE_URL]: {
					code: 0,
					data: { biz_data: { normal_wallets: [{ currency: "CNY", balance: "8.00" }] } },
				},
			},
		);
		const results = await runUsageChecks(ctx);
		const deepseek = results.find((result) => result.provider === "deepseek")!;
		expect(deepseek.error).toBeUndefined();
		expect(deepseek.detail).toContain("balance: CNY 8.00");
	});

	it("reports a missing DeepSeek account token without calling the balance endpoint", async () => {
		const ctx = context({}, {});
		const results = await runUsageChecks(ctx);
		const deepseek = results.find((result) => result.provider === "deepseek")!;
		strictEqual(deepseek.windows.length, 0);
		expect(deepseek.error).toBe("not configured");
		expect(ctx.fetch).not.toHaveBeenCalledWith(DEEPSEEK_BALANCE_URL, expect.anything());
	});

	it("reports an expired DeepSeek account token as a sign-in error", async () => {
		const ctx = context(
			{ deepseek: { auth: { headers: { "x-dsh-auth-token": "dsh_account_token" } } } },
			{ [DEEPSEEK_BALANCE_URL]: { code: 0, data: { biz_code: 40003, biz_data: null } } },
		);
		const results = await runUsageChecks(ctx);
		const deepseek = results.find((result) => result.provider === "deepseek")!;
		expect(deepseek.error).toContain("sign in again");
	});

	it("reads Devin CLI consumed percentages from the quota endpoint", async () => {
		const ctx = context(
			{ devin: { auth: { apiKey: "windsurf-token" } } },
			{
				"https://app.devin.ai/api/users/current-membership": { org: { org_id: "org-demo" } },
				"https://app.devin.ai/api/org-demo/billing/quota/usage": {
					daily_percentage: 25,
					weekly_percentage: 60,
					daily_reset_at: "2026-12-04T00:00:00Z",
					weekly_reset_at: "2026-12-10T00:00:00Z",
				},
				"https://app.devin.ai/api/org-demo/billing/status": { plan_slug: "devin-pro" },
			},
		);
		const results = await runUsageChecks(ctx);
		const devin = results.find((result) => result.provider === "devin")!;
		strictEqual(devin.windows.length, 2);
		strictEqual(devin.windows[0].usedPercent, 25);
		strictEqual(devin.windows[1].usedPercent, 60);
		strictEqual(devin.detail, "plan devin-pro");
	});
});
