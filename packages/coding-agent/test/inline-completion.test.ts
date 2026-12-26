import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	completeInline,
	parseCodeWhispererCompletion,
	parseCompletionStream,
	resetCompletionCaches,
	trimPrompt,
	trimSuggestion,
} from "../src/inline-completion/index.ts";

// Issue #1105: the VS Code extension asks the webui for editor inline
// completion. `completeInline` is the backend behind `POST /completions`: it
// talks GitHub Copilot's fill-in-the-middle engine (GitHub user token exchanged
// for a short-lived Copilot token), a configured FIM model through the model
// runtime, or — the `auto` default — an OAuth sign-in that has a completion
// adapter of its own: DeepSeek's account token against its FIM endpoint, Kiro
// against the CodeWhisperer completions route. A provider without such an
// endpoint is skipped: a chat turn per keystroke is too slow for a suggestion.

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

const mocks = vi.hoisted(() => ({ gh: vi.fn(), readStoredCredential: vi.fn() }));
vi.mock("node:child_process", () => ({
	execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: mocks.gh }),
}));
vi.mock("../src/core/auth-storage.ts", () => ({ readStoredCredential: mocks.readStoredCredential }));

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
	listCredentials: async () => [],
	getAvailableSnapshot: () => [],
	getModels: () => [],
	completeSimple: async () => {
		throw new Error("Unexpected chat completion request");
	},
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
		expect(trimSuggestion("make()", ")")).toBe("make()");
		expect(trimSuggestion("make(\n  arg\n)", ")")).toBe("make(\n  arg\n)");
	});

	it("trims a long whitespace tail from a suggestion in linear time", () => {
		// CodeQL #57: `/\s+$/u` rescanned the run from every position, so 32k spaces took ~1 s.
		const started = Date.now();
		expect(trimSuggestion(`const x = 1;${" ".repeat(32_000)}`, "")).toBe("const x = 1;");
		expect(trimSuggestion(`const x = 1;${" ".repeat(32_000)}\nconst x = 1;`, "const x = 1;\nrest")).toBe(
			"const x = 1;",
		);
		expect(Date.now() - started).toBeLessThan(1000);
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
		mocks.readStoredCredential.mockReset();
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
		// The engine id is in the URL; Copilot's body never carried a `model`.
		expect(sent).not.toHaveProperty("model");
		expect(new Headers(init.headers).get("authorization")).toBe("Bearer copilot-session-token");
	});

	it.each([401, 403])("tries and caches the stored Copilot credential after gh receives %d", async (status) => {
		mocks.gh.mockClear().mockResolvedValueOnce({ stdout: "gho_test_cli" });
		mocks.readStoredCredential.mockReturnValue({ type: "oauth", refresh: "gho_test_stored" });
		const requestFetch = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({}, { status }))
			.mockResolvedValueOnce(Response.json({ token: "copilot-session-token", expires_at: Date.now() / 1_000 + 600 }))
			.mockImplementation(async () => sseResponse(["return x;"]));
		const request = { prefix: "a", suffix: "" };
		const options = { modelRuntime: noModelRuntime, settings: { model: "github-copilot" }, fetch: requestFetch };
		expect(await completeInline(request, options)).toMatchObject({ source: "github-copilot", text: "return x;" });
		expect(await completeInline(request, options)).toMatchObject({ source: "github-copilot", text: "return x;" });
		expect(requestFetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization"))).toEqual([
			"Bearer gho_test_cli",
			"Bearer gho_test_stored",
			"Bearer copilot-session-token",
			"Bearer copilot-session-token",
		]);
		expect(mocks.gh).toHaveBeenCalledTimes(1);
		expect(mocks.readStoredCredential).toHaveBeenCalledExactlyOnceWith("github-copilot");
	});

	it.each<{ status: number; headers: HeadersInit; message?: string }>([
		{ status: 429, headers: {} },
		{ status: 403, headers: { "retry-after": "60" } },
		{ status: 403, headers: { "x-ratelimit-remaining": "0" } },
		{ status: 403, headers: {}, message: "You have exceeded a secondary rate limit." },
	])(
		"surfaces Copilot rate limits ($status $headers $message) without switching accounts",
		async ({ status, headers, message }) => {
			mocks.gh.mockResolvedValueOnce({ stdout: "gho_test_cli" });
			const fetch = vi.fn(async () => Response.json({ message }, { status, headers }));
			await expect(
				completeInline(
					{ prefix: "a", suffix: "" },
					{ modelRuntime: noModelRuntime, settings: { model: "github-copilot" }, fetch },
				),
			).rejects.toThrow(`GitHub Copilot token exchange failed (${status})`);
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(mocks.readStoredCredential).not.toHaveBeenCalled();
		},
	);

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

	// Issue #1105 follow-up: the chat-turn fallback is gone. A provider signed in
	// with OAuth but without a completion endpoint of its own is skipped instead
	// of being asked one chat turn per keystroke.
	it.each(["anthropic", "openai", "devin"])("skips %s without a dedicated endpoint in auto", async (providerId) => {
		delete process.env.GH_TOKEN;
		vi.stubEnv("GH_TOKEN", "");
		vi.stubEnv("GITHUB_TOKEN", "");
		vi.stubEnv("COPILOT_GITHUB_TOKEN", "");
		const fetch = vi.fn();
		const modelRuntime = {
			...noModelRuntime,
			listCredentials: async () => [{ providerId, type: "oauth" as const }],
			getAvailableSnapshot: () => [modelOf(providerId, "chat-model", 5, 1)],
		};
		await expect(
			completeInline(
				{ prefix: "a", suffix: "" },
				{ modelRuntime: modelRuntime as never, settings: { model: "auto" }, fetch: fetch as never },
			),
		).rejects.toThrow(`No OAuth sign-in with a completion endpoint for inline completion (signed in: ${providerId})`);
		expect(fetch).not.toHaveBeenCalled();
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
				{ providerId: "deepseek", type: "oauth" as const },
				{ providerId: "kiro", type: "oauth" as const },
			],
			getAvailableSnapshot: () => [
				modelOf("deepseek", "deepseek-flash", 1, 0),
				modelOf("kiro", "claude-sonnet-4.5", 0, 0),
			],
			getAuth: async (model: { provider: string }) => {
				tried.push(model.provider);
				if (model.provider === "kiro") throw new Error("rate limited");
				return { auth: { apiKey: "sk-test" } };
			},
		};
		const fetch = vi.fn(async () => sseResponse(["return x;"]));
		const result = await completeInline(
			{ prefix: "a", suffix: "" },
			{
				modelRuntime: modelRuntime as never,
				settings: { model: "auto" },
				preferredProvider: "kiro",
				fetch: fetch as unknown as typeof globalThis.fetch,
			},
		);
		expect(tried).toEqual(["kiro", "deepseek"]);
		expect(result.source).toBe("deepseek/deepseek-flash");
	});

	it("skips API-key providers in auto, even when they have a model", async () => {
		delete process.env.GH_TOKEN;
		vi.stubEnv("GH_TOKEN", "");
		vi.stubEnv("GITHUB_TOKEN", "");
		vi.stubEnv("COPILOT_GITHUB_TOKEN", "");
		const fetch = vi.fn();
		const modelRuntime = {
			...noModelRuntime,
			listCredentials: async () => [{ providerId: "deepseek-api-key", type: "api_key" as const }],
			getAvailableSnapshot: () => [modelOf("deepseek-api-key", "deepseek-v4-pro", 4, 1)],
		};
		await expect(
			completeInline(
				{ prefix: "a", suffix: "" },
				{ modelRuntime: modelRuntime as never, settings: { model: "auto" }, fetch: fetch as never },
			),
		).rejects.toThrow(/No OAuth sign-in/);
		expect(fetch).not.toHaveBeenCalled();
	});
});

