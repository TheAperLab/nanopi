import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamSimple } from "../src/api/devin-connect.ts";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { devinOAuth } from "../src/auth/oauth/devin.ts";
import type { ProviderAuthInteraction } from "../src/auth/types.ts";
import { DEVIN_CATALOG_ENDPOINTS } from "../src/devin/catalog.ts";
import { bytesField, decodeProto, messageField, uintField } from "../src/devin/connect-wire.ts";
import { DEVIN_CONNECT_URL } from "../src/devin/endpoint.ts";
import { createModels } from "../src/models.ts";
import { devinProvider } from "../src/providers/devin.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { isModelType } from "../src/utils/model-operations.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const nativeFetch = globalThis.fetch;
const tokenUrl = "https://api.devin.ai/auth/cli/token";
const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
const controllers: AbortController[] = [];

function jwt(claims: object) {
	return `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`;
}
const token = `devin-session-token$${jwt({ sub: "test-account" })}`;

function signIn() {
	const controller = new AbortController();
	controllers.push(controller);
	const authorization = Promise.withResolvers<URL>();
	const interaction: ProviderAuthInteraction = {
		signal: controller.signal,
		prompt: async () => {
			throw new Error("Devin uses the browser callback only");
		},
		notify(event) {
			if (event.type === "auth_url") authorization.resolve(new URL(event.url));
		},
	};
	return { interaction, authorize: authorization.promise, controller };
}

function callback(url: URL, correctState = true) {
	const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
	redirect.searchParams.set("state", correctState ? (url.searchParams.get("state") ?? "") : "wrong-state");
	redirect.searchParams.set("code", "test-code");
	return redirect;
}

async function authorizationUrl(authorize: Promise<URL>, login: Promise<unknown>): Promise<URL> {
	const loginFailure = login.then(
		() => {
			throw new Error("Devin login completed before the auth URL");
		},
		(error: unknown) => {
			throw error;
		},
	);
	void loginFailure.catch(() => undefined);
	return Promise.race([authorize, loginFailure]);
}

function frame(flags: number, ...fields: Buffer[]): Buffer {
	const bytes = Buffer.concat(fields);
	const payload = flags & 1 ? gzipSync(bytes) : bytes;
	const header = Buffer.alloc(5);
	header[0] = flags;
	header.writeUInt32BE(payload.length, 1);
	return Buffer.concat([header, payload]);
}

function reply(...frames: Buffer[]) {
	const body = Buffer.concat(frames);
	return new Response(
		new ReadableStream({
			start(controller) {
				for (let offset = 0; offset < body.length; offset += 3)
					controller.enqueue(body.subarray(offset, offset + 3));
				controller.close();
			},
		}),
		{ headers: { "content-type": "application/connect+proto" } },
	);
}
const end = frame(2, Buffer.from("{}"));

/** A response body that yields chunks but never closes, and whose cancel never settles. */
function hangingBody(...chunks: Buffer[]): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
		},
		cancel() {
			return new Promise<void>(() => undefined);
		},
	});
}

/** Fail instead of hanging the suite if a regression waits on a never-settling cancel. */
async function settleBeforeTimeout<T>(promise: Promise<T>): Promise<T | "timeout"> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), 500);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

function submessage(fields: ReturnType<typeof decodeProto>, tag: number, index = 0) {
	const field = fields.get(tag)?.[index];
	if (!Buffer.isBuffer(field)) throw new Error(`Expected protobuf submessage ${tag}`);
	return decodeProto(field);
}

function requestFields(init: RequestInit | undefined) {
	const body = init?.body;
	if (!Buffer.isBuffer(body)) throw new Error("Expected a Connect request body");
	expect(body[0]).toBe(0);
	expect(body.readUInt32BE(1)).toBe(body.length - 5);
	return decodeProto(body.subarray(5));
}

function sweModel(): Model<"devin-connect"> {
	const candidate = devinProvider()
		.getModels()
		.find((entry) => entry.id === "swe-2");
	if (candidate?.api !== "devin-connect" || !isModelType(candidate, "chat")) {
		throw new Error("Missing built-in Devin SWE-2 model");
	}
	return candidate as Model<"devin-connect">;
}

