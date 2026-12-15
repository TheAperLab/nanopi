/**
 * Loopback OAuth redirect handler shared by the browser sign-in flows.
 *
 * NOTE: This module uses node:http. It is only reachable through the lazily
 * loaded OAuth flow modules, never from browser-facing entry points.
 */

import { createServer, type ServerResponse } from "node:http";
import { oauthErrorHtml, oauthSuccessHtml } from "../../utils/oauth-page.ts";

export interface OAuthCallbackServerOptions<T> {
	/** Provider name used on the browser page, for example `OpenAI`. */
	providerName: string;
	/** Address to listen on. */
	host: string;
	/** Port to listen on; `0` picks a free port. */
	port: number;
	path: string;
	/** Local origin the browser page is served from. `*` allows any, the default when omitted. */
	pageOrigin?: string;
	/** Host in `redirectUri` when it differs from `host`, for example `localhost`. */
	redirectHost?: string;
	/**
	 * Expected `state` parameter. Omit when the provider does not send one. A matcher covers providers
	 * that decorate the echoed value, such as ChatGPT appending an onboarding suffix.
	 */
	state?: string | ((state: string | null) => boolean);
	/**
	 * Extra callback check that runs after the path, state, and code checks. Return the message to
	 * show on the browser page. The callback is not claimed, so a stray one cannot end the login.
	 */
	invalidCallbackMessage?: (url: URL) => string | undefined;
	/**
	 * Finishes the sign-in with the received code before the browser page is sent, so the page can
	 * show exchange failures. Pass `async (code) => code` to exchange the code later. The second
	 * argument is the full callback URL, for flows whose callback carries more than the code.
	 */
	complete: (code: string, url: URL) => Promise<T>;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface OAuthCallbackServer<T> {
	redirectUri: string;
	/**
	 * Resolves with the result of `complete`, or `undefined` after `cancel()`. Rejects when the provider
	 * redirects with an error, `complete` fails, the signal aborts, or the timeout elapses.
	 */
	wait(): Promise<T | undefined>;
	/** Stop waiting for the browser unless a callback is already being completed. */
	cancel(): void;
	close(): void;
}

function sendPage(response: ServerResponse, status: number, html: string, pageOrigin: string): void {
	response.writeHead(status, {
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
		// The page is a status message, not an origin. A provider that hides its callback in an
		// embedded frame (Anthropic does) only renders a page whose `frame-ancestors` allows it.
		// `style-src` stays inline for the page's single <style>; scripts are not used at all.
		"content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors ${pageOrigin}`,
	});
	response.end(html);
}

export async function startOAuthCallbackServer<T>(
	options: OAuthCallbackServerOptions<T>,
): Promise<OAuthCallbackServer<T>> {
	const { providerName, signal } = options;
	const pageOrigin = options.pageOrigin ?? "*";
	const expectedState = options.state;
	const acceptState =
		expectedState === undefined
			? undefined
			: typeof expectedState === "function"
				? expectedState
				: (received: string | null) => received === expectedState;
	if (signal?.aborted) throw new Error("Login cancelled");

	let resolveWait: (value: T | undefined) => void = () => {};
	let rejectWait: (error: Error) => void = () => {};
	const waitPromise = new Promise<T | undefined>((resolve, reject) => {
		resolveWait = resolve;
		rejectWait = reject;
	});
	// A cancelled or closed wait may never be observed.
	waitPromise.catch(() => undefined);

	let claimed = false;
	let settled = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const onAbort = () => finish({ error: new Error("Login cancelled") });
	const finish = (result: { value: T | undefined } | { error: Error }): void => {
		if (settled) return;
		settled = true;
		if (timer) clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		if ("error" in result) rejectWait(result.error);
		else resolveWait(result.value);
	};

	const server = createServer((request, response) => {
		void (async () => {
			const url = new URL(request.url ?? "/", "http://localhost");
			if (request.method !== "GET" || url.pathname !== options.path) {
				sendPage(response, 404, oauthErrorHtml("Callback route not found."), pageOrigin);
				return;
			}
			if (acceptState && !acceptState(url.searchParams.get("state"))) {
				sendPage(response, 400, oauthErrorHtml("State mismatch."), pageOrigin);
				return;
			}
			if (claimed || settled) {
				sendPage(response, 409, oauthErrorHtml("This sign-in has already been handled."), pageOrigin);
				return;
			}
			const error = url.searchParams.get("error");
			if (error) {
				const description = url.searchParams.get("error_description") ?? error;
				sendPage(response, 400, oauthErrorHtml(`${providerName} authorization failed.`, description), pageOrigin);
				finish({ error: new Error(`${providerName} authorization failed: ${description}`) });
				return;
			}
			const code = url.searchParams.get("code");
			if (!code) {
				sendPage(response, 400, oauthErrorHtml("Missing authorization code."), pageOrigin);
				return;
			}
			const rejection = options.invalidCallbackMessage?.(url);
			if (rejection) {
				sendPage(response, 400, oauthErrorHtml(rejection), pageOrigin);
				return;
			}
			claimed = true;
			try {
				const value = await options.complete(code, url);
				sendPage(
					response,
					200,
					oauthSuccessHtml(`Signed in to ${providerName}. You may now close this page.`),
					pageOrigin,
				);
				finish({ value });
			} catch (error) {
				const failure = error instanceof Error ? error : new Error(String(error));
				sendPage(response, 502, oauthErrorHtml(`${providerName} sign-in failed.`, failure.message), pageOrigin);
				finish({ error: failure });
			}
		})();
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port, options.host, () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("OAuth callback server did not bind to TCP");
	}

	server.on("error", (error) => finish({ error }));
	signal?.addEventListener("abort", onAbort, { once: true });
	if (options.timeoutMs !== undefined) {
		timer = setTimeout(() => finish({ error: new Error(`${providerName} sign-in timed out`) }), options.timeoutMs);
	}
	const redirectHost = options.redirectHost ?? options.host;
	return {
		redirectUri: `http://${redirectHost.includes(":") ? `[${redirectHost}]` : redirectHost}:${address.port}${options.path}`,
		wait: () => waitPromise,
		cancel: () => {
			if (!claimed) finish({ value: undefined });
		},
		close: () => {
			finish({ error: new Error("OAuth callback server closed") });
			server.close();
		},
	};
}
