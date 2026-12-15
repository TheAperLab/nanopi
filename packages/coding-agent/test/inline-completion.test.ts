import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	completeInline,
	parseCompletionStream,
	resetCompletionCaches,
	trimPrompt,
	trimSuggestion,
} from "../src/core/inline-completion.ts";

// Issue #1105: the VS Code extension asks the webui for editor inline
// completion. `completeInline` is the backend behind `POST /completions`: it
// talks GitHub Copilot's fill-in-the-middle engine (GitHub user token exchanged
// for a short-lived Copilot token), a configured FIM model through the model
// runtime, or — the `auto` default — any provider the user signed in to with
// OAuth, through one chat turn.

function modelOf(provider: string, id: string, outputCost: number, inputCost: number) {
	return {
		id,
		name: id,
		api: "anthropic-messages" as const,
		provider,
		baseUrl: "https://api.example.com",
		reasoning: false,
		input: ["text" as const],
		cost: { input: inputCost, output: outputCost, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 4096,
	};
}

const mocks = vi.hoisted(() => ({ gh: vi.fn() }));
vi.mock("node:child_process", () => ({
	execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: mocks.gh }),
}));
vi.mock("../src/core/auth-storage.ts", () => ({ readStoredCredential: () => undefined }));

function sse(chunks: string[]): string {
	return `${chunks.map((text) => `data: ${JSON.stringify({ choices: [{ text }] })}\n\n`).join("")}data: [DONE]\n\n`;
}

