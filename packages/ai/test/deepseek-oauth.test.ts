import { afterEach, describe, expect, it, vi } from "vitest";
import { streamSimple as streamCompletions } from "../src/api/openai-completions.ts";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { DEEPSEEK_ACCOUNT_TOKEN_HEADER, deepseekOAuth } from "../src/auth/oauth/deepseek.ts";
import type { ProviderAuthInteraction } from "../src/auth/types.ts";
import { createModels } from "../src/models.ts";
import { deepseekProvider } from "../src/providers/deepseek.ts";
import type { FetchFunction, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const nativeFetch = globalThis.fetch;
const neverAbortedSignal = new AbortController().signal;
const PLATFORM = "https://platform.deepseek.com";
const AUTH_INIT_URL = `${PLATFORM}/auth-api/v0/dsh/auth_init`;
const AUTH_EXCHANGE_URL = `${PLATFORM}/auth-api/v0/dsh/auth_exchange`;
const AUTH_CANCEL_URL = `${PLATFORM}/auth-api/v0/dsh/auth_cancel`;
const DEVICE_ID = "11111111-1111-4111-8111-111111111111";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function platformAnswer(bizCode: number, bizData: unknown, bizMsg = ""): Response {
	return jsonResponse({ code: 0, msg: "", data: { biz_code: bizCode, biz_msg: bizMsg, biz_data: bizData } });
}

function interaction(events: Array<Record<string, unknown>>, signal = neverAbortedSignal): ProviderAuthInteraction {
	return {
		signal,
		prompt: async () => {
			throw new Error("DeepSeek login must not ask the user to paste anything");
		},
		notify: (event) => events.push(event),
	};
}

function getUrl(input: unknown): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.toString();
	if (input instanceof Request) return input.url;
	throw new Error(`Unsupported fetch input: ${String(input)}`);
}

type PlatformCall = { url: string; body: Record<string, unknown>; headers: Record<string, string> };

/** Answers the Platform auth endpoints, forwarding anything else to the real fetch. */
function platformFetch(options: { authorizeUrl?: string; exchange?: () => Response } = {}) {
	const calls: PlatformCall[] = [];
	const fetchMock = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
		const url = getUrl(input);
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		const headers = Object.fromEntries(new Headers(init?.headers).entries());
		if (url === AUTH_INIT_URL) {
			calls.push({ url, body, headers });
			return platformAnswer(0, {
				authorize_url: options.authorizeUrl ?? `${PLATFORM}/dsh/authorize?authorize_id=auth-id-1`,
				authorize_id: "auth-id-1",
				expires_in: 600,
			});
		}
		if (url === AUTH_EXCHANGE_URL) {
			calls.push({ url, body, headers });
			return (
				options.exchange?.() ??
				platformAnswer(0, { token: "dsh_account_token", authorized_url: `${PLATFORM}/dsh/authorized` })
			);
		}
		if (url === AUTH_CANCEL_URL) {
			calls.push({ url, body, headers });
			return platformAnswer(0, null);
		}
		return nativeFetch(input as RequestInfo, init);
	});
	return { fetchMock, calls, callsTo: (url: string) => calls.filter((call) => call.url === url) };
}

/** The Platform authorize page redirects to the redirect_uri registered at auth_init. */
function approvedCallback(initBody: Record<string, unknown>, code = "auth-code"): URL {
	const redirect = new URL(String(initBody.redirect_uri));
	redirect.searchParams.set("code", code);
	redirect.searchParams.set("state", String(initBody.state));
	return redirect;
}

