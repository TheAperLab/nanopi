import assert from "node:assert/strict";
import { ServerResponse } from "node:http";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { IDE_ENDPOINT_ENV, startIdeChannel } from "../src/ide-channel.ts";

// Issue #1125: the channel is built by the shell when it starts the CLI child —
// a loopback listener whose URL and token go into that child's environment.
// Nothing is written to disk and no other process has the token.

test("the endpoint is a loopback url with a fresh token per channel, and it is the env var the CLI reads", async () => {
	const first = await startIdeChannel({ snapshot: { files: [] } });
	const second = await startIdeChannel({ snapshot: { files: [] } });
	try {
		const one = new URL(first.endpoint);
		const two = new URL(second.endpoint);
		assert.equal(one.hostname, "127.0.0.1");
		assert.equal(two.hostname, "127.0.0.1");
		// A port per channel, so two windows never share a listener.
		assert.notEqual(one.port, two.port);
		assert.match(one.searchParams.get("token") ?? "", /^[0-9a-f-]{36}$/);
		assert.notEqual(one.searchParams.get("token"), two.searchParams.get("token"));
		assert.equal(IDE_ENDPOINT_ENV, "NANOPI_IDE_ENDPOINT");
	} finally {
		await first.close();
		await second.close();
	}
});

test("a valid token reads the snapshot, and the snapshot is computed per request", async () => {
	let files = ["src/a.ts"];
	const channel = await startIdeChannel({ snapshot: () => ({ files, active: files[0] }) });
	try {
		const url = new URL(channel.endpoint);
		url.pathname = "/ide/context";
		const first = await fetch(url);
		assert.equal(first.status, 200);
		assert.deepEqual(await first.json(), { files: ["src/a.ts"], active: "src/a.ts" });

		files = ["src/b.ts"];
		const second = await fetch(url);
		assert.deepEqual(await second.json(), { files: ["src/b.ts"], active: "src/b.ts" });
	} finally {
		await channel.close();
	}
});

test("without the token, or with a prefix of it, nothing is served", async () => {
	const channel = await startIdeChannel({ snapshot: { files: ["src/a.ts"] } });
	try {
		const url = new URL(channel.endpoint);
		url.pathname = "/ide/context";
		const bare = new URL(url);
		bare.search = "";
		const wrong = new URL(url);
		wrong.searchParams.set("token", (url.searchParams.get("token") ?? "").slice(0, 8));
		for (const target of [bare, wrong]) {
			const response = await fetch(target);
			assert.equal(response.status, 404);
			assert.deepEqual(await response.json(), { error: "not found" });
		}
	} finally {
		await channel.close();
	}
});

test("a snapshot that throws is a 500, not an empty list", async () => {
	const channel = await startIdeChannel({
		snapshot: () => {
			throw new Error("no editor");
		},
	});
	try {
		const url = new URL(channel.endpoint);
		url.pathname = "/ide/context";
		const response = await fetch(url);
		assert.equal(response.status, 500);
		assert.match(JSON.stringify(await response.json()), /no editor/);
	} finally {
		await channel.close();
	}
});

test("closing the channel stops the listener", async () => {
	const channel = await startIdeChannel({ snapshot: { files: [] } });
	const url = new URL(channel.endpoint);
	url.pathname = "/ide/context";
	await channel.close();
	await assert.rejects(() => fetch(url));
});

// Issue #1132: the channel also pushes. A session that holds the event stream
// sees the editor's tabs and caret without polling, and the snapshot it gets on
// each event is the one the editor computes at that moment — nothing is cached
// in the channel.
test("the event stream opens with the snapshot and pushes a new one on notify", async () => {
	let files = ["src/a.ts"];
	const channel = await startIdeChannel({ snapshot: () => ({ files, active: files[0] }) });
	try {
		const url = new URL(channel.endpoint);
		url.pathname = "/ide/context/events";
		const stream = await fetch(url);
		assert.equal(stream.status, 200);
		assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
		const reader = stream.body!.getReader();
		const decoder = new TextDecoder();
		const frames: unknown[] = [];
		const readOne = async () => {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				frames.push(...parseFrames(decoder.decode(value, { stream: true })));
				if (frames.length > 0) return;
			}
		};
		await readOne();
		assert.deepEqual(frames.shift(), { files: ["src/a.ts"], active: "src/a.ts" });

		files = ["src/b.ts"];
		channel.notify();
		while (frames.length === 0) {
			const { done, value } = await reader.read();
			if (done) break;
			frames.push(...parseFrames(decoder.decode(value, { stream: true })));
		}
		assert.deepEqual(frames.shift(), { files: ["src/b.ts"], active: "src/b.ts" });
	} finally {
		await channel.close();
	}
});

test("the event stream is behind the same token as the pull", async () => {
	const channel = await startIdeChannel({ snapshot: { files: ["src/a.ts"] } });
	try {
		const url = new URL(channel.endpoint);
		url.pathname = "/ide/context/events";
		url.searchParams.delete("token");
		const response = await fetch(url);
		assert.equal(response.status, 404);
	} finally {
		await channel.close();
	}
});

test("closing the channel ends the open streams", async () => {
	const channel = await startIdeChannel({ snapshot: { files: ["src/a.ts"] } });
	const url = new URL(channel.endpoint);
	url.pathname = "/ide/context/events";
	const response = await fetch(url);
	const reader = response.body!.getReader();
	await reader.read();
	const closed = channel.close();
	const after = await reader.read();
	assert.equal(after.done, true);
	await closed;
});

test("a blocked subscriber receives only the latest queued snapshot after draining", async (t) => {
	const write = ServerResponse.prototype.write;
	let subscriber: ServerResponse | undefined;
	const frames: unknown[] = [];
	t.mock.method(ServerResponse.prototype, "write", function (this: ServerResponse, ...args: Parameters<typeof write>) {
		const result = write.apply(this, args);
		if (!this.req.url?.startsWith("/ide/context/events?")) return result;
		frames.push(...parseFrames(String(args[0])));
		if (subscriber) return result;
		subscriber = this;
		return false;
	});
	let file = "initial.ts";
	const channel = await startIdeChannel({ snapshot: () => ({ files: [file] }) });
	try {
		const url = new URL(channel.endpoint);
		url.pathname = "/ide/context/events";
		const response = await fetch(url);
		assert.ok(subscriber);
		for (const name of ["one.ts", "two.ts", "latest.ts"]) {
			file = name;
			channel.notify();
			await setImmediate();
		}
		assert.deepEqual(frames, [{ files: ["initial.ts"] }]);
		subscriber.emit("drain");
		assert.deepEqual(frames, [{ files: ["initial.ts"] }, { files: ["latest.ts"] }]);
		await response.body?.cancel();
	} finally {
		await channel.close();
	}
});

/** The `data:` payloads of every complete SSE frame in one chunk. */
function parseFrames(chunk: string): unknown[] {
	return chunk
		.split("\n\n")
		.map((frame) => frame.trim())
		.filter((frame) => frame.startsWith("data:"))
		.map((frame) => JSON.parse(frame.slice("data:".length).trim()) as unknown);
}