function sseResponse(chunks: string[]): Response {
	return new Response(sse(chunks), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

const noModelRuntime = {
	getModel: () => undefined,
	getAuth: async () => undefined,
	completeSimple: async () => {
		throw new Error("completeSimple is not available in this test");
	},
	listCredentials: async () => [],
	getAvailableSnapshot: () => [],
	getModels: () => [],
};

describe("prompt and suggestion trimming", () => {
	it("keeps the tail of the prefix and the head of the suffix", () => {
		const { prefix, suffix } = trimPrompt(`${"a".repeat(10_000)}tail`, `${"b".repeat(5_000)}head`);
		expect(prefix.endsWith("tail")).toBe(true);
		expect(prefix.length).toBeLessThanOrEqual(6_000);
		expect(suffix.startsWith("b")).toBe(true);
		expect(suffix.length).toBeLessThanOrEqual(1_500);
	});

	it("drops a suggestion that repeats the line after the cursor", () => {
		expect(trimSuggestion("return a + b;\n  return a + b;", "  return a + b;\n}")).toBe("return a + b;");
		expect(trimSuggestion("  const x = 1;\n", "")).toBe("  const x = 1;");
	});

	// A chat model asked for the middle of a file sometimes wraps the code in a
	// fence; accepting that would paste the backticks into the file.
	it("strips a markdown fence a chat model wrapped its answer in", () => {
		expect(trimSuggestion("```ts\nreturn a + b;\n```", "\n}")).toBe("return a + b;");
		expect(trimSuggestion("```\nreturn a + b;\n```", "")).toBe("return a + b;");
	});

	it("parses an SSE completion stream and a non-stream body", () => {
		expect(parseCompletionStream(sse(["foo(", "bar)"]))).toBe("foo(bar)");
		expect(parseCompletionStream("data: not-json\n\n")).toBe("");
	});
});

describe("completeInline", () => {
	const originalToken = process.env.GH_TOKEN;

	beforeEach(() => {
		// The "no GitHub sign-in" cases below must hold on a machine that is
		// signed in: `gh` is mocked to fail and `.netrc` points nowhere, so only
		// the environment variables each case clears can supply a token.
		mocks.gh.mockRejectedValue(new Error("gh is not installed"));
		vi.stubEnv("NETRC", "/invalid-netrc-path-for-test");
	});

	afterEach(() => {
		resetCompletionCaches();
		vi.unstubAllGlobals();
		if (originalToken === undefined) delete process.env.GH_TOKEN;
		else process.env.GH_TOKEN = originalToken;
	});

	it("exchanges a GitHub token for a Copilot token and asks the FIM engine", async () => {
		process.env.GH_TOKEN = "gho_test_token";
		const fetch = vi.fn(async (url: string | URL) => {
			const href = String(url);
			if (href.startsWith("https://api.github.com/copilot_internal/v2/token")) {
				return Response.json({ token: "copilot-session-token", expires_at: Math.floor(Date.now() / 1000) + 1800 });
			}
			return sseResponse(["return a + b;"]);
		});
		vi.stubGlobal("fetch", fetch);

		const result = await completeInline(
			{ prefix: "function add(a: number, b: number) {\n  ", suffix: "\n}" },
			{
				modelRuntime: noModelRuntime,
				settings: { model: "github-copilot" },
				fetch: fetch as typeof globalThis.fetch,
			},
		);

		expect(result.source).toBe("github-copilot");
		expect(result.text).toBe("return a + b;");
		const [completionsUrl, init] = fetch.mock.calls[1] as unknown as [string, RequestInit];
		expect(completionsUrl).toBe("https://copilot-proxy.githubusercontent.com/v1/engines/gpt-4o-copilot/completions");
		const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
		expect(sent.prompt).toBe("function add(a: number, b: number) {\n  ");
		expect(sent.suffix).toBe("\n}");
		expect(sent.stream).toBe(true);
		expect(new Headers(init.headers).get("authorization")).toBe("Bearer copilot-session-token");
	});

	it("calls a configured FIM model through the model runtime with its resolved auth", async () => {
		const fetch = vi.fn(async () => sseResponse(["  return a * b;"]));
		const modelRuntime = {
			getModel: (provider: string, id: string) =>
				provider === "deepseek" && id === "deepseek-v4-pro"
					? {
							id,
							name: id,
							api: "openai-completions" as const,
							provider,
							baseUrl: "https://api.deepseek.com",
							reasoning: false,
							input: ["text" as const],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128_000,
							maxTokens: 4096,
						}
					: undefined,
			getAuth: async () => ({ auth: { apiKey: "sk-test" } }),
		};

		const result = await completeInline(
			{ prefix: "function mul(a, b) {", suffix: "\n}" },
			{
				modelRuntime: modelRuntime as never,
				settings: { model: "deepseek/deepseek-v4-pro", baseUrl: "https://api.deepseek.com/beta", maxTokens: 64 },
				fetch: fetch as unknown as typeof globalThis.fetch,
			},
		);

		expect(result.source).toBe("deepseek/deepseek-v4-pro");
		expect(result.text).toBe("  return a * b;");
		const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://api.deepseek.com/beta/completions");
		const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
		expect(sent.model).toBe("deepseek-v4-pro");
		expect(sent.max_tokens).toBe(64);
		expect(new Headers(init.headers).get("authorization")).toBe("Bearer sk-test");
	});

	// PR #1113 review: `max_tokens` used to be clamped by the default (256), so a
	// `completion.maxTokens` above the default passed schema validation and was
	// silently sent as 256.
	it("sends completion.maxTokens above the default unchanged", async () => {
		const fetch = vi.fn(async () => sseResponse(["  return a;"]));
		const model = {
			id: "deepseek-v4-pro",
			name: "DeepSeek V4 Pro",
			api: "openai-completions" as const,
			provider: "deepseek",
			baseUrl: "https://api.deepseek.com",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		};
		const modelRuntime = {
			getModel: (provider: string, id: string) => (provider === "deepseek" && id === model.id ? model : undefined),
			getAuth: async () => ({ auth: { apiKey: "sk-test" } }),
		};
		await completeInline(
			{ prefix: "a", suffix: "" },
			{
				modelRuntime: modelRuntime as never,
				settings: { model: "deepseek/deepseek-v4-pro", baseUrl: "https://api.deepseek.com/beta", maxTokens: 512 },
				fetch: fetch as unknown as typeof globalThis.fetch,
			},
		);
		const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
		expect(sent.max_tokens).toBe(512);
	});

	it("sends OAuth header auth as-is and never a placeholder bearer token", async () => {
		const fetch = vi.fn(async () => sseResponse(["  return a;"]));
		const model = {
			id: "deepseek-v4-pro",
			name: "DeepSeek V4 Pro",
			api: "openai-completions" as const,
			provider: "deepseek",
			baseUrl: "https://api.deepseek.com",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		};
		// The DeepSeek account flow returns an account token header and suppresses
		// the SDK's Authorization placeholder with `null`.
		const modelRuntime = {
			getModel: (provider: string, id: string) => (provider === "deepseek" && id === model.id ? model : undefined),
			getAuth: async () => ({
				auth: { headers: { "x-dsh-auth-token": "account-token", Authorization: null } },
			}),
		};

		await completeInline(
			{ prefix: "const a = 1;", suffix: "" },
			{
				modelRuntime: modelRuntime as never,
				settings: { model: "deepseek/deepseek-v4-pro", baseUrl: "https://api.deepseek.com/beta" },
				fetch: fetch as unknown as typeof globalThis.fetch,
			},
		);

		const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		const headers = new Headers(init.headers);
		expect(headers.get("x-dsh-auth-token")).toBe("account-token");
		expect(headers.get("authorization")).toBeNull();
	});

	it("does not add a bearer key when the credential suppressed Authorization", async () => {
		const fetch = vi.fn(async () => sseResponse(["x"]));
		const model = {
			id: "m",
			name: "m",
			api: "openai-completions" as const,
			provider: "deepseek",
			baseUrl: "https://api.deepseek.com",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		};
		const modelRuntime = {
			getModel: () => model,
			getAuth: async () => ({ auth: { apiKey: "placeholder", headers: { Authorization: null } } }),
		};
		await completeInline(
			{ prefix: "x", suffix: "" },
			{ modelRuntime: modelRuntime as never, settings: { model: "deepseek/m" }, fetch: fetch as never },
		);
		const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(new Headers(init.headers).get("authorization")).toBeNull();
	});

	it("reports a missing source instead of sending a request", async () => {
		delete process.env.GH_TOKEN;
		vi.stubEnv("GH_TOKEN", "");
		vi.stubEnv("GITHUB_TOKEN", "");
		vi.stubEnv("COPILOT_GITHUB_TOKEN", "");
		const fetch = vi.fn();
		await expect(
			completeInline(
				{ prefix: "a", suffix: "" },
				{ modelRuntime: noModelRuntime, settings: { model: "deepseek/nope" }, fetch: fetch as never },
			),
		).rejects.toThrow(/not available/);
		expect(fetch).not.toHaveBeenCalled();
	});

	// PR #1113 review: covers only the explicit `github-copilot` source. The
	// default is `auto`, which falls back to the OAuth providers and reports
	// "No OAuth sign-in for inline completion…" when none is signed in (see the
	// api_key-only case below); `getCompletionSettings()` filling the default in
	// is why the message has to be picked by source kind instead of by whether
	// the setting is truthy.
	it("reports the missing GitHub sign-in for the explicit Copilot source, not a missing model", async () => {
		delete process.env.GH_TOKEN;
		vi.stubEnv("GH_TOKEN", "");
		vi.stubEnv("GITHUB_TOKEN", "");
		vi.stubEnv("COPILOT_GITHUB_TOKEN", "");
		const fetch = vi.fn();
		await expect(
			completeInline(
				{ prefix: "a", suffix: "" },
				{ modelRuntime: noModelRuntime, settings: { model: "github-copilot" }, fetch: fetch as never },
			),
		).rejects.toThrow(/No GitHub sign-in/);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("asks the first OAuth provider's cheapest model in one chat turn", async () => {
		delete process.env.GH_TOKEN;
		vi.stubEnv("GH_TOKEN", "");
		vi.stubEnv("GITHUB_TOKEN", "");
		vi.stubEnv("COPILOT_GITHUB_TOKEN", "");
		const messages: Array<Record<string, unknown>> = [];
		const models = [
			{ ...modelOf("anthropic", "claude-opus-5-5", 25, 5) },
			{ ...modelOf("anthropic", "claude-haiku-4-5", 5, 1) },
		];
		const modelRuntime = {
			...noModelRuntime,
			listCredentials: async () => [{ providerId: "anthropic", type: "oauth" as const }],
			getAvailableSnapshot: () => models,
			completeSimple: async (
				_model: unknown,
				context: { messages: Array<{ content: string }> },
				options: unknown,
			) => {
				messages.push({ context, options } as Record<string, unknown>);
				return {
					role: "assistant",
					content: [{ type: "text", text: "return a + b;" }],
					stopReason: "stop",
				};
			},
		};
		const result = await completeInline(
			{ prefix: "function add(a, b) {\n  ", suffix: "\n}" },
			{ modelRuntime: modelRuntime as never, settings: { model: "auto" }, fetch: vi.fn() as never },
		);

		expect(result.source).toBe("anthropic/claude-haiku-4-5");
		expect(result.text).toBe("return a + b;");
		const userTurn = (messages[0] as { context: { messages: Array<{ content: string }> } }).context.messages[0];
		expect(userTurn?.content).toBe("<prefix>\nfunction add(a, b) {\n  \n</prefix>\n<suffix>\n\n}\n</suffix>");
	});

	it("tries the session's own OAuth provider first and falls back to the next one", async () => {
		delete process.env.GH_TOKEN;
		vi.stubEnv("GH_TOKEN", "");
		vi.stubEnv("GITHUB_TOKEN", "");
		vi.stubEnv("COPILOT_GITHUB_TOKEN", "");
		const tried: string[] = [];
		const modelRuntime = {
			...noModelRuntime,
			listCredentials: async () => [
				{ providerId: "anthropic", type: "oauth" as const },
				{ providerId: "kimi-coding", type: "oauth" as const },
			],
			getAvailableSnapshot: () => [
				modelOf("anthropic", "claude-haiku-4-5", 5, 1),
				modelOf("kimi-coding", "kimi-for-coding", 4, 1),
			],
			completeSimple: async (model: { provider: string }) => {
				tried.push(model.provider);
				if (model.provider === "kimi-coding") throw new Error("rate limited");
				return { role: "assistant", content: [{ type: "text", text: "return x;" }], stopReason: "stop" };
			},
		};
		const result = await completeInline(
			{ prefix: "a", suffix: "" },
			{
				modelRuntime: modelRuntime as never,
				settings: { model: "auto" },
				preferredProvider: "kimi-coding",
				fetch: vi.fn() as never,
			},
		);
		expect(tried).toEqual(["kimi-coding", "anthropic"]);
		expect(result.source).toBe("anthropic/claude-haiku-4-5");
	});

	it("skips API-key providers in auto, even when they have a model", async () => {
		delete process.env.GH_TOKEN;
		vi.stubEnv("GH_TOKEN", "");
		vi.stubEnv("GITHUB_TOKEN", "");
		vi.stubEnv("COPILOT_GITHUB_TOKEN", "");
		const completeSimple = vi.fn();
		const modelRuntime = {
			...noModelRuntime,
			listCredentials: async () => [{ providerId: "deepseek-api-key", type: "api_key" as const }],
			getAvailableSnapshot: () => [modelOf("deepseek-api-key", "deepseek-v4-pro", 4, 1)],
			completeSimple,
		};
		await expect(
			completeInline(
				{ prefix: "a", suffix: "" },
				{ modelRuntime: modelRuntime as never, settings: { model: "auto" }, fetch: vi.fn() as never },
			),
		).rejects.toThrow(/No OAuth sign-in/);
		expect(completeSimple).not.toHaveBeenCalled();
	});
});
