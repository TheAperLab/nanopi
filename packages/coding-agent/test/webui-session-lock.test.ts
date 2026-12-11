import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, registerFauxProvider } from "@nanopi/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import { AgentSessionRuntime, createAgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { CURRENT_SESSION_VERSION } from "../src/core/session-store.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { runWebuiMode } from "../src/modes/webui/webui-server.ts";
import { SUBAGENT_VIEW_CHANNEL } from "../src/modules/shared-channels.ts";

// Issue #601: the webui lock was a process-wide boolean, so a turn in one tab
// refused another tab's turn in a *different* session, `/chat/stop` ignored its
// body and aborted whatever was running, and `/chat/active` could only say
// "something is running". The lock is now per session, and these tests drive the
// endpoints over HTTP because the defects lived in the wiring.

let runtime: AgentSessionRuntime | undefined;
let faux: ReturnType<typeof registerFauxProvider>;
let root = "";
let agentDir = "";
let cwd = "";
let base = "";
let token = "";
let previousAgentDir: string | undefined;
let previousOffline: string | undefined;

async function writeAgentConfig(): Promise<void> {
	const models = {
		providers: {
			faux: {
				api: faux.api,
				baseUrl: faux.getModel().baseUrl,
				apiKey: "test",
				models: [{ id: "alpha", reasoning: false, input: ["text"] }],
			},
		},
	};
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(agentDir, "models.json"), `${JSON.stringify(models, null, "\t")}\n`, "utf8");
	await writeFile(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "test" } }), "utf8");
}

async function startWebui(sessionIdleTimeoutMs?: number): Promise<void> {
	const sessionManager = SessionManager.create(cwd);
	// Reopened runtimes choose their model from these settings, not the launch runtime's model.
	const settingsManager = SettingsManager.inMemory({
		defaultProvider: "faux",
		defaultModel: "alpha",
		retry: { enabled: false },
	});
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
		void runWebuiMode(runtime as AgentSessionRuntime, { port: 0, host: "127.0.0.1", sessionIdleTimeoutMs }).catch(
			() => {},
		);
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

/** Read the SSE head without closing the owning request or waiting for its answer. */
async function openTurn(body: Record<string, unknown>): Promise<Response> {
	return fetch(`${base}/chat`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(20_000),
	});
}

/** Poll `/chat/active` until it satisfies `done`, or fail after a few seconds. */
async function untilActive(done: (turns: any[]) => boolean, timeoutMs = 5000): Promise<any[]> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const { body } = await api("/chat/active");
		const turns = Array.isArray(body) ? body : [];
		if (done(turns)) return turns;
		if (Date.now() > deadline) throw new Error(`/chat/active never settled: ${JSON.stringify(body)}`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

/** Put an unopened session into history, as if a previous process had written it. */
async function createSession(id: string = randomUUID()): Promise<string> {
	const sessionDir = join(agentDir, "sessions", "project");
	await mkdir(sessionDir, { recursive: true });
	const header = { type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: new Date().toISOString(), cwd };
	const message = {
		type: "message",
		id: randomUUID(),
		parentId: null,
		timestamp: new Date().toISOString(),
		message: { role: "user", content: [{ type: "text", text: "seed" }] },
	};
	const info = {
		type: "session_info",
		id: randomUUID(),
		parentId: message.id,
		timestamp: new Date().toISOString(),
		name: `session ${id.slice(0, 8)}`,
	};
	await writeFile(
		join(sessionDir, `${id}.jsonl`),
		`${JSON.stringify(header)}\n${JSON.stringify(message)}\n${JSON.stringify(info)}\n`,
		"utf8",
	);
	return id;
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "nanopi-webui-lock-"));
	agentDir = join(root, "agent");
	cwd = join(root, "workspace");
	await mkdir(cwd, { recursive: true });
	previousAgentDir = process.env.NANOPI_CODING_AGENT_DIR;
	previousOffline = process.env.NANOPI_OFFLINE;
	process.env.NANOPI_CODING_AGENT_DIR = agentDir;
	process.env.NANOPI_OFFLINE = "1";
	faux = registerFauxProvider();
	// Each run waits for the test to stop it; no dependency on socket failure or retry timing.
	faux.setResponses(
		Array.from({ length: 4 }, () => async (_context, options) => {
			await delay(25_000, undefined, { signal: options?.signal });
			return fauxAssistantMessage("reply");
		}),
	);
	await writeAgentConfig();
});