afterEach(() => {
	for (const controller of controllers.splice(0)) controller.abort();
	vi.unstubAllGlobals();
});

// Regression for #988: sign in with Devin, then use that credential for built-in SWE models.
describe("Devin provider", () => {
	it("uses an official browser callback to sign in and stream a SWE response with the saved session", async () => {
		const { interaction, authorize } = signIn();
		const tokenFetch = vi.fn<typeof nativeFetch>(async (url, init) => {
			await Promise.resolve();
			init?.signal?.throwIfAborted();
			if (url === tokenUrl) return Response.json({ token: jwt({ sub: "test-account" }) });
			if (url === DEVIN_CATALOG_ENDPOINTS.catalog) {
				return new Response(
					new Uint8Array(messageField(1, [bytesField(22, "swe-2-medium"), uintField(18, 262_000)])),
				);
			}
			if (url === DEVIN_CATALOG_ENDPOINTS.status) return new Response(new Uint8Array());
			throw new Error(`Unexpected URL: ${String(url)}`);
		});
		vi.stubGlobal("fetch", tokenFetch);
		const credentials = new InMemoryCredentialStore();
		const models = createModels({ credentials });
		const provider = devinProvider();
		models.setProvider(provider);
		expect(provider.auth.apiKey).toBeUndefined();
		expect(provider.auth.oauth?.loginLabel).toBe("Sign in with Devin");
		const login = models.login("devin", "oauth", interaction);
		const url = await authorizationUrl(authorize, login);
		expect(`${url.origin}${url.pathname}`).toBe("https://app.devin.ai/auth/cli/continue");
		expect(url.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*\/callback$/);
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.has("client_secret")).toBe(false);
		expect(url.searchParams.has("client_id")).toBe(false);
		const refused = await nativeFetch(callback(url, false));
		expect(refused.status).toBe(400);
		expect(tokenFetch).not.toHaveBeenCalled();
		const response = await nativeFetch(callback(url));
		expect(response.status).toBe(200);
		expect(await login).toMatchObject({ type: "oauth", access: token, refresh: "" });
		expect(await credentials.read("devin")).toEqual(await login);
		const exchange = tokenFetch.mock.calls[0];
		expect(exchange?.[0]).toBe(tokenUrl);
		expect(exchange?.[1]).toMatchObject({ method: "POST", redirect: "error" });
		const body = JSON.parse(String(exchange?.[1]?.body)) as { code: string; code_verifier: string };
		expect(body.code).toBe("test-code");
		expect(createHash("sha256").update(body.code_verifier).digest("base64url")).toBe(
			url.searchParams.get("code_challenge"),
		);

		const fetch = vi.fn<typeof nativeFetch>(async () =>
			reply(frame(0, bytesField(3, "SWE reply"), uintField(5, 2)), end),
		);
		const [model] = await models.getAvailable("devin");
		expect(model.contextWindow).toBe(262_000);
		const result = await models.streamSimple(model, context, { fetch }).result();
		expect(result).toMatchObject({
			model: "swe-2",
			stopReason: "stop",
			content: [{ type: "text", text: "SWE reply" }],
		});
		expect(result.usage.cacheReported).toBeUndefined();
		expect(result.usage.cacheUnknown).toBeUndefined();
		const request = fetch.mock.calls[0];
		expect(request?.[0]).toBe(DEVIN_CONNECT_URL);
		expect(new Headers(request?.[1]?.headers).get("authorization")).toBe(`Basic ${token}-${token}`);
		const fields = requestFields(request?.[1]);
		expect(fields.get(21)).toEqual([Buffer.from("swe-2-medium")]);
		expect(submessage(fields, 8).get(3)).toEqual([262_000n]);
	});

	it("cancels the callback without attempting a token exchange", async () => {
		const { interaction, authorize, controller } = signIn();
		const fetch = vi.fn<typeof nativeFetch>();
		vi.stubGlobal("fetch", fetch);
		const login = devinOAuth.login(interaction);
		const url = await authorizationUrl(authorize, login);
		const result = expect(login).rejects.toThrow("Login cancelled");
		controller.abort();
		await result;
		expect(fetch).not.toHaveBeenCalled();
		await expect(nativeFetch(callback(url))).rejects.toThrow();
	});

	it("does not accept a token bound to a different client", async () => {
		const { interaction, authorize } = signIn();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ token: jwt({ aud: "devin-cli", sub: "test-account" }) })),
		);
		const login = devinOAuth.login(interaction);
		const url = await authorizationUrl(authorize, login);
		const result = expect(login).rejects.toThrow("client-bound credential");
		const response = await nativeFetch(callback(url));
		expect(response.status).toBe(502);
		await result;
	});

	it("rejects a legacy gateway key and an expired Devin session at auth resolution", async () => {
		const credential = {
			type: "oauth" as const,
			access: "sk-test-gateway",
			refresh: "",
			expires: Number.MAX_SAFE_INTEGER,
		};
		await expect(devinOAuth.toAuth(credential)).rejects.toThrow("not a Devin session");
		await expect(
			devinOAuth.toAuth({ ...credential, access: `devin-session-token$${jwt({ exp: 1 })}` }),
		).rejects.toThrow("expired");
	});
});

