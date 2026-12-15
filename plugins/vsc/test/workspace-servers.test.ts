import assert from "node:assert/strict";
import test from "node:test";
import type { WebuiServer } from "../src/supervisor.ts";
import { WorkspaceServers } from "../src/workspace-servers.ts";

// One CLI child per workspace folder, shared by the panel and inline completion.

function fakeServer(): WebuiServer & { stopped: boolean } {
	const server = {
		url: "http://127.0.0.1:41001/?token=abcdef0123",
		pid: 1,
		stopped: false,
		async stop() {
			server.stopped = true;
		},
	};
	return server;
}

test("two owners share one child, and the last release stops it", async () => {
	let starts = 0;
	const server = fakeServer();
	const servers = new WorkspaceServers(async () => {
		starts++;
		return server;
	});
	const [a, b] = await Promise.all([servers.acquire("/w", "panel"), servers.acquire("/w", "completion")]);
	assert.equal(a, server);
	assert.equal(b, server);
	assert.equal(starts, 1);
	await servers.release("/w", "completion");
	assert.equal(server.stopped, false);
	await servers.release("/w", "panel");
	assert.equal(server.stopped, true);
});

test("a failed start is not cached", async () => {
	let starts = 0;
	const servers = new WorkspaceServers(async () => {
		starts++;
		if (starts === 1) throw new Error("no nanopi");
		return fakeServer();
	});
	assert.equal(await servers.acquire("/w", "completion"), undefined);
	assert.ok(await servers.acquire("/w", "completion"));
	assert.equal(starts, 2);
});

test("stopAll stops every child", async () => {
	const children = [fakeServer(), fakeServer()];
	let index = 0;
	const servers = new WorkspaceServers(async () => children[index++]);
	await servers.acquire("/a", "panel");
	await servers.acquire("/b", "panel");
	await servers.stopAll();
	assert.ok(children.every((child) => child.stopped));
});
