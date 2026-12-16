import assert from "node:assert/strict";
import test from "node:test";
import {
	acceptedContent,
	answerPendingChange,
	CHANGE_SCHEME,
	changeDocumentKey,
	changeSides,
	changeTitle,
	fetchFileChange,
	OpenDiffs,
	sendAcceptedContent,
} from "../src/change-diff.ts";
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

// Issue #1132: the diff view answers the card. Accept approves this call alone
// (the user approved the file in front of them, not the tool for the session),
// cancel rejects it, and an accept carries the text the user left in the
// writable side when they edited it.
test("accept answers allow_once and cancel answers deny, with the same bearer token", async () => {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
		calls.push({ url: String(url), init: init ?? {} });
		return Response.json({ success: true });
	};
	const stub = fetch as unknown as typeof globalThis.fetch;
	assert.equal(
		await answerPendingChange(SERVER, { sessionId: "s1", requestId: 7 }, { decision: "allow_once" }, { fetch: stub }),
		true,
	);
	assert.equal(
		await answerPendingChange(SERVER, { sessionId: "s1", requestId: 7 }, { decision: "deny" }, { fetch: stub }),
		true,
	);
	assert.equal(calls[0].url, "http://127.0.0.1:41001/chat/permission");
	assert.equal(calls[0].init.method, "POST");
	assert.equal(new Headers(calls[0].init.headers).get("authorization"), "Bearer abcdef0123");
	assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
		session_id: "s1",
		request_id: 7,
		decision: "allow_once",
	});
	assert.deepEqual(JSON.parse(String(calls[1].init.body)), { session_id: "s1", request_id: 7, decision: "deny" });
});

test("an edited right-hand side travels with the approval, an unedited one does not", async () => {
	const bodies: unknown[] = [];
	const fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
		bodies.push(JSON.parse(String(init?.body)));
		return Response.json({ success: true });
	};
	const stub = fetch as unknown as typeof globalThis.fetch;
	assert.equal(acceptedContent("alpha\n", "alpha\n"), undefined);
	assert.equal(acceptedContent("alpha\n", "alpha\nbeta\n"), "alpha\nbeta\n");
	await answerPendingChange(
		SERVER,
		{ sessionId: "s1", requestId: 7 },
		{ decision: "allow_once", content: "alpha\nbeta\n" },
		{ fetch: stub },
	);
	assert.deepEqual(bodies[0], {
		session_id: "s1",
		request_id: 7,
		decision: "allow_once",
		content: "alpha\nbeta\n",
	});
});

test("a card that is already answered comes back false, not a throw", async () => {
	const stale = async (): Promise<Response> => Response.json({ success: false });
	const throwing = async (): Promise<Response> => {
		throw new Error("daemon is gone");
	};
	assert.equal(
		await answerPendingChange(
			SERVER,
			{ sessionId: "s1", requestId: 7 },
			{ decision: "allow_once" },
			{ fetch: stale as unknown as typeof globalThis.fetch },
		),
		false,
	);
	assert.equal(
		await answerPendingChange(
			SERVER,
			{ sessionId: "s1", requestId: 7 },
			{ decision: "deny" },
			{ fetch: throwing as unknown as typeof globalThis.fetch },
		),
		false,
	);
});

// PR #1139 review: the right-hand document is reopened from the path and query
// the diff was built with, not by splitting the document key back apart.
test("an opened diff keeps the right-hand document's path and query", () => {
	const diffs = new OpenDiffs();
	const sides = changeSides(CHANGE, 7);
	const diff = {
		leftKey: changeDocumentKey(sides.left.path, sides.left.query),
		rightKey: changeDocumentKey(sides.right.path, sides.right.query),
		right: sides.right,
		folder: "/w",
		identity: { sessionId: "s1", requestId: 7 },
		title: changeTitle(CHANGE.path),
		proposed: CHANGE.after,
		before: CHANGE.before,
	};
	diffs.add(diff);
	assert.deepEqual(diffs.find(diff.rightKey)?.right, { path: "/src/note.txt", query: "after/7" });
});