// Issue #1105: the user asked for completion to adapt every OAuth sign-in, not
// just Copilot. DeepSeek and Kiro each serve a completion endpoint of their own
// and are the two `auto` asks; a provider with nothing but a chat endpoint is
// skipped rather than asked a chat turn per keystroke.
describe("per-provider OAuth completion adapters", () => {
	const originalToken = process.env.GH_TOKEN;
	const NO_GITHUB_ENV = { GH_TOKEN: "", GITHUB_TOKEN: "", COPILOT_GITHUB_TOKEN: "" };

	beforeEach(() => {
		mocks.gh.mockRejectedValue(new Error("gh is not installed"));
		vi.stubEnv("NETRC", "/invalid-netrc-path-for-test");
		delete process.env.GH_TOKEN;
		for (const [name, value] of Object.entries(NO_GITHUB_ENV)) vi.stubEnv(name, value);
	});

	afterEach(() => {
		resetCompletionCaches();
		vi.unstubAllGlobals();
		if (originalToken === undefined) delete process.env.GH_TOKEN;
		else process.env.GH_TOKEN = originalToken;
	});

	// DeepSeek's account login stores `x-dsh-auth-token` and suppresses the
	// Authorization header; the FIM route authenticates with the same account
	// token, so the adapter must not swap it for a bearer key.
	it("sends DeepSeek's account token to the FIM endpoint under /beta", async () => {
		const fetch = vi.fn(async () => sseResponse(["return a + b;"]));
		const modelRuntime = {
			...noModelRuntime,
			listCredentials: async () => [{ providerId: "deepseek", type: "oauth" as const }],
			getAvailableSnapshot: () => [modelOf("deepseek", "deepseek-flash", 1, 0)],
			getAuth: async () => ({
				auth: { headers: { "x-dsh-auth-token": "account-token", Authorization: null } },
			}),
		};

		const result = await completeInline(
			{ prefix: "function add(a, b) {\n  ", suffix: "\n}" },
			{
				modelRuntime: modelRuntime as never,
				settings: { model: "auto" },
				fetch: fetch as unknown as typeof globalThis.fetch,
			},
		);

		expect(result.source).toBe("deepseek/deepseek-flash");
		expect(result.text).toBe("return a + b;");
		const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://api.deepseek.com/beta/completions");
		const headers = new Headers(init.headers);
		expect(headers.get("x-dsh-auth-token")).toBe("account-token");
		expect(headers.get("authorization")).toBeNull();
		const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
		expect(sent.model).toBe("deepseek-flash");
		expect(sent.prompt).toBe("function add(a, b) {\n  ");
		expect(sent.suffix).toBe("\n}");
		expect(sent.stream).toBe(true);
	});

	it("sends Kiro's model to the CodeWhisperer completions route with file context", async () => {
		const fetch = vi.fn(async () =>
			Response.json({ completions: [{ content: "  return a + b;" }], modelId: "auto" }),
		);
		const modelRuntime = {
			...noModelRuntime,
			listCredentials: async () => [{ providerId: "kiro", type: "oauth" as const }],
			getAvailableSnapshot: () => [modelOf("kiro", "claude-sonnet-4.5", 0, 0)],
			// Kiro's OAuth toAuth puts the signed-in region's apiEndpoint into the
			// auth's baseUrl; the catalog itself only lists us-east-1.
			getAuth: async () => ({
				auth: {
					apiKey: "kiro-access-token",
					baseUrl: "https://q.eu-central-1.amazonaws.com/generateAssistantResponse",
				},
			}),
		};

		const result = await completeInline(
			{
				prefix: "function add(a, b) {\n",
				suffix: "\n}",
				filename: "src/add.ts",
				language: "typescript",
			},
			{
				modelRuntime: modelRuntime as never,
				settings: { model: "auto" },
				fetch: fetch as unknown as typeof globalThis.fetch,
			},
		);

		expect(result.source).toBe("kiro");
		expect(result.text).toBe("  return a + b;");
		const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		// The signed-in region's host, not the catalog's us-east-1 one; the
		// completions route is a sibling path on the same host.
		expect(url).toBe("https://q.eu-central-1.amazonaws.com/generatecompletions");
		expect(new Headers(init.headers).get("authorization")).toBe("Bearer kiro-access-token");
		const sent = JSON.parse(String(init.body)) as {
			fileContext: {
				leftFileContent: string;
				rightFileContent: string;
				filename: string;
				programmingLanguage: { languageName: string };
			};
			maxResults: number;
			predictionTypes: string[];
		};
		expect(sent.fileContext).toEqual({
			leftFileContent: "function add(a, b) {\n",
			rightFileContent: "\n}",
			filename: "src/add.ts",
			programmingLanguage: { languageName: "typescript" },
		});
		expect(sent.maxResults).toBe(1);
		expect(sent.predictionTypes).toEqual(["COMPLETIONS"]);
	});

	it("maps VS Code language ids CodeWhisperer does not know", async () => {
		const fetch = vi.fn(async () => Response.json({ completions: [{ content: "x" }] }));
		const modelRuntime = {
			...noModelRuntime,
			listCredentials: async () => [{ providerId: "kiro", type: "oauth" as const }],
			getAvailableSnapshot: () => [modelOf("kiro", "claude-sonnet-4.5", 0, 0)],
			getAuth: async () => ({
				auth: {
					apiKey: "kiro-access-token",
					baseUrl: "https://q.us-east-1.amazonaws.com/generateAssistantResponse",
				},
			}),
		};
		await completeInline(
			{ prefix: "a", suffix: "", filename: "App.tsx", language: "typescriptreact" },
			{
				modelRuntime: modelRuntime as never,
				settings: { model: "auto" },
				fetch: fetch as unknown as typeof globalThis.fetch,
			},
		);
		const sent = JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as {
			fileContext: { programmingLanguage: { languageName: string } };
		};
		expect(sent.fileContext.programmingLanguage.languageName).toBe("typescript");
	});

	it("derives a missing language from the file name", async () => {
		const fetch = vi.fn(async () => Response.json({ completions: [{ content: "x" }] }));
		const modelRuntime = {
			...noModelRuntime,
			listCredentials: async () => [{ providerId: "kiro", type: "oauth" as const }],
			getAvailableSnapshot: () => [modelOf("kiro", "claude-sonnet-4.5", 0, 0)],
			getAuth: async () => ({
				auth: {
					apiKey: "kiro-access-token",
					baseUrl: "https://q.us-east-1.amazonaws.com/generateAssistantResponse",
				},
			}),
		};
		await completeInline(
			{ prefix: "a", suffix: "", filename: "src\\App.tsx" },
			{
				modelRuntime: modelRuntime as never,
				settings: { model: "auto" },
				fetch: fetch as unknown as typeof globalThis.fetch,
			},
		);
		const sent = JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as {
			fileContext: { programmingLanguage: { languageName: string } };
		};
		expect(sent.fileContext.programmingLanguage.languageName).toBe("typescript");
	});

	it("reads both CodeWhisperer response shapes", () => {
		expect(parseCodeWhispererCompletion(JSON.stringify({ completions: [{ content: "a" }] }))).toBe("a");
		expect(parseCodeWhispererCompletion(JSON.stringify({ predictions: [{ completion: { content: "b" } }] }))).toBe(
			"b",
		);
		expect(parseCodeWhispererCompletion("{}")).toBe("");
		expect(parseCodeWhispererCompletion("not json")).toBe("");
	});

	// A provider signed in with OAuth but with no completion endpoint is skipped:
	// it is not asked one chat turn per keystroke, and it does not block the next
	// provider that can answer.
	it("skips a provider without a completion endpoint and asks the next one", async () => {
		const fetch = vi.fn(async () => sseResponse(["return x;"]));
		const modelRuntime = {
			...noModelRuntime,
			listCredentials: async () => [
				{ providerId: "xai", type: "oauth" as const },
				{ providerId: "deepseek", type: "oauth" as const },
			],
			getAvailableSnapshot: () => [modelOf("xai", "grok-4.3", 2, 1), modelOf("deepseek", "deepseek-flash", 1, 0)],
			getAuth: async () => ({ auth: { apiKey: "sk-test" } }),
		};
		const result = await completeInline(
			{ prefix: "a", suffix: "" },
			{
				modelRuntime: modelRuntime as never,
				settings: { model: "auto" },
				fetch: fetch as unknown as typeof globalThis.fetch,
			},
		);
		expect(result.source).toBe("deepseek/deepseek-flash");
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(String((fetch.mock.calls[0] as unknown as [string])[0])).toBe("https://api.deepseek.com/beta/completions");
	});

	it("uses the named model's provider adapter for an explicit provider/model id", async () => {
		const fetch = vi.fn(async () => sseResponse(["return a;"]));
		const modelRuntime = {
			...noModelRuntime,
			getModel: (provider: string, id: string) =>
				provider === "deepseek" && id === "deepseek-v4-pro" ? modelOf("deepseek", id, 4, 1) : undefined,
			getAuth: async () => ({ auth: { apiKey: "sk-test" } }),
		};
		const result = await completeInline(
			{ prefix: "a", suffix: "" },
			{
				modelRuntime: modelRuntime as never,
				settings: { model: "deepseek/deepseek-v4-pro" },
				fetch: fetch as unknown as typeof globalThis.fetch,
			},
		);
		expect(result.source).toBe("deepseek/deepseek-v4-pro");
		const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://api.deepseek.com/beta/completions");
		expect(new Headers(init.headers).get("authorization")).toBe("Bearer sk-test");
	});

	// PR #1119 review: the DeepSeek adapter used to append `/completions`
	// unconditionally, so a `completion.baseUrl` already written as the full
	// endpoint posted to `.../completions/completions` (404), while the generic
	// branch accepted both forms.
	it("keeps a completion.baseUrl that already ends in /completions as the endpoint", async () => {
		const fetch = vi.fn(async () => sseResponse(["return a;"]));
		const model = modelOf("deepseek", "deepseek-v4-pro", 4, 1);
		const baseUrl = "https://api.deepseek.com/beta/completions";
		const explicit = await completeInline(
			{ prefix: "a", suffix: "" },
			{
				modelRuntime: {
					...noModelRuntime,
					getModel: (provider: string, id: string) =>
						provider === "deepseek" && id === model.id ? model : undefined,
					getAuth: async () => ({ auth: { apiKey: "sk-test" } }),
				} as never,
				settings: { model: "deepseek/deepseek-v4-pro", baseUrl },
				fetch: fetch as unknown as typeof globalThis.fetch,
			},
		);
		expect(explicit.source).toBe("deepseek/deepseek-v4-pro");
		expect(String((fetch.mock.calls[0] as unknown as [string])[0])).toBe(baseUrl);

		const auto = await completeInline(
			{ prefix: "a", suffix: "" },
			{
				modelRuntime: {
					...noModelRuntime,
					listCredentials: async () => [{ providerId: "deepseek", type: "oauth" as const }],
					getAvailableSnapshot: () => [modelOf("deepseek", "deepseek-flash", 1, 0)],
					getAuth: async () => ({ auth: { apiKey: "sk-test" } }),
				} as never,
				settings: { model: "auto", baseUrl },
				fetch: fetch as unknown as typeof globalThis.fetch,
			},
		);
		expect(auto.source).toBe("deepseek/deepseek-flash");
		expect(String((fetch.mock.calls[1] as unknown as [string])[0])).toBe(baseUrl);
	});

	it("reports a failing adapter and moves on to the next OAuth provider in auto", async () => {
		const fetch = vi.fn(async (url: string | URL) =>
			String(url).endsWith("/generatecompletions")
				? Response.json({ completions: [{ content: "return y;" }] })
				: new Response("boom", { status: 500 }),
		);
		const modelRuntime = {
			...noModelRuntime,
			listCredentials: async () => [
				{ providerId: "deepseek", type: "oauth" as const },
				{ providerId: "kiro", type: "oauth" as const },
			],
			getAvailableSnapshot: () => [
				modelOf("deepseek", "deepseek-flash", 1, 0),
				modelOf("kiro", "claude-sonnet-4.5", 0, 0),
			],
			getAuth: async () => ({ auth: { apiKey: "sk-test" } }),
		};
		const result = await completeInline(
			{ prefix: "a", suffix: "" },
			{
				modelRuntime: modelRuntime as never,
				settings: { model: "auto" },
				fetch: fetch as unknown as typeof globalThis.fetch,
			},
		);
		expect(result.source).toBe("kiro");
		expect(result.text).toBe("return y;");
		expect(fetch).toHaveBeenCalledTimes(2);
	});
});
