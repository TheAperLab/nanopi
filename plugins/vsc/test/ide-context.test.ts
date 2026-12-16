import assert from "node:assert/strict";
import test from "node:test";
import { buildIdeContext, ideContextKey, MAX_IDE_CONTEXT_FILES, postIdeContext } from "../src/ide-context.ts";

// The shell reports the editor's open files to the workspace daemon, which
// attaches the last snapshot to the next turn's prompt. These cases cover the
// snapshot shape and the post.

const SERVER = { url: "http://127.0.0.1:41001/?token=abcdef0123" };

test("the active file comes first and duplicates collapse", () => {
	assert.deepEqual(buildIdeContext(["src/a.ts", "src/b.ts"], "src/b.ts"), {
		files: ["src/b.ts", "src/a.ts"],
		active: "src/b.ts",
	});
	assert.deepEqual(buildIdeContext(["src/a.ts", "src/a.ts"], undefined), { files: ["src/a.ts"] });
});

// PR #1126 review: an empty list is a report, not "nothing to send". The daemon
// keeps the last snapshot until a post replaces it, so closing the last editor
// has to post `{ files: [] }` or the model keeps seeing the file the user closed.
test("closing every editor still reports an empty list, which is what clears the daemon", () => {
	assert.deepEqual(buildIdeContext([], undefined), { files: [] });
	assert.deepEqual(buildIdeContext([], "src/gone.ts"), { files: [] });
	// An active file the list does not carry is dropped, not sent as a dangling name.
	assert.deepEqual(buildIdeContext(["src/a.ts"], "src/gone.ts"), { files: ["src/a.ts"] });
});

// PR #1126 review: the record of what was posted has to name the daemon it went
// to. A panel reopened in the same folder talks to a new child whose bridge is
// empty, and the same snapshot must be sent to it again.
test("what counts as already posted is per daemon, not per snapshot", () => {
	const snapshot = buildIdeContext(["src/a.ts"], "src/a.ts");
	const first = ideContextKey({ url: "http://127.0.0.1:41001/?token=abcdef0123" }, snapshot);
	const second = ideContextKey({ url: "http://127.0.0.1:41002/?token=abcdef0123" }, snapshot);
	assert.notEqual(first, second);
	assert.equal(first, ideContextKey({ url: "http://127.0.0.1:41001/?token=abcdef0123" }, snapshot));
	assert.notEqual(
		first,
		ideContextKey({ url: "http://127.0.0.1:41001/?token=abcdef0123" }, buildIdeContext([], undefined)),
	);
});

test("the list is capped at what the daemon accepts", () => {
	const files = Array.from({ length: MAX_IDE_CONTEXT_FILES + 5 }, (_, index) => `f${index}.ts`);
	assert.equal(buildIdeContext(files, undefined)?.files.length, MAX_IDE_CONTEXT_FILES);
});

test("posts the snapshot with the session token and reports the outcome", async () => {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
		calls.push({ url: String(url), init: init ?? {} });
		return Response.json({ ok: true });
	};
	const ok = await postIdeContext(
		SERVER,
		{ files: ["src/a.ts"], active: "src/a.ts" },
		{
			fetch: fetch as typeof globalThis.fetch,
		},
	);
	assert.equal(ok, true);
	assert.equal(calls[0].url, "http://127.0.0.1:41001/ide/context");
	const headers = new Headers(calls[0].init.headers);
	assert.equal(headers.get("authorization"), "Bearer abcdef0123");
	assert.deepEqual(JSON.parse(String(calls[0].init.body)), { files: ["src/a.ts"], active: "src/a.ts" });
});

test("a failed post is false, not a throw", async () => {
	const fetch = async (): Promise<Response> => {
		throw new Error("daemon is gone");
	};
	assert.equal(await postIdeContext(SERVER, { files: ["a.ts"] }, { fetch: fetch as typeof globalThis.fetch }), false);
});
