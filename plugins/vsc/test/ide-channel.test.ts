import assert from "node:assert/strict";
import test from "node:test";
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
