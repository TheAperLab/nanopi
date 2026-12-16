import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startOAuthCallbackServer } from "../src/auth/oauth/callback-server.ts";

const nativeFetch = globalThis.fetch;

function callbackUrl(redirectUri: string, params: Record<string, string>): string {
	const url = new URL(redirectUri);
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
	return url.toString();
}

async function page(response: Response): Promise<{ status: number; contentType: string | null; body: string }> {
	return { status: response.status, contentType: response.headers.get("content-type"), body: await response.text() };
}

describe("OAuth callback server", { concurrent: false }, () => {
	const servers: { close(): void }[] = [];
	const start = async <T>(options: Partial<Parameters<typeof startOAuthCallbackServer<T>>[0]> = {}) => {
		const server = await startOAuthCallbackServer<T>({
			providerName: "Example",
			host: "127.0.0.1",
			port: 0,
			path: "/callback",
			state: "expected-state",
			complete: async (code) => `completed:${code}` as T,
			...options,
		});
		servers.push(server);
		return server;
	};

	afterEach(() => {
		for (const server of servers.splice(0)) server.close();
	});

	it("ignores stray requests and resolves with the completed code", async () => {
		const server = await start<string>();
		expect(server.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

		const wrongPath = await page(await nativeFetch(new URL("/other", server.redirectUri)));
		expect(wrongPath.status).toBe(404);
		const wrongState = await page(await nativeFetch(callbackUrl(server.redirectUri, { code: "c", state: "other" })));
		expect(wrongState).toMatchObject({ status: 400, contentType: "text/html; charset=utf-8" });
		expect(wrongState.body).toContain("State mismatch.");
		const post = await nativeFetch(callbackUrl(server.redirectUri, { code: "c", state: "expected-state" }), {
			method: "POST",
		});
		expect(post.status).toBe(404);
		const missingCode = await page(await nativeFetch(callbackUrl(server.redirectUri, { state: "expected-state" })));
		expect(missingCode.status).toBe(400);

		const success = await page(
			await nativeFetch(callbackUrl(server.redirectUri, { code: "the-code", state: "expected-state" })),
		);
		expect(success).toMatchObject({ status: 200, contentType: "text/html; charset=utf-8" });
		expect(success.body).toContain("Authentication successful");
		expect(success.body).toContain("Signed in to Example.");
		expect(success.body).toContain('fill="#F09082"');
		expect(success.body).toContain('fill="#4D9ABF"');
		expect(success.body).toContain('fill="#F1BE58"');
		await expect(server.wait()).resolves.toBe("completed:the-code");
	});

	it("uses the redirect host and skips the state check when none is expected", async () => {
		const server = await start<string>({ redirectHost: "localhost", state: undefined });
		expect(server.redirectUri).toMatch(/^http:\/\/localhost:\d+\/callback$/);
		const response = await nativeFetch(callbackUrl(server.redirectUri, { code: "no-state" }));
		expect(response.status).toBe(200);
		await expect(server.wait()).resolves.toBe("completed:no-state");
	});

	it("accepts a state matcher and passes the callback URL to complete", async () => {
		const seen: string[] = [];
		const server = await start<string>({
			state: (received) => received?.startsWith("expected-state") === true,
			complete: async (code, url) => {
				seen.push(`${code}|${url.searchParams.get("state")}`);
				return code;
			},
		});
		const response = await page(
			await nativeFetch(callbackUrl(server.redirectUri, { code: "c", state: "expected-state+suffix" })),
		);
		expect(response.status).toBe(200);
		await expect(server.wait()).resolves.toBe("c");
		expect(seen).toEqual(["c|expected-state+suffix"]);
	});

	it("refuses a callback that invalidCallbackMessage rejects without claiming the sign-in", async () => {
		const server = await start<string>({
			invalidCallbackMessage: (url) =>
				url.searchParams.get("client_id") === "expected" ? undefined : "different client ID",
			complete: async (code) => code,
		});
		const stray = await page(
			await nativeFetch(
				callbackUrl(server.redirectUri, { code: "stray", state: "expected-state", client_id: "other" }),
			),
		);
		expect(stray.status).toBe(400);
		expect(stray.body).toContain("different client ID");
		const accepted = await page(
			await nativeFetch(
				callbackUrl(server.redirectUri, { code: "real", state: "expected-state", client_id: "expected" }),
			),
		);
		expect(accepted.status).toBe(200);
		await expect(server.wait()).resolves.toBe("real");
	});

	it("shows completion failures on the page and rejects the wait", async () => {
		const server = await start<string>({
			complete: async () => {
				throw new Error("token exchange failed");
			},
		});
		const failure = await page(
			await nativeFetch(callbackUrl(server.redirectUri, { code: "c", state: "expected-state" })),
		);
		expect(failure.status).toBe(502);
		expect(failure.body).toContain("Example sign-in failed.");
		expect(failure.body).toContain("token exchange failed");
		await expect(server.wait()).rejects.toThrow("token exchange failed");
	});

	it("rejects the wait when the provider redirects with an error", async () => {
		const server = await start<string>();
		const failure = await page(
			await nativeFetch(
				callbackUrl(server.redirectUri, {
					error: "access_denied",
					error_description: "User denied access",
					state: "expected-state",
				}),
			),
		);
		expect(failure.status).toBe(400);
		expect(failure.body).toContain("User denied access");
		await expect(server.wait()).rejects.toThrow("Example authorization failed: User denied access");
	});

	it("completes only the first callback", async () => {
		let finishExchange: ((value: string) => void) | undefined;
		const server = await start<string>({
			complete: () =>
				new Promise<string>((resolve) => {
					finishExchange = resolve;
				}),
		});
		const url = callbackUrl(server.redirectUri, { code: "c", state: "expected-state" });
		const first = nativeFetch(url);
		await vi.waitFor(() => expect(finishExchange).toBeDefined());
		const second = await nativeFetch(url);
		expect(second.status).toBe(409);
		// A claimed callback keeps completing even when the caller switches to manual input.
		server.cancel();
		finishExchange?.("done");
		expect((await first).status).toBe(200);
		await expect(server.wait()).resolves.toBe("done");
	});

	it("resolves with undefined after cancel", async () => {
		const server = await start<string>();
		server.cancel();
		await expect(server.wait()).resolves.toBeUndefined();
		const late = await nativeFetch(callbackUrl(server.redirectUri, { code: "c", state: "expected-state" }));
		expect(late.status).toBe(409);
	});

	it("rejects the wait on abort and on timeout", async () => {
		const controller = new AbortController();
		const aborted = await start<string>({ signal: controller.signal });
		controller.abort();
		await expect(aborted.wait()).rejects.toThrow("Login cancelled");

		const timedOut = await start<string>({ timeoutMs: 10 });
		await expect(timedOut.wait()).rejects.toThrow("Example sign-in timed out");

		const alreadyAborted = new AbortController();
		alreadyAborted.abort();
		await expect(start<string>({ signal: alreadyAborted.signal })).rejects.toThrow("Login cancelled");
	});

	it("fails instead of picking another port when the requested port is taken", async () => {
		const blocker: Server = createServer();
		await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
		try {
			const address = blocker.address();
			if (!address || typeof address === "string") throw new Error("blocker did not bind to TCP");
			await expect(start<string>({ port: address.port })).rejects.toMatchObject({ code: "EADDRINUSE" });
		} finally {
			blocker.close();
		}
	});
});