describe("Devin CLI Connect transport", () => {
	it("sends the required headers and streams split protobuf frames, reasoning and usage", async () => {
		const model = sweModel();
		const text = Buffer.from("你好");
		const fetch = vi.fn<typeof nativeFetch>(async () =>
			reply(
				frame(1, bytesField(9, "reasoning")),
				frame(0, bytesField(3, text.subarray(0, 1))),
				frame(0, bytesField(3, text.subarray(1))),
				frame(
					0,
					uintField(5, 2),
					messageField(7, [uintField(2, 10), uintField(3, 5), uintField(4, 4), uintField(5, 3)]),
				),
				end,
			),
		);
		const stream = streamSimple(model, context, {
			apiKey: token,
			fetch,
			maxTokens: 1024,
			reasoning: "high",
			sessionId: "session-1",
			headers: { Authorization: "override", Host: "not-devin.test", "X-Custom": "value" },
		});
		const events: string[] = [];
		for await (const event of stream) events.push(event.type);
		expect(events).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_end",
			"done",
		]);
		expect(await stream.result()).toMatchObject({
			stopReason: "stop",
			content: [
				{ type: "thinking", thinking: "reasoning" },
				{ type: "text", text: "你好" },
			],
			usage: {
				input: 10,
				output: 5,
				cacheWrite: 4,
				cacheRead: 3,
				cacheReported: true,
				cacheUnknown: 0,
				totalTokens: 22,
			},
		});
		const [url, init] = fetch.mock.calls[0] ?? [];
		expect(url).toBe(DEVIN_CONNECT_URL);
		expect(init).toMatchObject({ method: "POST", redirect: "error" });
		expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
			accept: "*/*",
			authorization: `Basic ${token}-${token}`,
			"connect-protocol-version": "1",
			"content-type": "application/connect+proto",
			"connect-accept-encoding": "gzip",
			"user-agent": "connect-es/2.0.0",
			"x-custom": "value",
		});
		const proto = requestFields(init);
		const metadata = submessage(proto, 1);
		expect(metadata.get(1)).toEqual([Buffer.from("nanopi")]);
		expect(metadata.get(3)).toEqual([Buffer.from(token)]);
		expect(submessage(proto, 8).get(2)).toEqual([1024n]);
		expect(proto.get(16)).toEqual([Buffer.from("session-1")]);
		expect(proto.get(21)).toEqual([Buffer.from("swe-2-high")]);
	});

	it.each([
		["reads and writes", [uintField(5, 3), uintField(4, 4)], 3, 4, true, 0],
		["absent counters", [], 0, 0, false, 10],
		["invalid counters", [bytesField(5, ""), uintField(4, Number.MAX_SAFE_INTEGER + 1)], 0, 0, false, 10],
		["explicit zero reads", [uintField(5, 0)], 0, 0, true, 0],
		["only writes", [uintField(4, 4)], 0, 4, true, 10],
		["only explicit zero writes", [uintField(4, 0)], 0, 0, true, 10],
	] as const)(
		"preserves cache usage across frames with %s",
		async (_case, fields, cacheRead, cacheWrite, cacheReported, cacheUnknown) => {
			const model = { ...sweModel(), cost: { input: 3, output: 6, cacheRead: 1, cacheWrite: 4 } };
			const fetch = vi.fn<typeof nativeFetch>(async () =>
				reply(
					frame(0, messageField(7, [uintField(2, 10), ...fields])),
					frame(0, bytesField(3, "ok"), messageField(7, [uintField(3, 5)]), uintField(5, 2)),
					end,
				),
			);
			const result = await streamSimple(model, context, { apiKey: token, fetch }).result();

			expect(result.stopReason).toBe("stop");
			expect(result.usage).toMatchObject({
				input: 10,
				output: 5,
				cacheRead,
				cacheWrite,
				cacheReported,
				cacheUnknown,
				totalTokens: 15 + cacheRead + cacheWrite,
			});
			expect(result.usage.cost.total).toBeCloseTo((3 * 10 + 6 * 5 + cacheRead + 4 * cacheWrite) / 1_000_000, 12);
		},
	);

	it("round-trips native tool calls and results without requiring the Devin CLI", async () => {
		const model = sweModel();
		const earlier: AssistantMessage = {
			role: "assistant",
			model: model.id,
			provider: "devin",
			api: "devin-connect",
			timestamp: 2,
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "prior", name: "read", arguments: { path: "a" } }],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const toolContext = normalizeContext({
			systemPrompt: "Inspect the file.",
			tools: [{ name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) }],
			messages: [
				{ role: "user", content: "open", timestamp: 1 },
				earlier,
				{
					role: "toolResult",
					toolCallId: "prior",
					toolName: "read",
					content: [{ type: "text", text: "content" }],
					isError: true,
					timestamp: 3,
				},
			],
		});
		const fetch = vi.fn<typeof nativeFetch>(async () =>
			reply(
				frame(0, messageField(6, [bytesField(1, "next"), bytesField(2, "read")])),
				frame(0, messageField(6, [bytesField(3, '{"pa')])),
				frame(0, messageField(6, [bytesField(3, 'th":"b"}')]), uintField(5, 10)),
				end,
			),
		);
		const result = await streamSimple(model, toolContext, { apiKey: token, fetch }).result();
		expect(result).toMatchObject({
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "next", name: "read", arguments: { path: "b" } }],
		});
		const proto = requestFields(fetch.mock.calls[0]?.[1]);
		expect(submessage(proto, 10).get(2)).toEqual([Buffer.from("Read a file")]);
		expect(submessage(submessage(proto, 3, 1), 6).get(1)).toEqual([Buffer.from("prior")]);
		expect(submessage(proto, 3, 2).get(7)).toEqual([Buffer.from("prior")]);
		expect(submessage(proto, 3, 2).get(9)).toEqual([1n]);
	});

	it("preserves the upstream tool argument error", async () => {
		const fetch = vi.fn<typeof nativeFetch>(async () =>
			reply(
				frame(
					0,
					messageField(6, [bytesField(1, "bad"), bytesField(2, "read"), bytesField(5, "unexpected token")]),
					uintField(5, 10),
				),
				end,
			),
		);
		expect(await streamSimple(sweModel(), context, { apiKey: token, fetch }).result()).toMatchObject({
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "bad", name: "read", arguments: {}, argumentsError: "unexpected token" }],
		});
	});

	it("never sends credentials to a different destination or uses a gateway key", async () => {
		const model = sweModel();
		const fetch = vi.fn<typeof nativeFetch>();
		const wrongHost = await streamSimple({ ...model, baseUrl: "https://test.invalid/v1" }, context, {
			apiKey: token,
			fetch,
		}).result();
		expect(wrongHost.errorMessage).toContain("only supports the official endpoint");
		const wrongKey = await streamSimple(model, context, { apiKey: "sk-test-gateway", fetch }).result();
		expect(wrongKey.errorMessage).toContain("No Devin session");
		expect(fetch).not.toHaveBeenCalled();
	});

	it("fails incomplete turns and rejects protocol errors without displaying the upstream body", async () => {
		const model = sweModel();
		const partial = frame(0, bytesField(3, "partial"), uintField(5, 2));
		const fetch = vi
			.fn<typeof nativeFetch>()
			.mockResolvedValueOnce(reply(partial))
			.mockResolvedValueOnce(
				reply(
					partial,
					frame(2, Buffer.from(JSON.stringify({ error: { code: "permission_denied", message: token } }))),
				),
			);
		expect(await streamSimple(model, context, { apiKey: token, fetch }).result()).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining("before its end frame"),
		});
		expect(await streamSimple(model, context, { apiKey: token, fetch }).result()).toMatchObject({
			stopReason: "error",
			errorMessage: "Devin Connect denied access to this model or request",
		});
	});

	it("passes the encoded request through onPayload and sends a validated replacement", async () => {
		const model = sweModel();
		const replacement = frame(0, bytesField(21, "replacement"));
		const fetch = vi.fn<typeof nativeFetch>(async () => reply(frame(0, bytesField(3, "ok"), uintField(5, 2)), end));
		const seen: unknown[] = [];
		const result = await streamSimple(model, context, {
			apiKey: token,
			fetch,
			onPayload: async (payload) => {
				seen.push(payload);
				return replacement;
			},
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(seen).toHaveLength(1);
		expect(Buffer.isBuffer(seen[0])).toBe(true);
		expect(fetch.mock.calls[0]?.[1]?.body).toEqual(replacement);
		const invalid = await streamSimple(model, context, {
			apiKey: token,
			fetch,
			onPayload: () => ({}),
		}).result();
		expect(invalid).toMatchObject({
			stopReason: "error",
			errorMessage: "Devin Connect payload replacement must be a Uint8Array",
		});
	});

	it("accepts a case-insensitive Connect media type", async () => {
		const fetch = vi.fn<typeof nativeFetch>(async () => {
			const response = reply(frame(0, bytesField(3, "ok"), uintField(5, 2)), end);
			response.headers.set("content-type", "Application/Connect+Proto; charset=utf-8");
			return response;
		});
		expect(await streamSimple(sweModel(), context, { apiKey: token, fetch }).result()).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "ok" }],
		});
	});

	it("rejects an end frame with a present but invalid error field", async () => {
		const fetch = vi.fn<typeof nativeFetch>(async () =>
			reply(frame(0, bytesField(3, "ok"), uintField(5, 2)), frame(2, Buffer.from('{"error":null}'))),
		);
		expect(await streamSimple(sweModel(), context, { apiKey: token, fetch }).result()).toMatchObject({
			stopReason: "error",
			errorMessage: "Invalid Devin Connect end frame",
		});
	});

	it("surfaces an unknown end-frame error code without echoing the upstream message", async () => {
		const fetch = vi.fn<typeof nativeFetch>(async () =>
			reply(
				frame(0, bytesField(3, "ok"), uintField(5, 2)),
				frame(2, Buffer.from(JSON.stringify({ error: { code: "model_not_found", message: token } }))),
			),
		);
		const result = await streamSimple(sweModel(), context, { apiKey: token, fetch }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Devin Connect rejected the request (code: model_not_found)");
		expect(result.errorMessage).not.toContain(token);
	});

	it("settles after the end frame when the body never finishes cancelling", async () => {
		const response = new Response(hangingBody(frame(0, bytesField(3, "ok"), uintField(5, 2)), end), {
			headers: { "content-type": "application/connect+proto" },
		});
		const settled = await settleBeforeTimeout(
			streamSimple(sweModel(), context, { apiKey: token, fetch: async () => response }).result(),
		);
		expect(settled).not.toBe("timeout");
		expect(settled).toMatchObject({ stopReason: "stop" });
	});

	it("settles when an unread response body never finishes cancelling", async () => {
		const response = new Response(hangingBody(), { headers: { "content-type": "application/json" } });
		const settled = await settleBeforeTimeout(
			streamSimple(sweModel(), context, { apiKey: token, fetch: async () => response }).result(),
		);
		expect(settled).not.toBe("timeout");
		expect(settled).toMatchObject({
			stopReason: "error",
			errorMessage: "Devin Connect did not return a protobuf stream",
		});
	});

	it("settles when a malformed frame aborts a body that never finishes cancelling", async () => {
		const badHeader = Buffer.alloc(5);
		badHeader[0] = 4;
		const response = new Response(hangingBody(badHeader), {
			headers: { "content-type": "application/connect+proto" },
		});
		const settled = await settleBeforeTimeout(
			streamSimple(sweModel(), context, { apiKey: token, fetch: async () => response }).result(),
		);
		expect(settled).not.toBe("timeout");
		expect(settled).toMatchObject({
			stopReason: "error",
			errorMessage: "Invalid Devin Connect frame header",
		});
	});

	it("finalizes usage before publishing an error end frame", async () => {
		const fetch = vi.fn<typeof nativeFetch>(async () =>
			reply(
				frame(
					0,
					bytesField(3, "partial"),
					messageField(7, [uintField(2, 10)]),
					messageField(7, [uintField(3, 5)]),
					uintField(5, 2),
				),
				frame(2, Buffer.from(JSON.stringify({ error: { code: "unavailable" } }))),
			),
		);
		expect(await streamSimple(sweModel(), context, { apiKey: token, fetch }).result()).toMatchObject({
			stopReason: "error",
			errorMessage: "Devin Connect is temporarily unavailable",
			usage: { input: 10, output: 5, cacheReported: false, cacheUnknown: 10, totalTokens: 15 },
		});
	});

	it("stops waiting for onPayload when the request is aborted", async () => {
		const controller = new AbortController();
		const fetch = vi.fn<typeof nativeFetch>(async () => reply(frame(0, bytesField(3, "ok"), uintField(5, 2)), end));
		const settled = await settleBeforeTimeout(
			streamSimple(sweModel(), context, {
				apiKey: token,
				fetch,
				signal: controller.signal,
				onPayload: () => {
					setTimeout(() => controller.abort(), 10);
					return new Promise<undefined>(() => undefined);
				},
			}).result(),
		);
		expect(settled).not.toBe("timeout");
		expect(settled).toMatchObject({ stopReason: "aborted", errorMessage: "Request aborted" });
		expect(fetch).not.toHaveBeenCalled();
	});

	it("stops waiting for onResponse when the request is aborted", async () => {
		const controller = new AbortController();
		const fetch = vi.fn<typeof nativeFetch>(async () => reply(frame(0, bytesField(3, "ok"), uintField(5, 2)), end));
		const settled = await settleBeforeTimeout(
			streamSimple(sweModel(), context, {
				apiKey: token,
				fetch,
				signal: controller.signal,
				onResponse: () => {
					setTimeout(() => controller.abort(), 10);
					return new Promise<void>(() => undefined);
				},
			}).result(),
		);
		expect(settled).not.toBe("timeout");
		expect(settled).toMatchObject({ stopReason: "aborted", errorMessage: "Request aborted" });
	});

	it("does not send an onPayload mutation when the hook returns undefined", async () => {
		const model = sweModel();
		const fetch = vi.fn<typeof nativeFetch>(async () => reply(frame(0, bytesField(3, "ok"), uintField(5, 2)), end));
		let originalLength = 0;
		const onPayload = (payload: unknown) => {
			const body = payload as Buffer;
			originalLength = body.readUInt32BE(1);
			body.writeUInt32BE(originalLength + 1, 1);
			return undefined;
		};
		expect(await streamSimple(model, context, { apiKey: token, fetch, onPayload }).result()).toMatchObject({
			stopReason: "stop",
		});
		const sent = fetch.mock.calls[0]?.[1]?.body;
		expect(Buffer.isBuffer(sent)).toBe(true);
		expect((sent as Buffer).readUInt32BE(1)).toBe(originalLength);
	});

	it("stops waiting for a custom fetch when the request is aborted", async () => {
		const controller = new AbortController();
		const fetch = vi.fn<typeof nativeFetch>(async () => {
			setTimeout(() => controller.abort(), 10);
			return new Promise<Response>(() => undefined);
		});
		const settled = await settleBeforeTimeout(
			streamSimple(sweModel(), context, { apiKey: token, fetch, signal: controller.signal }).result(),
		);
		expect(settled).not.toBe("timeout");
		expect(settled).toMatchObject({ stopReason: "aborted", errorMessage: "Request aborted" });
	});

	it("validates the envelope of an onPayload replacement", async () => {
		const model = sweModel();
		const fetch = vi.fn<typeof nativeFetch>();
		const oversized = Buffer.alloc(5);
		oversized.writeUInt32BE(16 * 1024 * 1024 + 1, 1);
		expect(
			await streamSimple(model, context, { apiKey: token, fetch, onPayload: () => oversized }).result(),
		).toMatchObject({
			stopReason: "error",
			errorMessage: "Devin Connect request is too large",
		});
		const mismatched = Buffer.alloc(6);
		mismatched.writeUInt32BE(2, 1);
		expect(
			await streamSimple(model, context, { apiKey: token, fetch, onPayload: () => mismatched }).result(),
		).toMatchObject({
			stopReason: "error",
			errorMessage: "Invalid Devin Connect request frame",
		});
		expect(await streamSimple(model, context, { apiKey: token, fetch, onPayload: () => end }).result()).toMatchObject(
			{
				stopReason: "error",
				errorMessage: "Invalid Devin Connect request frame",
			},
		);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("rejects tool choices outside the provider-neutral contract", async () => {
		const model = sweModel();
		const fetch = vi.fn<typeof nativeFetch>();
		const required = {
			apiKey: token,
			fetch,
			toolChoice: "required",
		} as unknown as Parameters<typeof streamSimple>[2];
		expect(await streamSimple(model, context, required).result()).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining('does not support toolChoice "required"'),
		});
		const named = {
			apiKey: token,
			fetch,
			toolChoice: { type: "tool", name: "read" },
		} as unknown as Parameters<typeof streamSimple>[2];
		expect(await streamSimple(model, context, named).result()).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining("does not support toolChoice"),
		});
		expect(fetch).not.toHaveBeenCalled();
	});

	it("rechecks the session after an async onPayload", async () => {
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			const expiring = `devin-session-token$${jwt({ sub: "test-account", exp: Math.floor(now / 1000) + 60 })}`;
			const fetch = vi.fn<typeof nativeFetch>();
			expect(
				await streamSimple(sweModel(), context, {
					apiKey: expiring,
					fetch,
					onPayload: () => {
						clock.mockReturnValue(now + 120_000);
						return undefined;
					},
				}).result(),
			).toMatchObject({
				stopReason: "error",
				errorMessage: expect.stringContaining("expired"),
			});
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			clock.mockRestore();
		}
	});

	it("stops reading when the signal aborts a stalled body", async () => {
		const controller = new AbortController();
		const body = new ReadableStream<Uint8Array>({
			start() {
				setTimeout(() => controller.abort(), 10);
			},
		});
		const response = new Response(body, { headers: { "content-type": "application/connect+proto" } });
		const settled = await settleBeforeTimeout(
			streamSimple(sweModel(), context, {
				apiKey: token,
				fetch: async () => response,
				signal: controller.signal,
			}).result(),
		);
		expect(settled).not.toBe("timeout");
		expect(settled).toMatchObject({ stopReason: "aborted", errorMessage: "Request aborted" });
	});
});
