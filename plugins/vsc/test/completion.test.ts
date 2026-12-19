import assert from "node:assert/strict";
import test from "node:test";
import { MAX_PREFIX_CHARS, MAX_SUFFIX_CHARS, promptAround, requestCompletion } from "../src/completion.ts";

// The completion client is the extension's half of editor inline completion:
// it trims the document around the cursor and posts `{prefix, suffix}` to the
// workspace's webui server with the session bearer token from the launch URL.

const SERVER = { url: "http://127.0.0.1:41001/?token=abcdef0123" };

test("promptAround keeps the text before the cursor and a bounded suffix", () => {
	const text = `${"a".repeat(MAX_PREFIX_CHARS + 100)}${"b".repeat(MAX_SUFFIX_CHARS + 100)}`;
	const offset = MAX_PREFIX_CHARS + 100;
	const prompt = promptAround(text, offset);
	assert.equal(prompt.prefix.length, MAX_PREFIX_CHARS);
	assert.ok(prompt.prefix.endsWith("a"));
	assert.equal(prompt.suffix.length, MAX_SUFFIX_CHARS);
	assert.ok(prompt.suffix.startsWith("b"));
});

test("posts prefix and suffix with the session token and returns the text", async () => {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
		calls.push({ url: String(url), init: init ?? {} });
		return Response.json({ text: "return a + b;", source: "github-copilot" });
	};
	const result = await requestCompletion(
		SERVER,
		{ prefix: "function add(a, b) {", suffix: "\n}" },
		{ fetch: fetch as typeof globalThis.fetch },
	);
	assert.equal(result.text, "return a + b;");
	assert.equal(result.source, "github-copilot");
	assert.equal(calls[0].url, "http://127.0.0.1:41001/completions");
	const headers = new Headers(calls[0].init.headers);
	assert.equal(headers.get("authorization"), "Bearer abcdef0123");
	assert.deepEqual(JSON.parse(String(calls[0].init.body)), { prefix: "function add(a, b) {", suffix: "\n}" });
});

test("posts to the route for the selected provider", async () => {
	for (const provider of ["devin", "openai", "github-copilot"] as const) {
		const fetch: typeof globalThis.fetch = async (url) => {
			assert.equal(String(url), `http://127.0.0.1:41001/completions/${provider}`);
			return Response.json({ text: "return a + b;" });
		};
		const result = await requestCompletion(SERVER, { prefix: "x", suffix: "" }, { provider, fetch });
		assert.equal(result.text, "return a + b;");
	}
});

// Issue #1105: Kiro's CodeWhisperer completion route wants the file name and the
// language; they ride along when the caller knows them, and are left out
// otherwise so a provider that ignores them sees the same body as before.
test("forwards the file name and language when the editor knows them", async () => {
	const calls: Array<{ init: RequestInit }> = [];
	const fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
		calls.push({ init: init ?? {} });
		return Response.json({ text: "return a + b;", source: "kiro" });
	};
	await requestCompletion(
		SERVER,
		{ prefix: "x", suffix: "", filename: "src/add.ts", language: "typescript" },
		{ fetch: fetch as typeof globalThis.fetch },
	);
	assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
		prefix: "x",
		suffix: "",
		filename: "src/add.ts",
		language: "typescript",
	});
});

test("a server error comes back as an empty suggestion with the reason, not a throw", async () => {
	const fetch = async (): Promise<Response> => Response.json({ text: "", error: "No GitHub sign-in" });
	const result = await requestCompletion(
		SERVER,
		{ prefix: "x", suffix: "" },
		{ fetch: fetch as typeof globalThis.fetch },
	);
	assert.equal(result.text, "");
	assert.equal(result.error, "No GitHub sign-in");
});

test("an aborted request is silent", async () => {
	const controller = new AbortController();
	controller.abort();
	const fetch = async (): Promise<Response> => {
		throw Object.assign(new Error("aborted"), { name: "AbortError" });
	};
	const result = await requestCompletion(
		SERVER,
		{ prefix: "x", suffix: "" },
		{ fetch: fetch as typeof globalThis.fetch, signal: controller.signal },
	);
	assert.equal(result.text, "");
	assert.equal(result.error, undefined);
});