describe("DeepSeek account OAuth", { concurrent: false }, () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	it("is exposed alongside API-key auth", () => {
		const provider = deepseekProvider();
		expect(provider.auth.apiKey).toBeDefined();
		expect(provider.auth.oauth?.loginLabel).toBe("Sign in with DeepSeek");
		expect(provider.auth.oauth?.isSubscription).toBe(false);
	});

	it("runs PKCE on a loopback callback and stores the account token", async () => {
		const platform = platformFetch();
		vi.stubGlobal("fetch", platform.fetchMock);

		const events: Array<Record<string, unknown>> = [];
		let callbackResponse: Promise<Response> | undefined;
		const login = deepseekOAuth.login(
			{
				...interaction(events),
				notify: (event) => {
					events.push(event);
					if (event.type !== "auth_url") return;
					const init = platform.callsTo(AUTH_INIT_URL)[0]!;
					callbackResponse = nativeFetch(approvedCallback(init.body));
				},
			},
			{ getDeviceId: () => DEVICE_ID },
		);

		await expect(login).resolves.toEqual({
			type: "oauth",
			access: "dsh_account_token",
			refresh: "",
			expires: Number.MAX_SAFE_INTEGER,
		});
		expect((await callbackResponse)?.status).toBe(200);
		expect(events.find((event) => event.type === "auth_url")).toMatchObject({
			url: `${PLATFORM}/dsh/authorize?authorize_id=auth-id-1`,
		});

		const init = platform.callsTo(AUTH_INIT_URL)[0]!;
		expect(init.body).toMatchObject({ code_challenge_method: "S256", login_source: "web" });
		expect(String(init.body.locale)).toMatch(/^(zh_CN|en_US)$/);
		expect(String(init.body.redirect_uri)).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*\/oauth\/callback$/);
		expect(init.headers["x-client-platform"]).toBe("web");
		expect(init.headers["x-client-locale"]).toBe(init.body.locale);
		expect(init.headers["content-type"]).toBe("application/json");

		const exchange = platform.callsTo(AUTH_EXCHANGE_URL)[0]!;
		expect(exchange.body).toMatchObject({
			code: "auth-code",
			redirect_uri: init.body.redirect_uri,
			device_id: DEVICE_ID,
		});
		expect(exchange.body.device_model).toBe(`${process.platform}-${process.arch}`);
		expect(typeof exchange.body.os_version).toBe("string");
		expect(exchange.headers["x-client-platform"]).toBe("web");
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(String(exchange.body.code_verifier)),
		);
		expect(init.body.code_challenge).toBe(Buffer.from(digest).toString("base64url"));
	});

	it("reports a rejected code exchange through both the callback page and login", async () => {
		const platform = platformFetch({ exchange: () => platformAnswer(1, null, "INVALID_CODE") });
		vi.stubGlobal("fetch", platform.fetchMock);

		let callbackResponse: Promise<Response> | undefined;
		const login = deepseekOAuth.login(
			{
				...interaction([]),
				notify: (event) => {
					if (event.type !== "auth_url") return;
					callbackResponse = nativeFetch(approvedCallback(platform.callsTo(AUTH_INIT_URL)[0]!.body));
				},
			},
			{ getDeviceId: () => DEVICE_ID },
		);

		await expect(login).rejects.toThrow("DeepSeek auth_exchange was rejected: INVALID_CODE");
		expect((await callbackResponse)?.status).toBe(502);
	});

	it("refuses an authorize URL outside the Platform origin", async () => {
		const platform = platformFetch({ authorizeUrl: "https://evil.example/dsh/authorize?authorize_id=x" });
		vi.stubGlobal("fetch", platform.fetchMock);
		await expect(deepseekOAuth.login(interaction([]), { getDeviceId: () => DEVICE_ID })).rejects.toThrow(
			"unexpected authorize URL",
		);
		expect(platform.callsTo(AUTH_CANCEL_URL)).toHaveLength(1);
	});

	it("cancels the remote authorization when the login is aborted", async () => {
		const platform = platformFetch();
		vi.stubGlobal("fetch", platform.fetchMock);
		const controller = new AbortController();
		const login = deepseekOAuth.login(interaction([], controller.signal), { getDeviceId: () => DEVICE_ID });
		const settled = expect(login).rejects.toThrow("Login cancelled");
		await new Promise((resolve) => setTimeout(resolve, 25));
		controller.abort();
		await settled;
		await new Promise((resolve) => setTimeout(resolve, 25));
		const cancel = platform.callsTo(AUTH_CANCEL_URL)[0];
		expect(cancel?.body).toMatchObject({ authorize_id: "auth-id-1" });
		expect(typeof cancel?.body.code_verifier).toBe("string");
	});

	it("sends the account token in its own header and no key the API would misread", async () => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("deepseek", async () => ({
			type: "oauth",
			access: "dsh_account_token",
			refresh: "",
			expires: Number.MAX_SAFE_INTEGER,
		}));
		const models = createModels({ credentials });
		models.setProvider(deepseekProvider());
		const model = models.getModels("deepseek")[0] as Model<"openai-completions">;

		const requests: Array<{ url: string; headers: Headers }> = [];
		const fetch: FetchFunction = async (input, init) => {
			const request = input instanceof Request ? input : new Request(String(input), init);
			requests.push({ url: request.url, headers: request.headers });
			return jsonResponse({ error: { message: "stubbed" } }, 401);
		};
		const result = await models
			.streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }), {
				fetch,
				maxRetries: 0,
			})
			.result();

		expect(result.stopReason).toBe("error");
		expect(requests).toHaveLength(1);
		expect(requests[0]!.url).toBe("https://api.deepseek.com/chat/completions");
		expect(requests[0]!.headers.get(DEEPSEEK_ACCOUNT_TOKEN_HEADER)).toBe("dsh_account_token");
		expect(requests[0]!.headers.get("authorization")).toBeNull();
	});

	it("keeps the header-only auth path usable by direct API calls", async () => {
		const model: Model<"openai-completions"> = {
			id: "deepseek-chat",
			name: "DeepSeek Chat",
			api: "openai-completions",
			provider: "deepseek",
			baseUrl: "https://api.deepseek.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 64_000,
			maxTokens: 8_000,
		};
		const auth = await deepseekOAuth.toAuth({
			type: "oauth",
			access: "dsh_account_token",
			refresh: "",
			expires: Number.MAX_SAFE_INTEGER,
		});
		expect(auth).toEqual({
			headers: { [DEEPSEEK_ACCOUNT_TOKEN_HEADER]: "dsh_account_token", Authorization: null },
		});

		const requests: Array<{ headers: Headers }> = [];
		const result = await streamCompletions(
			model,
			normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }),
			{
				headers: auth.headers,
				fetch: async (input, init) => {
					const request = input instanceof Request ? input : new Request(String(input), init);
					requests.push({ headers: request.headers });
					return jsonResponse({ error: { message: "stubbed" } }, 401);
				},
				maxRetries: 0,
			},
		).result();
		expect(result.stopReason).toBe("error");
		expect(requests[0]!.headers.get(DEEPSEEK_ACCOUNT_TOKEN_HEADER)).toBe("dsh_account_token");
		expect(requests[0]!.headers.get("authorization")).toBeNull();
	});
});
