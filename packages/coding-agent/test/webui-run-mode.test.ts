import { chmod, link, mkdir, mkdtemp, readFile, realpath, rename, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modeEngine } from "@nanopi/pi-extra";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { runWebuiMode } from "../src/modes/webui/webui-server.ts";

// The webui's run mode is the process-wide extra engine, and the SPA switches it
// from the settings page. Two defects made that switch inert: `/chat` dropped the
// `approval_mode` field it was sent, and every new session replayed the
// configured default over the mode the user had just picked. Both lived in the
// endpoint wiring, so the tests drive the real server over HTTP.

let runtime: AgentSessionRuntime | undefined;
let root = "";
let agentDir = "";
let cwd = "";
let base = "";
let token = "";
let previousAgentDir: string | undefined;
let previousOffline: string | undefined;

/** Fail a promise instead of hanging the whole test. */
async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms}ms`)), ms);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

async function writeAgentConfig(): Promise<void> {
	const models = {
		providers: {
			faux: {
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:1/v1",
				apiKey: "test",
				models: [
					{ id: "alpha", reasoning: false, input: ["text"] },
					{ id: "vision", reasoning: false, input: ["text", "image"] },
				],
			},
		},
	};
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(agentDir, "models.json"), `${JSON.stringify(models, null, "\t")}\n`, "utf8");
	await writeFile(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "test" } }), "utf8");
}

async function startWebui(): Promise<void> {
	const sessionManager = SessionManager.create(cwd, join(agentDir, "sessions"));
	// The catalog points at a closed port, so every turn fails with a connection
	// error. Auto-retry is on by default with a 15 s backoff (3 attempts), which
	// turns each turn into a two-minute wait; the tests only need the turn to
	// settle, so retries are off.
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
	const services = await createAgentSessionServices({ cwd, agentDir, settingsManager });
	const model = services.modelRuntime.getModel("faux", "alpha");
	if (!model) throw new Error("faux/alpha is missing from the test catalog");
	const created = await createAgentSessionFromServices({ services, sessionManager, model, thinkingLevel: "off" });
	runtime = await createAgentSessionRuntime(async () => ({ ...created, services, diagnostics: [] }), {
		cwd,
		agentDir,
		sessionManager,
	});
	const { port, printedToken } = await new Promise<{ port: number; printedToken: string }>((resolve, reject) => {
		const original = console.log;
		const timer = setTimeout(() => {
			console.log = original;
			reject(new Error("the webui server never reported its url"));
		}, 20_000);
		console.log = (...args: unknown[]) => {
			const text = args.map(String).join(" ");
			if (!text.startsWith("nanopi webui listening on ")) {
				original(...args);
				return;
			}
			clearTimeout(timer);
			console.log = original;
			const listening = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(text);
			const open = /Open: (http:\/\/[^\s]+)/.exec(text);
			if (!listening || !open) {
				reject(new Error(`unexpected webui banner: ${text}`));
				return;
			}
			resolve({
				port: Number(listening[1]),
				printedToken: new URL(open[1] as string).searchParams.get("token") ?? "",
			});
		};
		void runWebuiMode(runtime as AgentSessionRuntime, { port: 0, host: "127.0.0.1" }).catch(() => {});
	});
	token = printedToken;
	base = `http://127.0.0.1:${port}`;
}

