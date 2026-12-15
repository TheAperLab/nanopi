import { afterEach, describe, expect, it, vi } from "vitest";
import { openaiChatGPTOAuth } from "../src/auth/oauth/openai-chatgpt.ts";
import type { OAuthCredential, ProviderAuthInteraction } from "../src/auth/types.ts";

const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const REQUIRED_SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const neverAbortedSignal = new AbortController().signal;
const nativeFetch = globalThis.fetch;
const DEVICE_ID = "e61bbe28-07ef-466d-8e5d-a344f94ab305";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function tokenResponse(scope = REQUIRED_SCOPE) {
	return {
		access_token: "access-token",
		refresh_token: "refresh-token",
		expires_in: 3600,
		id_token: "id-token",
		scope,
	};
}

function stubTokenEndpoint(response: unknown, inspect?: (body: URLSearchParams) => void) {
	const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		expect(input instanceof Request ? input.url : String(input)).toBe(TOKEN_URL);
		inspect?.(new URLSearchParams(String(init?.body)));
		return jsonResponse(response);
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

function loginInteraction(options?: {
	callbackClientId?: string;
	callbackState?: (state: string) => string;
	onAuthorize?: (url: URL) => void;
	signal?: AbortSignal;
	onCallbackPage?: (page: Promise<Response>) => void;
}): ProviderAuthInteraction {
	return {
		signal: options?.signal ?? neverAbortedSignal,
		notify: (event) => {
			if (event.type !== "auth_url") return;
			const authorizeUrl = new URL(event.url);
			options?.onAuthorize?.(authorizeUrl);
			const callback = new URL(authorizeUrl.searchParams.get("redirect_uri") ?? "");
			callback.searchParams.set("code", "authorization-code");
			const state = authorizeUrl.searchParams.get("state") ?? "";
			callback.searchParams.set("state", options?.callbackState?.(state) ?? state);
			if (options?.callbackClientId) callback.searchParams.set("client_id", options.callbackClientId);
			// The browser redirects to the loopback server hosted by the login flow.
			const page = nativeFetch(callback);
			options?.onCallbackPage?.(page);
		},
		prompt: async (prompt) => {
			throw new Error(`ChatGPT login must not ask the user to paste a redirect URL: ${prompt.type}`);
		},
	};
}

function connectedCredential(): OAuthCredential {
	return {
		type: "oauth",
		access: "old-access",
		refresh: "old-refresh",
		expires: 0,
		clientId: "oaiapp_existing",
		scopes: REQUIRED_SCOPE.split(" "),
	};
}

describe("OpenAI ChatGPT OAuth", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("registers a user-owned client and stores its issued ID and granted scopes", async () => {
		let authorizeUrl: URL | undefined;
		let exchangeBody: URLSearchParams | undefined;
		stubTokenEndpoint(tokenResponse(), (body) => {
			exchangeBody = body;
		});

		const credential = await openaiChatGPTOAuth.login(
			loginInteraction({
				callbackClientId: "oaiapp_issued",
				onAuthorize: (url) => {
					authorizeUrl = url;
				},
			}),
			{ getDeviceId: () => DEVICE_ID },
		);

		expect(authorizeUrl?.searchParams.get("client_id")).toBe("dynamic_agent_client");
		expect(authorizeUrl?.searchParams.get("agent_name_hint")).toBe("nanopi");
		expect(authorizeUrl?.searchParams.get("ext_agent_host_id")).toBe(`urn:uuid:${DEVICE_ID}`);
		expect(authorizeUrl?.searchParams.get("scope")).toBe(REQUIRED_SCOPE);
		expect(authorizeUrl?.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
		expect(authorizeUrl?.searchParams.get("resource")).toBe("https://api.openai.com/v1");
		expect(authorizeUrl?.searchParams.get("code_challenge_method")).toBe("S256");
		expect(exchangeBody?.get("client_id")).toBe("oaiapp_issued");
		expect(exchangeBody?.get("code")).toBe("authorization-code");
		expect(exchangeBody?.get("resource")).toBe("https://api.openai.com/v1");
		expect(exchangeBody?.get("code_verifier")).toBeTruthy();
		expect(credential).toMatchObject({
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			clientId: "oaiapp_issued",
			scopes: REQUIRED_SCOPE.split(" "),
		});
	});

	it("reauthorizes with the stored issued client ID instead of re-registering", async () => {
		const authorizeUrls: URL[] = [];
		let exchangeBody: URLSearchParams | undefined;
		stubTokenEndpoint(tokenResponse(), (body) => {
			exchangeBody = body;
		});

		const credential = await openaiChatGPTOAuth.login(
			loginInteraction({ onAuthorize: (url) => authorizeUrls.push(url) }),
			{ getDeviceId: () => DEVICE_ID, currentCredential: connectedCredential() },
		);

		expect(authorizeUrls).toHaveLength(1);
		expect(authorizeUrls[0]?.searchParams.get("client_id")).toBe("oaiapp_existing");
		expect(authorizeUrls[0]?.searchParams.get("agent_name_hint")).toBeNull();
		expect(exchangeBody?.get("client_id")).toBe("oaiapp_existing");
		expect(credential).toMatchObject({ access: "access-token", clientId: "oaiapp_existing" });
	});

	// Issue #854: ChatGPT appended this suffix and the strict comparison failed the login.
	it("accepts the onboarding state suffix ChatGPT appends to the callback", async () => {
		let authorizeUrl: URL | undefined;
		stubTokenEndpoint(tokenResponse());

		const credential = await openaiChatGPTOAuth.login(
			loginInteraction({
				callbackClientId: "oaiapp_issued",
				callbackState: (state) => `${state}.onboarding_entrypoint=life_sciences`,
				onAuthorize: (url) => {
					authorizeUrl = url;
				},
			}),
			{ getDeviceId: () => DEVICE_ID },
		);

		expect(authorizeUrl?.searchParams.get("state")).not.toContain("onboarding_entrypoint");
		expect(credential.access).toBe("access-token");
	});

	it("rejects an unknown state suffix", async () => {
		const fetchMock = stubTokenEndpoint(tokenResponse());
		const controller = new AbortController();
		let page: Promise<Response> | undefined;

		const login = openaiChatGPTOAuth.login(
			loginInteraction({
				callbackClientId: "oaiapp_issued",
				callbackState: (state) => `${state}.onboarding_entrypoint=unknown`,
				signal: controller.signal,
				onCallbackPage: (p) => {
					page = p;
				},
			}),
			{ getDeviceId: () => DEVICE_ID },
		);

		await vi.waitFor(() => expect(page).toBeDefined());
		const response = await page!;
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("State mismatch.");
		expect(fetchMock).not.toHaveBeenCalled();
		controller.abort();
		await expect(login).rejects.toThrow("Login cancelled");
	});

	it("rejects a repeated onboarding state suffix", async () => {
		const fetchMock = stubTokenEndpoint(tokenResponse());
		const suffix = ".onboarding_entrypoint=life_sciences";
		const controller = new AbortController();
		let page: Promise<Response> | undefined;

		const login = openaiChatGPTOAuth.login(
			loginInteraction({
				callbackClientId: "oaiapp_issued",
				callbackState: (state) => `${state}${suffix}${suffix}`,
				signal: controller.signal,
				onCallbackPage: (p) => {
					page = p;
				},
			}),
			{ getDeviceId: () => DEVICE_ID },
		);

		await vi.waitFor(() => expect(page).toBeDefined());
		const response = await page!;
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("State mismatch.");
		expect(fetchMock).not.toHaveBeenCalled();
		controller.abort();
		await expect(login).rejects.toThrow("Login cancelled");
	});

	it("rejects a reauthorization callback carrying a different client ID", async () => {
		const fetchMock = stubTokenEndpoint(tokenResponse());
		const controller = new AbortController();
		let page: Promise<Response> | undefined;

		const login = openaiChatGPTOAuth.login(
			loginInteraction({
				callbackClientId: "oaiapp_other",
				signal: controller.signal,
				onCallbackPage: (p) => {
					page = p;
				},
			}),
			{ getDeviceId: () => DEVICE_ID, currentCredential: connectedCredential() },
		);

		await vi.waitFor(() => expect(page).toBeDefined());
		const response = await page!;
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("different client ID");
		expect(fetchMock).not.toHaveBeenCalled();
		controller.abort();
		await expect(login).rejects.toThrow("Login cancelled");
	});

	it("restarts authorization with the issued client ID after an invalid_grant exchange", async () => {
		const authorizeUrls: URL[] = [];
		const exchangeBodies: URLSearchParams[] = [];
		let tokenCall = 0;
		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = input instanceof Request ? input.url : String(input);
			// The account model catalog request follows a successful exchange; it is not a token call.
			if (url !== TOKEN_URL) return jsonResponse({ models: [{ id: "gpt-5.5" }] });
			exchangeBodies.push(new URLSearchParams(String(init?.body)));
			tokenCall += 1;
			return tokenCall === 1 ? jsonResponse({ error: "invalid_grant" }, 400) : jsonResponse(tokenResponse());
		});
		vi.stubGlobal("fetch", fetchMock);

		const credential = await openaiChatGPTOAuth.login(
			loginInteraction({
				callbackClientId: "oaiapp_issued",
				onAuthorize: (url) => authorizeUrls.push(url),
			}),
			{ getDeviceId: () => DEVICE_ID },
		);

		expect(authorizeUrls).toHaveLength(2);
		expect(authorizeUrls[0]?.searchParams.get("client_id")).toBe("dynamic_agent_client");
		expect(authorizeUrls[0]?.searchParams.get("agent_name_hint")).toBe("nanopi");
		expect(authorizeUrls[1]?.searchParams.get("client_id")).toBe("oaiapp_issued");
		expect(authorizeUrls[1]?.searchParams.get("agent_name_hint")).toBeNull();
		expect(authorizeUrls[0]?.searchParams.get("state")).not.toBe(authorizeUrls[1]?.searchParams.get("state"));
		expect(exchangeBodies).toHaveLength(2);
		expect(exchangeBodies[0]?.get("client_id")).toBe("oaiapp_issued");
		expect(exchangeBodies[1]?.get("client_id")).toBe("oaiapp_issued");
		expect(credential.access).toBe("access-token");
		expect(credential.modelIds).toEqual(["gpt-5.5"]);
	});

	it("does not restart authorization when the stored client ID itself is rejected", async () => {
		const authorizeUrls: URL[] = [];
		const fetchMock = vi.fn(async () => jsonResponse({ error: "invalid_grant" }, 400));
		vi.stubGlobal("fetch", fetchMock);

		await expect(
			openaiChatGPTOAuth.login(loginInteraction({ onAuthorize: (url) => authorizeUrls.push(url) }), {
				getDeviceId: () => DEVICE_ID,
				currentCredential: connectedCredential(),
			}),
		).rejects.toThrow("OpenAI OAuth token request failed (400)");
		expect(authorizeUrls).toHaveLength(1);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("uses the app's agent name as the name hint", async () => {
		let authorizeUrl: URL | undefined;
		stubTokenEndpoint(tokenResponse());

		await openaiChatGPTOAuth.login(
			loginInteraction({
				callbackClientId: "oaiapp_issued",
				onAuthorize: (url) => {
					authorizeUrl = url;
				},
			}),
			{ getDeviceId: () => DEVICE_ID, agentName: "my-app" },
		);

		expect(authorizeUrl?.searchParams.get("agent_name_hint")).toBe("my-app");
	});

	it("rejects registration without an issued client ID", async () => {
		const fetchMock = stubTokenEndpoint(tokenResponse());
		const controller = new AbortController();
		let page: Promise<Response> | undefined;

		const login = openaiChatGPTOAuth.login(
			loginInteraction({
				signal: controller.signal,
				onCallbackPage: (p) => {
					page = p;
				},
			}),
			{ getDeviceId: () => DEVICE_ID },
		);

		await vi.waitFor(() => expect(page).toBeDefined());
		const response = await page!;
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("did not contain an issued client ID");
		expect(fetchMock).not.toHaveBeenCalled();
		controller.abort();
		await expect(login).rejects.toThrow("Login cancelled");
	});

	it("rejects a token response that did not grant direct token use", async () => {
		stubTokenEndpoint(tokenResponse("openid profile email offline_access resource.invoke"));

		await expect(
			openaiChatGPTOAuth.login(loginInteraction({ callbackClientId: "oaiapp_issued" }), {
				getDeviceId: () => DEVICE_ID,
			}),
		).rejects.toThrow("grant did not include chatgpt.tokens.use.direct");
	});

	it("requires a device ID before starting authorization", async () => {
		let authorizationStarted = false;
		const interaction = loginInteraction({
			onAuthorize: () => {
				authorizationStarted = true;
			},
		});

		await expect(openaiChatGPTOAuth.login(interaction)).rejects.toThrow("requires a device ID");
		await expect(openaiChatGPTOAuth.login(interaction, { getDeviceId: () => "not-a-uuid" })).rejects.toThrow(
			"requires a device ID",
		);
		expect(authorizationStarted).toBe(false);
	});

	it("requires refresh responses to rotate the refresh token", async () => {
		const { refresh_token: _refreshToken, ...responseWithoutRefresh } = tokenResponse();
		stubTokenEndpoint(responseWithoutRefresh);

		await expect(openaiChatGPTOAuth.refresh(connectedCredential(), neverAbortedSignal)).rejects.toThrow(
			"token response has invalid refresh_token",
		);
	});

	it("refreshes with the credential's issued client ID and stores replacement scopes", async () => {
		let refreshBody: URLSearchParams | undefined;
		stubTokenEndpoint({ ...tokenResponse(), access_token: "new-access", refresh_token: "new-refresh" }, (body) => {
			refreshBody = body;
		});

		const before = Date.now();
		const credential = await openaiChatGPTOAuth.refresh(connectedCredential(), neverAbortedSignal);

		// expires_in is 3600 seconds; the credential expires 3 minutes early so it is refreshed in time.
		expect(credential.expires).toBeGreaterThanOrEqual(before + (3600 - 180) * 1000);
		expect(credential.expires).toBeLessThanOrEqual(Date.now() + (3600 - 180) * 1000);

		expect(refreshBody?.get("grant_type")).toBe("refresh_token");
		expect(refreshBody?.get("client_id")).toBe("oaiapp_existing");
		expect(refreshBody?.get("refresh_token")).toBe("old-refresh");
		expect(refreshBody?.get("resource")).toBe("https://api.openai.com/v1");
		expect(refreshBody?.has("scope")).toBe(false);
		expect(credential).toMatchObject({
			access: "new-access",
			refresh: "new-refresh",
			clientId: "oaiapp_existing",
			scopes: REQUIRED_SCOPE.split(" "),
		});
	});
});
