import assert from "node:assert/strict";
import test from "node:test";
import type { WebuiServer } from "../src/supervisor.ts";
import { WorkspaceServers } from "../src/workspace-servers.ts";

// One CLI child per workspace folder, shared by the panel and inline completion.

function fakeServer(): WebuiServer & { stopped: boolean; exit(): void } {
	const exited = Promise.withResolvers<void>();
	const server = {
		url: "http://127.0.0.1:41001/?token=abcdef0123",
		pid: 1,
		stopped: false,
		get running() {
			return !server.stopped;
		},
		exited: exited.promise,
		exit() {
			server.stopped = true;
			exited.resolve();
		},
		async stop() {
			server.exit();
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

test("a sidebar can acquire the live child before the editor releases it", async () => {
	const child = fakeServer();
	const servers = new WorkspaceServers(async () => child);
	await servers.acquire("/w", "editor");
	const sidebar = servers.acquire("/w", "sidebar");
	await servers.release("/w", "editor");
	assert.equal(await sidebar, child);
	assert.equal(child.running, true);
	await servers.stopAll();
});

test("an exited child is replaced even when completion was an owner", async () => {
	const children = [fakeServer(), fakeServer()];
	let index = 0;
	const servers = new WorkspaceServers(async () => children[index++]);
	await servers.acquire("/w", "completion");
	children[0].exit();
	assert.equal(servers.peek("/w"), undefined);
	assert.equal(await servers.acquire("/w", "panel"), children[1]);
	await servers.stopAll();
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

// PR #1113 review: a panel that was closed while its child was starting
// releases its own owner id. With one shared `"panel"` id that release would
// empty the owner set of the entry a panel reopened meanwhile had just made,
// stop its child, and leave the second open failing. Per-panel ids make the
// stale release a no-op.
test("releasing a closed panel's owner does not stop the reopened panel's child", async () => {
	const first = fakeServer();
	const second = fakeServer();
	const children = [first, second];
	let index = 0;
	const servers = new WorkspaceServers(async () => children[index++]);
	assert.equal(await servers.acquire("/w", "panel:1"), first);
	// Panel 1 closed and released while its child was starting.
	await servers.release("/w", "panel:1");
	assert.equal(first.stopped, true);
	// Panel 2 reopened in the same folder.
	assert.equal(await servers.acquire("/w", "panel:2"), second);
	// The closing panel's in-flight `openWebUi` reaches its own release late.
	await servers.release("/w", "panel:1");
	assert.equal(second.stopped, false);
	assert.equal(await servers.acquire("/w", "panel:2"), second);
});