async function api(path: string, init?: RequestInit): Promise<{ status: number; body: any }> {
	const response = await fetch(`${base}${path}`, {
		...init,
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${token}`,
			...(init?.headers ?? {}),
		},
	});
	const text = await response.text();
	try {
		return { status: response.status, body: JSON.parse(text) };
	} catch {
		return { status: response.status, body: text };
	}
}

async function mode(): Promise<string> {
	const { status, body } = await api("/approval_mode");
	expect(status).toBe(200);
	return body.mode;
}

async function terminalHandshake(
	handshake: { cwd?: string; session?: string },
	execute?: (socket: WebSocket) => void | Promise<void>,
	waitForClose = false,
): Promise<unknown> {
	const url = new URL("/terminal", base);
	url.protocol = "ws:";
	url.searchParams.set("token", token);
	const socket = new WebSocket(url);
	try {
		return await withTimeout(
			new Promise<unknown>((resolve, reject) => {
				const frames: Record<string, unknown>[] = [];
				socket.addEventListener("open", () => socket.send(JSON.stringify(handshake)), { once: true });
				if (waitForClose) {
					socket.addEventListener(
						"close",
						(event) => {
							if (event.code === 1008) resolve(frames);
							else reject(new Error(`unexpected terminal close code ${event.code}`));
						},
						{ once: true },
					);
				}
				socket.addEventListener("message", (event) => {
					const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
					if (!execute) {
						resolve(frame);
						return;
					}
					frames.push(frame);
					if (frame.type === "start" && frames.length === 1)
						void Promise.resolve()
							.then(() => execute(socket))
							.catch(reject);
					else if (!waitForClose && (frame.type === "exit" || frame.type === "error")) resolve(frames);
				});
				socket.addEventListener("error", () => reject(new Error("terminal connection failed")), { once: true });
			}),
			5_000,
			"the terminal handshake",
		);
	} finally {
		socket.close();
	}
}

/** One /chat turn, read to its terminal event so the turn is released. */
async function turn(fields: Record<string, unknown>): Promise<void> {
	const request = await fetch(`${base}/chat`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
		body: JSON.stringify({ message: "hi", ...fields }),
	});
	if (request.status !== 200) throw new Error(`chat was refused with ${request.status}`);
	const text = await withTimeout(request.text(), 25_000, "the chat stream");
	if (!/data: \{"type":"(done|stopped|error)"/.test(text)) {
		throw new Error("the chat stream ended before a terminal event");
	}
}

beforeEach(async () => {
	previousAgentDir = process.env.NANOPI_CODING_AGENT_DIR;
	previousOffline = process.env.NANOPI_OFFLINE;
	root = await mkdtemp(join(tmpdir(), "nanopi-webui-mode-"));
	agentDir = join(root, "agent");
	cwd = join(root, "work");
	process.env.NANOPI_CODING_AGENT_DIR = agentDir;
	// The backend warms its catalog over the network on startup; stay offline.
	process.env.NANOPI_OFFLINE = "1";
	await mkdir(cwd, { recursive: true });
	await writeAgentConfig();
	// The engine is a process singleton: start every test from standard, or a mode
	// left by the previous one looks like a session reset that never happened.
	modeEngine.setMode("standard");
	await startWebui();
}, 40_000);

afterEach(() => {
	runtime = undefined;
	if (previousAgentDir === undefined) delete process.env.NANOPI_CODING_AGENT_DIR;
	else process.env.NANOPI_CODING_AGENT_DIR = previousAgentDir;
	if (previousOffline === undefined) delete process.env.NANOPI_OFFLINE;
	else process.env.NANOPI_OFFLINE = previousOffline;
});

describe("webui run mode", () => {
	it("starts in standard and switches through /approval_mode", async () => {
		expect(await mode()).toBe("standard");
		const switched = await api("/approval_mode", { method: "POST", body: JSON.stringify({ mode: "plan" }) });
		expect(switched.body).toEqual({ ok: true, mode: "plan", revision: expect.any(Number) });
		expect(await mode()).toBe("plan");
		const rejected = await api("/approval_mode", { method: "POST", body: JSON.stringify({ mode: "bogus" }) });
		expect(rejected.status).toBe(400);
		expect(await mode()).toBe("plan");
	});

	it("applies the mode a turn carries", async () => {
		// The settings page switches the engine directly, but a turn also carries
		// the mode, which `/chat` used to drop on the floor.
		await turn({ approval_mode: "minimal" });
		expect(await mode()).toBe("minimal");
		await turn({ approval_mode: "standard" });
		expect(await mode()).toBe("standard");
	});

	it("ignores an invalid mode on a turn instead of failing it", async () => {
		await api("/approval_mode", { method: "POST", body: JSON.stringify({ mode: "plan" }) });
		await turn({ approval_mode: "bogus" });
		expect(await mode()).toBe("plan");
	});

	it("keeps the picked mode when a new session is created", async () => {
		await api("/approval_mode", { method: "POST", body: JSON.stringify({ mode: "minimal" }) });
		const created = await api("/sessions", { method: "POST", body: "{}" });
		expect(created.status).toBe(200);
		// The SPA creates the session on the first send; replaying `defaultMode`
		// there wiped the mode the user had just picked.
		expect(await mode()).toBe("minimal");
	});

	it("streams the live mode and its changes", async () => {
		// The settings page highlight follows this stream, so a mode switched from
		// inside a turn (plan mode exiting) does not leave a stale button lit.
		const controller = new AbortController();
		const response = await fetch(`${base}/mode/stream`, {
			headers: { authorization: `Bearer ${token}` },
			signal: controller.signal,
		});
		expect(response.status).toBe(200);
		const reader = response.body?.getReader();
		if (!reader) throw new Error("the mode stream has no body");
		const decoder = new TextDecoder();
		const events: { mode: string; reason?: string; revision: number }[] = [];
		const read = async (): Promise<void> => {
			const { done, value } = await reader.read();
			if (done) return;
			for (const part of decoder.decode(value, { stream: true }).split("\n\n")) {
				const line = part.split("\n").find((entry) => entry.startsWith("data:"));
				if (line) events.push(JSON.parse(line.slice("data:".length).trim()));
			}
		};
		await withTimeout(read(), 5000, "the first mode event");
		expect(events[0]).toEqual({ mode: "standard", revision: expect.any(Number) });

		const changed = await api("/approval_mode", { method: "POST", body: JSON.stringify({ mode: "plan" }) });
		await withTimeout(read(), 5000, "the mode change event");
		expect(events.at(-1)).toEqual({ mode: "plan", reason: "webui", revision: changed.body.revision });
		expect(changed.body.revision).toBeGreaterThan(events[0].revision);
		expect((await api("/approval_mode")).body.revision).toBe(changed.body.revision);
		controller.abort();
	});

	it("reports which models take images", async () => {
		// The composer has to know before it shows the attach button: a turn with
		// an image on a text-only model would be answered around the image.
		const { status, body } = await api("/models");
		expect(status).toBe(200);
		const rows = body as { model: string; supports_image: boolean }[];
		expect(rows.find((row) => row.model === "alpha")?.supports_image).toBe(false);
		expect(rows.find((row) => row.model === "vision")?.supports_image).toBe(true);
	});

	// PR #82: PATCH must preserve existing capabilities when the field is omitted.
	it("preserves a text-only model when patching unrelated fields", async () => {
		const updated = await api("/provider-accounts/faux/models/alpha", {
			method: "PATCH",
			body: JSON.stringify({ display_name: "Text model" }),
		});
		expect(updated.status).toBe(200);
		const stored = JSON.parse(await readFile(join(agentDir, "models.json"), "utf8"));
		expect(stored.providers.faux.models[0].input).toEqual(["text"]);
	});

	it("refuses an image on a model that cannot read it", async () => {
		// The adapters drop the image and send a placeholder, so the turn would
		// silently answer a question about a picture it never saw.
		const request = await fetch(`${base}/chat`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
			body: JSON.stringify({
				message: "what is this",
				images: [{ media_type: "image/png", data: "AAAA" }],
			}),
		});
		expect(request.status).toBe(400);
		expect(await request.json()).toMatchObject({ code: "model_without_image" });
	});

	it("persists the default mode for new sessions without touching the live one", async () => {
		await api("/extra/settings", { method: "PUT", body: JSON.stringify({ defaultMode: "plan" }) });
		expect(await mode()).toBe("standard");
		const stored = JSON.parse(await readFile(join(agentDir, "extra", "settings.json"), "utf8"));
		expect(stored.defaultMode).toBe("plan");
	});
});

describe("webui terminal directory", () => {
	it("starts in the requested directory before reading commands", async () => {
		const chosen = join(cwd, "chosen");
		await mkdir(chosen);
		const frames = await terminalHandshake({ cwd: chosen }, (socket) =>
			socket.send(JSON.stringify({ type: "exec", id: "greeting", command: "echo terminal-ready" })),
		);
		expect(frames).toEqual([
			expect.objectContaining({ type: "start", cwd: await realpath(chosen), requested_cwd: chosen }),
			expect.objectContaining({ type: "output", data: expect.stringContaining("terminal-ready") }),
			expect.objectContaining({ type: "exit", id: "greeting", code: 0 }),
		]);
	});

	it("uses the restored session's workspace when it differs from the launch workspace", async () => {
		const other = join(root, "other");
		await mkdir(other);
		const session = SessionManager.create(other);
		session.appendMessage({ role: "user", content: "test", timestamp: Date.now() });

		await expect(terminalHandshake({ session: session.getSessionId(), cwd: other })).resolves.toMatchObject({
			type: "start",
			cwd: await realpath(other),
			requested_cwd: other,
		});
		await expect(terminalHandshake({ session: session.getSessionId() })).resolves.toMatchObject({
			type: "start",
			cwd: await realpath(other),
		});
	});

	it("keeps the original tab's directory after another tab switches the runtime to a subdirectory", async () => {
		const subdir = join(cwd, "nested");
		await mkdir(subdir);
		const change = await api("/cd", { method: "POST", body: JSON.stringify({ path: subdir }) });
		expect(change.body).toMatchObject({ success: true, current_dir: subdir });
		await expect(terminalHandshake({ cwd })).resolves.toMatchObject({
			type: "start",
			cwd: await realpath(cwd),
			requested_cwd: cwd,
		});
	});

	it("reports an invalid directory instead of falling back to the runtime directory", async () => {
		const outside = join(root, "outside");
		await mkdir(outside);
		for (const requested of [outside, join(cwd, "missing")]) {
			await expect(terminalHandshake({ cwd: requested })).resolves.toMatchObject({
				type: "error",
				error: expect.stringContaining("Invalid terminal directory"),
			});
		}
	});

	it("checks where workspace directory links resolve", async () => {
		const local = join(cwd, "local");
		const other = join(root, "other");
		await mkdir(local);
		await mkdir(other);
		const localLink = join(cwd, "local-link");
		const outsideLink = join(cwd, "outside-link");
		await symlink(local, localLink, "junction");
		await symlink(other, outsideLink, "junction");
		await expect(terminalHandshake({ cwd: localLink })).resolves.toMatchObject({
			type: "start",
			cwd: await realpath(local),
			requested_cwd: localLink,
		});
		await expect(terminalHandshake({ cwd: outsideLink })).resolves.toMatchObject({
			type: "error",
			error: expect.stringContaining("Invalid terminal directory"),
		});
	});

	it("refuses to launch a command after the confirmed directory is replaced", async () => {
		const chosen = join(cwd, "chosen");
		await mkdir(chosen);
		const frames = await terminalHandshake({ cwd: chosen }, async (socket) => {
			await rename(chosen, join(cwd, "old-directory"));
			await mkdir(chosen);
			socket.send(JSON.stringify({ type: "exec", id: "greeting", command: "echo terminal-ready" }));
		});
		expect(frames).toEqual([
			expect.objectContaining({ type: "start", requested_cwd: chosen }),
			expect.objectContaining({ type: "output", data: expect.stringContaining("terminal directory changed") }),
			expect.objectContaining({ type: "exit", id: "greeting", code: 125 }),
		]);
	});

	// PR #87: a legacy Visual Studio client sends cd and exec without waiting.
	it.each([false, true])(
		"closes the terminal on a failed cd even with a queued exec (batched=%s)",
		async (batched) => {
			const frames = await terminalHandshake(
				{},
				(socket) => {
					const cd = JSON.stringify({ type: "cd", path: join(cwd, "missing") });
					const exec = JSON.stringify({ type: "exec", id: "queued", command: "echo unexpected" });
					if (batched) socket.send(`${cd}\n${exec}`);
					else {
						socket.send(cd);
						socket.send(exec);
					}
				},
				true,
			);
			expect(frames).toEqual([
				expect.objectContaining({ type: "start" }),
				expect.objectContaining({ type: "error", error: "Could not change the terminal working directory." }),
			]);
		},
	);
});

describe("webui filesystem endpoints", () => {
	it("keeps /fs/list, /fs/read and /fs/write inside the workspace", async () => {
		// The endpoints resolved any path the browser sent and took the raw string
		// for /fs/list, so the pair was a read-anywhere / create-anywhere API.
		const outside = join(root, "outside");
		await mkdir(outside, { recursive: true });
		await writeFile(join(outside, "secret.txt"), "nope", "utf8");

		const list = await api(`/fs/list?path=${encodeURIComponent(outside)}`);
		expect(list.status).toBe(403);
		const read = await api(`/fs/read?path=${encodeURIComponent(join(outside, "secret.txt"))}`);
		expect(read.status).toBe(403);
		const write = await api("/fs/write", {
			method: "POST",
			body: JSON.stringify({ path: join(outside, "planted.txt"), content: "x" }),
		});
		expect(write.status).toBe(403);
		const mkdirResponse = await api("/fs/mkdir", {
			method: "POST",
			body: JSON.stringify({ path: join(outside, "planted") }),
		});
		expect(mkdirResponse.status).toBe(403);
	});

	it("still serves the workspace root and its files", async () => {
		await writeFile(join(cwd, "inside.txt"), "hello", "utf8");
		const list = await api(`/fs/list?path=${encodeURIComponent(cwd)}`);
		expect(list.status).toBe(200);
		expect(list.body.files).toContain("inside.txt");

		const read = await api(`/fs/read?path=${encodeURIComponent(join(cwd, "inside.txt"))}`);
		expect(read.status).toBe(200);
		expect(read.body.content).toBe("hello");

		const written = await api("/fs/write", {
			method: "POST",
			body: JSON.stringify({ path: join(cwd, "written.txt"), content: "ok" }),
		});
		expect(written.status).toBe(200);
		expect(await readFile(join(cwd, "written.txt"), "utf8")).toBe("ok");
	});

	// PR #82: lossily decoded text cannot be saved as a versioned document.
	it("treats unsupported text encodings as read-only", async () => {
		const path = join(cwd, "legacy.txt");
		const contents = Buffer.from([0xe9, 0x0a]);
		await writeFile(path, contents);
		const { status, body } = await api(`/fs/read?path=${encodeURIComponent(path)}`);
		expect(status).toBe(200);
		expect(body).toMatchObject({ binary: true, unsupported_encoding: true, content: "" });
		expect(body).not.toHaveProperty("version");
		expect(await readFile(path)).toEqual(contents);
	});

	// PR #82: two editors may save the same workspace file.
	it("preserves the latest file when a second save uses an older version", async () => {
		const path = join(cwd, "shared.txt");
		await writeFile(path, "original", "utf8");
		const opened = await api(`/fs/read?path=${encodeURIComponent(path)}`);
		const save = (content: string, version: string) =>
			api("/fs/write", {
				method: "POST",
				body: JSON.stringify({ path, content, expected_version: version }),
			});
		await writeFile(path, "native editor", "utf8");
		expect((await save("sidebar draft", opened.body.version)).status).toBe(409);
		expect(await readFile(path, "utf8")).toBe("native editor");

		const refreshed = await api(`/fs/read?path=${encodeURIComponent(path)}`);
		const merged = await save("merged draft", refreshed.body.version);
		expect(merged.status).toBe(200);
		expect(merged.body.version).not.toBe(refreshed.body.version);
		expect(await readFile(path, "utf8")).toBe("merged draft");
	});

	it("requires an expected version for an in-place save", async () => {
		const path = join(cwd, "existing.txt");
		await writeFile(path, "original");
		const result = await api("/fs/write", {
			method: "POST",
			body: JSON.stringify({ path, content: "unverified", save_mode: "in_place" }),
		});
		expect(result.status).toBe(400);
		expect(await readFile(path, "utf8")).toBe("original");
	});

	// PR #87: editing either name in place keeps the links and checks the version under the shared lock.
	it("offers in-place save for a hard-linked file and rejects a competing stale write through its alias", async () => {
		const path = join(cwd, "shared.txt");
		const alias = join(cwd, "alias.txt");
		await writeFile(path, "original");
		await link(path, alias);
		const before = await stat(path);
		const { body: opened } = await api(`/fs/read?path=${encodeURIComponent(path)}`);
		const save = (target: string, content: string, save_mode?: "in_place") =>
			api("/fs/write", {
				method: "POST",
				body: JSON.stringify({ path: target, content, expected_version: opened.version, save_mode }),
			});

		await expect(save(path, "atomic draft")).resolves.toMatchObject({
			status: 409,
			body: { code: "save_hard_links" },
		});
		expect(await readFile(path, "utf8")).toBe("original");

		const results = await Promise.all([save(path, "first", "in_place"), save(alias, "second", "in_place")]);
		expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
		const saved = results[0].status === 200 ? "first" : "second";
		expect(await readFile(path, "utf8")).toBe(saved);
		expect(await readFile(alias, "utf8")).toBe(saved);
		expect(await stat(path)).toMatchObject({ dev: before.dev, ino: before.ino, nlink: 2 });
		expect(await stat(alias)).toMatchObject({ dev: before.dev, ino: before.ino, nlink: 2 });
	});

	// PR #87: an existing writable file can be saved without adding a directory entry.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reports a denied atomic save and accepts an explicit in-place save with a current version",
		async () => {
			const dir = join(cwd, "readonly");
			await mkdir(dir, { mode: 0o700 });
			const path = join(dir, "document");
			await writeFile(path, "original contents");
			const { body: opened } = await api(`/fs/read?path=${encodeURIComponent(path)}`);
			const before = await stat(path);
			await chmod(dir, 0o500);
			try {
				const save = (expected_version: string, save_mode?: "in_place") =>
					api("/fs/write", {
						method: "POST",
						body: JSON.stringify({ path, content: "draft", expected_version, save_mode }),
					});
				await expect(save(opened.version)).resolves.toMatchObject({
					status: 403,
					body: { code: "save_parent_directory_permission" },
				});
				expect(await readFile(path, "utf8")).toBe("original contents");
				await writeFile(path, "external update");
				await expect(save(opened.version, "in_place")).resolves.toMatchObject({ status: 409 });
				expect(await readFile(path, "utf8")).toBe("external update");

				const { body: fresh } = await api(`/fs/read?path=${encodeURIComponent(path)}`);
				const result = await save(fresh.version, "in_place");
				expect(result.status).toBe(200);
				expect(result.body.version).not.toBe(fresh.version);
				expect(await readFile(path, "utf8")).toBe("draft");
				expect(await stat(path)).toMatchObject({ dev: before.dev, ino: before.ino });
			} finally {
				await chmod(dir, 0o700);
			}
		},
	);

	it("answers /extra paths as API, not with the SPA shell", async () => {
		// The API prefix list did not include `extra`, so a GET under it fell
		// through to the SPA fallback and answered index.html: a JSON client got
		// HTML with 200 instead of the endpoint's own status.
		const state = await fetch(`${base}/extra/state`, { headers: { authorization: `Bearer ${token}` } });
		expect(state.headers.get("content-type")).toContain("application/json");

		const unknown = await fetch(`${base}/extra/nope`, { headers: { authorization: `Bearer ${token}` } });
		expect(unknown.headers.get("content-type")).not.toContain("text/html");
	});
});
