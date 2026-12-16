import { afterEach, expect, it, vi } from "vitest";
import { loginGitHubDevice } from "../src/utils/github-device-login.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("polls GitHub for a user credential without requesting a Copilot model token", async () => {
	vi.useFakeTimers();
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(
			Response.json({ device_code: "test-device-code", user_code: "ABCD-EFGH", interval: 1, expires_in: 30 }),
		)
		.mockResolvedValueOnce(Response.json({ error: "authorization_pending" }))
		.mockResolvedValueOnce(Response.json({ access_token: "gho_test_user_credential" }));
	vi.stubGlobal("fetch", fetch);
	const signal = new AbortController().signal;
	const onCode = vi.fn();

	const login = loginGitHubDevice(signal, onCode);
	const result = expect(login).resolves.toBe("gho_test_user_credential");
	await vi.advanceTimersByTimeAsync(2000);
	await result;

	expect(onCode).toHaveBeenCalledExactlyOnceWith("ABCD-EFGH");
	expect(fetch.mock.calls.map(([url]) => url)).toEqual([
		"https://github.com/login/device/code",
		"https://github.com/login/oauth/access_token",
		"https://github.com/login/oauth/access_token",
	]);
	for (const [, request] of fetch.mock.calls) {
		expect(request).toMatchObject({ method: "POST", redirect: "error", signal });
	}
});

it("omits the response body from device sign-in errors", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response("gho_secret_response", { status: 403 })),
	);

	await expect(loginGitHubDevice(new AbortController().signal, vi.fn())).rejects.toThrow(
		/^GitHub device sign-in returned HTTP 403$/u,
	);
});