afterEach(async () => {
	if (runtime) await api("/chat/stop-all", { method: "POST" });
	vi.restoreAllMocks();
	faux.unregister();
	runtime = undefined;
	if (previousAgentDir === undefined) delete process.env.NANOPI_CODING_AGENT_DIR;
	else process.env.NANOPI_CODING_AGENT_DIR = previousAgentDir;
	if (previousOffline === undefined) delete process.env.NANOPI_OFFLINE;
	else process.env.NANOPI_OFFLINE = previousOffline;
});

describe("webui per-session turn lock (#601)", () => {
	beforeEach(() => startWebui());

	it("accepts the first turn on a session created by POST /sessions (#936)", async () => {
		// A new session has no transcript until its first message is written. The
		// SPA echoes the id POST /sessions returned on that first turn; looking it
		// up on disk refused the turn with "session ... not found".
		const created = await api("/sessions", { method: "POST", body: "{}" });
		expect(created.status).toBe(200);
		const session = (created.body as { id: string }).id;
		expect((await api("/sessions", { method: "POST", body: "{}" })).status).toBe(200);
		expect((await api("/sessions")).body).toEqual([]);

		const started = await openTurn({ message: "hello", session_id: session, request_id: "turn-new" });
		expect(started.status).toBe(200);
		const active = await untilActive((turns) => turns.length > 0);
		expect(active[0]).toMatchObject({ session_id: session, turn_id: "turn-new" });

		await api("/chat/stop-all", { method: "POST" });
		await untilActive((turns) => turns.length === 0);
	});

	it("starts a second new browser session without stopping the first (#601)", async () => {
		const mainId = runtime?.session.sessionId;
		const first = await api("/sessions", { method: "POST" });
		expect(first.status).toBe(200);
		const owner = await openTurn({ message: "first chat", session_id: first.body.id, request_id: "turn-a" });
		expect(owner.status).toBe(200);
		await untilActive((turns) => turns.some((turn) => turn.session_id === first.body.id));

		const second = await api("/sessions", { method: "POST" });
		expect(second.status).toBe(200);
		const parallel = await openTurn({ message: "second chat", session_id: second.body.id, request_id: "turn-b" });
		expect(parallel.status).toBe(200);
		const active = await untilActive((turns) => turns.length === 2);
		expect(active.map((turn) => turn.session_id)).toEqual([first.body.id, second.body.id]);
		expect(runtime?.session.sessionId).toBe(mainId);

		const stopped = await api("/chat/stop", {
			method: "POST",
			body: JSON.stringify({ session_id: second.body.id, request_id: "turn-b" }),
		});
		expect(stopped.body).toEqual({ stopped: true, turns: ["turn-b"] });
		expect((await api("/chat/active")).body).toMatchObject([{ session_id: first.body.id, turn_id: "turn-a" }]);
	});

	it("resolves full ids when two session links would have the same old prefix", async () => {
		const first = await createSession();
		const prefix = first.slice(0, 8);
		const second = await createSession(`${prefix}${randomUUID().slice(8)}`);
		expect((await api(`/sessions/resolve/${first}`)).body.id).toBe(first);
		expect((await api(`/sessions/resolve/${second}`)).body.id).toBe(second);
		expect((await api(`/sessions/resolve/${prefix}`)).body).toBeNull();
	});

	it("reports an idle daemon with an empty turn list", async () => {
		const { status, body } = await api("/chat/active");
		expect(status).toBe(200);
		expect(body).toEqual([]);
	});

	it("names the turn holding a session instead of failing the whole process", async () => {
		const session = await createSession();
		const started = await openTurn({ message: "hold this session", session_id: session, request_id: "turn-a" });
		expect(started.status).toBe(200);

		// The lock is per session: the busy one names its holder...
		const busy = await openTurn({ message: "second turn", session_id: session, request_id: "turn-b" });
		expect(busy.status).toBe(409);
		const active = await untilActive((turns) => turns.length > 0);
		expect(active[0]).toMatchObject({ session_id: session, turn_id: "turn-a" });
		expect(typeof active[0].started_at).toBe("number");

		// ...and a turn on a session that is not running is not refused by it.
		const other = await createSession();
		const parallel = await openTurn({ message: "another session", session_id: other, request_id: "turn-c" });
		expect(parallel.status).toBe(200);
		await untilActive((turns) => turns.some((turn) => turn.turn_id === "turn-c"));

		await api("/chat/stop-all", { method: "POST" });
		await untilActive((turns) => turns.length === 0);
	});

	it("reserves a normal turn before awaiting its model settings (#601)", async () => {
		const session = await createSession();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const setModel = AgentSession.prototype.setModel;
		vi.spyOn(AgentSession.prototype, "setModel").mockImplementation(async function (
			this: AgentSession,
			model,
			options,
		) {
			entered.resolve();
			await release.promise;
			return setModel.call(this, model, options);
		});
		const starting = openTurn({ message: "first", session_id: session, request_id: "first", provider: "faux/alpha" });
		try {
			await entered.promise;
			const second = await openTurn({ message: "second", session_id: session, request_id: "second" });
			expect(second.status).toBe(409);
			expect(await second.json()).toMatchObject({ holder: { turn_id: "first" } });
		} finally {
			release.resolve();
		}
		expect((await starting).status).toBe(200);
		expect((await api("/chat/active")).body).toMatchObject([{ session_id: session, turn_id: "first" }]);
		const stopped = await api("/chat/stop", {
			method: "POST",
			body: JSON.stringify({ session_id: session, request_id: "first" }),
		});
		expect(stopped.body).toEqual({ stopped: true, turns: ["first"] });
	});

	it("stops only the turn it is asked to stop", async () => {
		const first = await createSession();
		const second = await createSession();
		expect((await openTurn({ message: "one", session_id: first, request_id: "turn-a" })).status).toBe(200);
		expect((await openTurn({ message: "two", session_id: second, request_id: "turn-b" })).status).toBe(200);
		await untilActive((turns) => turns.length === 2);

		const stopped = await api("/chat/stop", {
			method: "POST",
			body: JSON.stringify({ session_id: first, request_id: "turn-a" }),
		});
		expect(stopped.status).toBe(200);
		expect(stopped.body).toEqual({ stopped: true, turns: ["turn-a"] });

		// The untouched session keeps running: this is the defect the issue names.
		const remaining = await untilActive((turns) => turns.length === 1);
		expect(remaining[0]).toMatchObject({ session_id: second, turn_id: "turn-b" });

		await api("/chat/stop-all", { method: "POST" });
		await untilActive((turns) => turns.length === 0);
	});

	it("does not stop a turn when the request id belongs to another tab", async () => {
		const session = await createSession();
		expect((await openTurn({ message: "hold", session_id: session, request_id: "turn-a" })).status).toBe(200);
		await untilActive((turns) => turns.length === 1);

		const missed = await api("/chat/stop", {
			method: "POST",
			body: JSON.stringify({ session_id: session, request_id: "turn-b" }),
		});
		expect(missed.status).toBe(200);
		expect(missed.body).toEqual({ stopped: false, turns: [] });
		expect((await api("/chat/active")).body).toHaveLength(1);

		await api("/chat/stop-all", { method: "POST" });
		await untilActive((turns) => turns.length === 0);
	});

	it("lets a reopened tab follow a running turn without aborting it (#938)", async () => {
		const session = await createSession();
		expect((await openTurn({ message: "hold", session_id: session, request_id: "turn-a" })).status).toBe(200);
		await untilActive((turns) => turns.length === 1);

		// A second tab riding the turn gets the same SSE head; closing its response
		// must not abort the run the first tab started.
		const follower = new AbortController();
		const attached = await fetch(`${base}/chat/attach?session_id=${session}`, {
			headers: { authorization: `Bearer ${token}` },
			signal: follower.signal,
		});
		expect(attached.status).toBe(200);
		const reader = attached.body?.getReader();
		expect(reader).toBeTruthy();
		const decoder = new TextDecoder();
		let head = "";
		while (!head.includes("session_assigned")) {
			const { done, value } = await reader!.read();
			if (done) break;
			head += decoder.decode(value, { stream: true });
		}
		expect(head).toContain("session_assigned");
		expect(head).toContain(session);

		// The follower disconnects; the turn must still be listed as running.
		follower.abort();
		expect((await api("/chat/active")).body).toHaveLength(1);

		await api("/chat/stop-all", { method: "POST" });
		await untilActive((turns) => turns.length === 0);
	});

	it("answers 404 when nothing is running to attach to", async () => {
		const session = await createSession();
		const { status } = await api(`/chat/attach?session_id=${session}`);
		expect(status).toBe(404);
	});

	it("returns historical context without opening a runtime or switching the main session", async () => {
		const sessionId = await createSession();
		const info = (await SessionManager.listAll()).find((item) => item.id === sessionId);
		if (!info) throw new Error("seeded session is missing");
		const manager = SessionManager.open(info.path);
		manager.appendMessage({
			role: "assistant",
			api: "openai-completions",
			provider: "faux",
			model: "alpha",
			content: [{ type: "text", text: "reply" }],
			usage: {
				input: 1000,
				output: 100,
				cacheRead: 200,
				cacheWrite: 50,
				totalTokens: 1350,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const mainId = runtime?.session.sessionId;
		const bind = vi.spyOn(AgentSession.prototype, "bindModules");
		const detail = await api(`/projects/fixture/sessions/${sessionId.slice(0, 8)}`);
		expect(detail.status).toBe(200);
		expect(detail.body.stats.context_usage).toMatchObject({ tokens: 1350, message_count: 2 });
		expect(detail.body.stats.context_usage.context_window).toBeGreaterThan(0);
		expect(bind).not.toHaveBeenCalled();
		expect(runtime?.session.sessionId).toBe(mainId);
	});

	it("reads context from the pooled runtime after resuming a historical session", async () => {
		const sessionId = await createSession();
		const mainId = runtime?.session.sessionId;
		expect((await openTurn({ message: "resume", session_id: sessionId, request_id: "context-turn" })).status).toBe(
			200,
		);
		await api("/chat/stop-all", { method: "POST" });
		await untilActive((turns) => turns.length === 0);

		vi.spyOn(AgentSession.prototype, "getContextUsage").mockImplementation(function (this: AgentSession) {
			const tokens = this.sessionId === sessionId ? 4321 : 999;
			return { tokens, contextWindow: 10000, percent: tokens / 100 };
		});
		const detail = await api(`/projects/fixture/sessions/${sessionId}`);
		expect(detail.status).toBe(200);
		expect(detail.body.stats.context_usage.tokens).toBe(4321);
		expect(runtime?.session.sessionId).toBe(mainId);
	});

	it.each(["saved", "pooled"])("renames a %s session without replacing the launch session", async (kind) => {
		const id = await createSession();
		const mainId = runtime?.session.sessionId;
		if (kind === "pooled") {
			const turn = await openTurn({ message: "resume", session_id: id });
			expect(turn.status).toBe(200);
			await untilActive((turns) => turns.some((holder) => holder.session_id === id));
		}
		const bindModules = vi.spyOn(AgentSession.prototype, "bindModules");
		const renameWriter = vi.spyOn(AgentSession.prototype, "setSessionName");
		const project = (await api("/project")).body.project_hash;
		const detailUrl = `/projects/${project}/sessions/${id.slice(0, 8)}`;
		const renamed = await api(`${detailUrl}/rename`, {
			method: "PATCH",
			body: JSON.stringify({ name: "New title" }),
		});
		expect(renamed.status).toBe(200);
		expect((await api(detailUrl)).body.name).toBe("New title");
		expect(bindModules).not.toHaveBeenCalled();
		expect(renameWriter).toHaveBeenCalledTimes(kind === "pooled" ? 1 : 0);
		if (kind === "pooled") expect((await api("/chat/active")).body).toMatchObject([{ session_id: id }]);
		expect(runtime?.session.sessionId).toBe(mainId);
	});

	it("executes accepted queued messages in order on the same session (#1026)", async () => {
		const session = await createSession();
		const releaseFirst = Promise.withResolvers<void>();
		faux.setResponses([
			async () => {
				await releaseFirst.promise;
				return fauxAssistantMessage("first reply");
			},
			fauxAssistantMessage("queued reply 1"),
			fauxAssistantMessage("queued reply 2"),
		]);

		// Hold the first response until both later prompts are parked, then let it finish normally.
		let first: Response;
		try {
			first = await openTurn({ message: "first", session_id: session, request_id: "turn-a" });
			expect(first.status).toBe(200);
			await untilActive((turns) => turns.length === 1);
			for (const position of [1, 2]) {
				const queued = await api("/chat", {
					method: "POST",
					body: JSON.stringify({
						message: `queued ${position}`,
						session_id: session,
						request_id: `queued-${position}`,
						queue: true,
					}),
				});
				expect(queued.status).toBe(200);
				expect(queued.body).toEqual({ queued: true, position });
			}
		} finally {
			releaseFirst.resolve();
		}
		expect(await first.text()).toContain('"provider":"faux/alpha"');

		// Detached turns have no SSE reader; check the order of prompts and replies in the transcript.
		const deadline = Date.now() + 5_000;
		for (;;) {
			const detail = await api(`/projects/fixture/sessions/${session}`);
			expect(detail.status).toBe(200);
			const messages = detail.body.messages as { role: string; content: string }[];
			if (messages.at(-1)?.content === "queued reply 2") {
				expect(messages.map(({ role, content }) => [role, content])).toEqual([
					["user", "seed"],
					["user", "first"],
					["assistant", "first reply"],
					["user", "queued 1"],
					["assistant", "queued reply 1"],
					["user", "queued 2"],
					["assistant", "queued reply 2"],
				]);
				break;
			}
			if (Date.now() > deadline) {
				throw new Error(
					`queued replies missing after ${faux.state.callCount} faux calls: ${JSON.stringify(messages)}`,
				);
			}
			await delay(50);
		}
		expect(faux.state.callCount).toBe(3);
		await untilActive((turns) => turns.length === 0);
	});

	it("keeps the lock from dequeue until a queued turn starts (#1026)", async () => {
		const session = await createSession();
		const releaseFirst = Promise.withResolvers<void>();
		const releaseSetup = Promise.withResolvers<void>();
		faux.setResponses([
			async () => {
				await releaseFirst.promise;
				return fauxAssistantMessage("first reply");
			},
			fauxAssistantMessage("queued reply"),
			fauxAssistantMessage("later reply"),
		]);
		const originalSetModel = AgentSession.prototype.setModel;
		const setModel = vi.spyOn(AgentSession.prototype, "setModel");
		setModel.mockImplementation(async function (this: AgentSession, model: Parameters<AgentSession["setModel"]>[0]) {
			if (model.id === "alpha") await releaseSetup.promise;
			return originalSetModel.call(this, model);
		});

		let first: Response;
		try {
			first = await openTurn({ message: "first", session_id: session, request_id: "turn-a" });
			expect(first.status).toBe(200);
			await untilActive((turns) => turns.length === 1);
			const queued = await api("/chat", {
				method: "POST",
				body: JSON.stringify({
					message: "queued",
					session_id: session,
					request_id: "queued-1",
					queue: true,
					provider: "faux/alpha",
				}),
			});
			expect(queued.status).toBe(200);
			expect(queued.body).toEqual({ queued: true, position: 1 });
			releaseFirst.resolve();
			await first.text();
			await untilActive((turns) => turns.some((turn) => turn.turn_id === "queued-1"));
			// The queued turn claimed the lock before resolving its model settings.
			// A fresh request must park behind it, not start and consume the next reply.
			const later = await api("/chat", {
				method: "POST",
				body: JSON.stringify({
					message: "later",
					session_id: session,
					request_id: "turn-b",
					queue: true,
				}),
			});
			expect(later.status).toBe(200);
			expect(later.body).toEqual({ queued: true, position: 1 });
		} finally {
			releaseSetup.resolve();
			releaseFirst.resolve();
		}
		await first.text().catch(() => {});

		const deadline = Date.now() + 5_000;
		for (;;) {
			const detail = await api(`/projects/fixture/sessions/${session}`);
			const messages = detail.body.messages as { role: string; content: string }[];
			if (messages.at(-1)?.content === "later reply") {
				expect(messages.map(({ role, content }) => [role, content])).toEqual([
					["user", "seed"],
					["user", "first"],
					["assistant", "first reply"],
					["user", "queued"],
					["assistant", "queued reply"],
					["user", "later"],
					["assistant", "later reply"],
				]);
				break;
			}
			if (Date.now() > deadline) {
				throw new Error(
					`queued replies missing after ${faux.state.callCount} faux calls: ${JSON.stringify(messages)}`,
				);
			}
			await delay(50);
		}
		expect(faux.state.callCount).toBe(3);
		await untilActive((turns) => turns.length === 0);
	});

	it("does not start a queued turn whose claim was replaced while settings load (#1044)", async () => {
		const session = await createSession();
		const releaseFirst = Promise.withResolvers<void>();
		const releaseSetup = Promise.withResolvers<void>();
		const setupReached = Promise.withResolvers<void>();
		faux.setResponses([
			async () => {
				await releaseFirst.promise;
				return fauxAssistantMessage("first reply");
			},
			fauxAssistantMessage("never runs"),
		]);
		const originalSetModel = AgentSession.prototype.setModel;
		vi.spyOn(AgentSession.prototype, "setModel").mockImplementation(async function (
			this: AgentSession,
			model: Parameters<AgentSession["setModel"]>[0],
		) {
			// Only the queued turn asks for a provider; hold it inside applyTurnSettings,
			// after the lock was claimed but before beginTurn.
			if (model.id === "alpha" && this.sessionId === session) {
				setupReached.resolve();
				await releaseSetup.promise;
			}
			return originalSetModel.call(this, model);
		});

		let first: Response;
		try {
			first = await openTurn({ message: "first", session_id: session, request_id: "turn-a" });
			expect(first.status).toBe(200);
			await untilActive((turns) => turns.length === 1);
			const queued = await api("/chat", {
				method: "POST",
				body: JSON.stringify({
					message: "queued",
					session_id: session,
					request_id: "queued-1",
					queue: true,
					provider: "faux/alpha",
				}),
			});
			expect(queued.status).toBe(200);
			releaseFirst.resolve();
			await first.text();
			// The queued claim is live while its settings are loading.
			await setupReached.promise;
			await untilActive((turns) => turns.some((turn) => turn.turn_id === "queued-1"));

			// A stop before the turn starts releases the claimed holder. When setModel
			// resumes, startTurnFor must not call beginTurn with the stale turn id.
			await api("/chat/stop-all", { method: "POST" });
			releaseSetup.resolve();
			await delay(100);
			expect((await api("/chat/active")).body).toEqual([]);
			expect(faux.state.callCount).toBe(1);
		} finally {
			releaseFirst.resolve();
			releaseSetup.resolve();
		}
	});

	it("stops every running turn through /chat/stop-all", async () => {
		const first = await createSession();
		const second = await createSession();
		expect((await openTurn({ message: "one", session_id: first, request_id: "turn-a" })).status).toBe(200);
		expect((await openTurn({ message: "two", session_id: second, request_id: "turn-b" })).status).toBe(200);
		await untilActive((turns) => turns.length === 2);

		const stopped = await api("/chat/stop-all", { method: "POST" });
		expect(stopped.status).toBe(200);
		expect(stopped.body.stopped).toBe(true);
		expect([...stopped.body.turns].sort()).toEqual(["turn-a", "turn-b"]);
		await untilActive((turns) => turns.length === 0);
	});
});

describe("idle WebUI session runtimes", () => {
	it("keeps running turns and pending jobs, then reopens an evicted transcript", async () => {
		await startWebui(200);
		const created = await api("/sessions", { method: "POST" });
		expect(created.status).toBe(200);
		const id = created.body.id;
		const bind = vi.spyOn(AgentSession.prototype, "bindModules");
		const pooledSessions = () =>
			bind.mock.contexts.filter(
				(candidate): candidate is AgentSession => candidate instanceof AgentSession && candidate.sessionId === id,
			);
		const disposed = Promise.withResolvers<void>();
		const dispose = AgentSessionRuntime.prototype.dispose;
		const close = vi.spyOn(AgentSessionRuntime.prototype, "dispose").mockImplementation(async function (
			this: AgentSessionRuntime,
		) {
			await dispose.call(this);
			if (this.session.sessionId === id) disposed.resolve();
		});
		const running = await openTurn({ message: "before eviction", session_id: id });
		expect(running.status).toBe(200);
		await delay(450);
		expect(close).not.toHaveBeenCalled();
		const session = pooledSessions()[0];
		if (!session) throw new Error("pooled session did not bind");
		const channel = session.moduleRegistry.getUIContext().channel(SUBAGENT_VIEW_CHANNEL);
		const job = { id: "job", status: "blocked", elapsed: "", scope: "test", detail: "", report: "" };
		channel.update({
			label: "subagent views",
			kind: "view",
			jobs: [job],
		});
		await api("/chat/stop-all", { method: "POST" });
		await running.text();
		await delay(450);
		expect(close).not.toHaveBeenCalled();
		// #978: reloading a pooled session between turns still shows its jobs.
		const settlement = { session_id: id, settled_turn_revision: 1 };
		expect((await api(`/chat/active?session_id=${id}`)).body).toEqual([
			settlement,
			{ session_id: id, subagents: [job] },
		]);
		channel.update(undefined);
		await disposed.promise;
		expect((await api(`/chat/active?session_id=${id}`)).body).toEqual([settlement]);
		expect((await api("/chat/active")).body).toEqual([]);
		faux.setResponses([fauxAssistantMessage("after eviction")]);
		const resumed = await openTurn({ message: "resume", session_id: id });
		expect(resumed.status).toBe(200);
		const reply = (await resumed.text())
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) => JSON.parse(line.slice("data: ".length)) as { type: string; content?: string })
			.filter((event) => event.type === "text")
			.map((event) => event.content)
			.join("");
		expect(reply).toBe("after eviction");
		expect(pooledSessions()).toHaveLength(2);
		const detail = await api(`/projects/fixture/sessions/${id}`);
		expect(detail.body.settled_turn_revision).toBe(2);
		expect(detail.body.messages).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ role: "user", content: "before eviction" }),
				expect.objectContaining({ role: "assistant", content: "after eviction" }),
			]),
		);
	});
});