test("either side of an opened diff finds the card it answers, and a removed one is gone", () => {
	const diffs = new OpenDiffs();
	const diff = {
		leftKey: changeDocumentKey("/src/note.txt", "before/7"),
		rightKey: changeDocumentKey("/src/note.txt", "after/7"),
		right: { path: "/src/note.txt", query: "after/7" },
		folder: "/w",
		identity: { sessionId: "s1", requestId: 7 },
		title: "note.txt (NanoPi change)",
		proposed: "alpha\ngamma\n",
		before: "alpha\nbeta\n",
	};
	diffs.add(diff);
	assert.equal(diffs.size, 1);
	assert.equal(diffs.find(diff.leftKey), diff);
	assert.equal(diffs.find(diff.rightKey), diff);
	assert.equal(diffs.find(changeDocumentKey("/src/note.txt", "after/8")), undefined);
	diffs.remove(diff);
	assert.equal(diffs.size, 0);
	assert.equal(diffs.find(diff.rightKey), undefined);
});

// PR #1139 review: the accepted text was only recorded when a prompt answer
// carried it. A call the gate lets through on its own (the tool was allowed for
// the session, or the model judged the class) has no prompt to answer, so the
// text was dropped and the model's version ran. The call's id travels with the
// change, and the text goes in against it with no prompt involved.
test("the change carries the call's id, and the text is filed against it", async () => {
	const fetched = async (): Promise<Response> => Response.json({ ...CHANGE, call_id: "call-7" });
	const change = await fetchFileChange(
		SERVER,
		{ sessionId: "s1", requestId: 7 },
		{
			fetch: fetched as unknown as typeof globalThis.fetch,
		},
	);
	assert.equal(change?.callId, "call-7");

	const calls: Array<{ url: string; init: RequestInit }> = [];
	const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
		calls.push({ url: String(url), init: init ?? {} });
		return Response.json({ success: true });
	};
	const stub = fetch as unknown as typeof globalThis.fetch;
	assert.equal(await sendAcceptedContent(SERVER, "call-7", "alpha\ndelta\n", "s1", { fetch: stub }), true);
	assert.equal(calls[0].url, "http://127.0.0.1:41001/chat/permission/content");
	assert.equal(calls[0].init.method, "POST");
	assert.equal(new Headers(calls[0].init.headers).get("authorization"), "Bearer abcdef0123");
	assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
		session_id: "s1",
		call_id: "call-7",
		content: "alpha\ndelta\n",
	});
});

// PR #1139 review: the left side of the diff travels with the text. The daemon
// cannot otherwise tell that the file moved since the user looked at it, and
// the accepted text would be laid over a version nobody saw.
test("the answer carries the left side of the diff the user approved", async () => {
	const bodies: unknown[] = [];
	const fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
		bodies.push(JSON.parse(String(init?.body)));
		return Response.json({ success: true });
	};
	const stub = fetch as unknown as typeof globalThis.fetch;
	await answerPendingChange(
		SERVER,
		{ sessionId: "s1", requestId: 7 },
		{ decision: "allow_once", content: "alpha\ndelta\n", shown: "alpha\nbeta\n" },
		{ fetch: stub },
	);
	assert.deepEqual(bodies[0], {
		session_id: "s1",
		request_id: 7,
		decision: "allow_once",
		content: "alpha\ndelta\n",
		shown: "alpha\nbeta\n",
	});
	// A rejection carries it too, for the same reason.
	await answerPendingChange(
		SERVER,
		{ sessionId: "s1", requestId: 7 },
		{ decision: "deny", content: "alpha\ndelta\n", shown: "alpha\nbeta\n" },
		{ fetch: stub },
	);
	assert.deepEqual(bodies[1], {
		session_id: "s1",
		request_id: 7,
		decision: "deny",
		content: "alpha\ndelta\n",
		shown: "alpha\nbeta\n",
	});
	// No text means no left side either: nothing is being applied.
	await answerPendingChange(SERVER, { sessionId: "s1", requestId: 7 }, { decision: "deny" }, { fetch: stub });
	assert.deepEqual(bodies[2], { session_id: "s1", request_id: 7, decision: "deny" });
});

test("the content route answers false for a session that is gone, not a throw", async () => {
	const missing = async (): Promise<Response> => Response.json({ error: "no session has that id" }, { status: 404 });
	const throwing = async (): Promise<Response> => {
		throw new Error("daemon is gone");
	};
	assert.equal(
		await sendAcceptedContent(SERVER, "call-7", "x", "s1", {
			fetch: missing as unknown as typeof globalThis.fetch,
		}),
		false,
	);
	assert.equal(
		await sendAcceptedContent(SERVER, "call-7", "x", "s1", {
			fetch: throwing as unknown as typeof globalThis.fetch,
		}),
		false,
	);
});
