import assert from "node:assert/strict";
import test from "node:test";
import { CHANGE_SCHEME, changeDocumentKey, changeSides, changeTitle, fetchFileChange } from "../src/change-diff.ts";
import { OPEN_DIFF_MESSAGE } from "../src/panel-html.ts";

// Issue #1125: the pending change is opened in the editor's own diff view with
// `vscode.diff`. Both sides are virtual documents (nothing is written), the
// right-hand text comes from the daemon on demand, and the layout follows the
// editor's own settings: two columns when the column is wide enough, inline
// when it is not.

const SERVER = { url: "http://127.0.0.1:41001/?token=abcdef0123" };
const CHANGE = { path: "src/note.txt", before: "alpha\nbeta\n", after: "alpha\ngamma\n", created: false };

test("the two sides share the file's path and are told apart by the request id", () => {
	const sides = changeSides(CHANGE, 7);
	assert.equal(sides.left.path, "/src/note.txt");
	assert.equal(sides.right.path, "/src/note.txt");
	assert.equal(sides.left.query, "before/7");
	assert.equal(sides.right.query, "after/7");
	// A second card for the same file must not overwrite the first one's documents.
	const other = changeSides(CHANGE, 8);
	assert.notEqual(
		changeDocumentKey(sides.right.path, sides.right.query),
		changeDocumentKey(other.right.path, other.right.query),
	);
	assert.equal(CHANGE_SCHEME, "nanopi-change");
	assert.equal(OPEN_DIFF_MESSAGE, "nanopi:open-diff");
});

test("the diff tab is named after the file", () => {
	assert.equal(changeTitle("src/note.txt"), "note.txt (NanoPi change)");
	assert.equal(changeTitle("C:\\w\\note.txt"), "note.txt (NanoPi change)");
});

test("fetches both sides of one card's change with the session token", async () => {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
		calls.push({ url: String(url), init: init ?? {} });
		return Response.json(CHANGE);
	};
	const change = await fetchFileChange(
		SERVER,
		{ sessionId: "s1", requestId: 7 },
		{ fetch: fetch as unknown as typeof globalThis.fetch },
	);
	assert.deepEqual(change, CHANGE);
	assert.equal(calls[0].url, "http://127.0.0.1:41001/chat/permission/change?session_id=s1&request_id=7");
	assert.equal(new Headers(calls[0].init.headers).get("authorization"), "Bearer abcdef0123");
});

test("a card that is no longer pending comes back as undefined, not a throw", async () => {
	const gone = async (): Promise<Response> => new Response("{}", { status: 404 });
	assert.equal(
		await fetchFileChange(
			SERVER,
			{ sessionId: "s1", requestId: 1 },
			{ fetch: gone as unknown as typeof globalThis.fetch },
		),
		undefined,
	);
	const throwing = async (): Promise<Response> => {
		throw new Error("daemon is gone");
	};
	assert.equal(
		await fetchFileChange(
			SERVER,
			{ sessionId: "s1", requestId: 1 },
			{ fetch: throwing as unknown as typeof globalThis.fetch },
		),
		undefined,
	);
});

test("a server with no session token does not send a request", async () => {
	let called = false;
	const fetch = async (): Promise<Response> => {
		called = true;
		return Response.json(CHANGE);
	};
	const change = await fetchFileChange(
		{ url: "http://127.0.0.1:41001/" },
		{ sessionId: "s1", requestId: 1 },
		{ fetch: fetch as unknown as typeof globalThis.fetch },
	);
	assert.equal(change, undefined);
	assert.equal(called, false);
});
