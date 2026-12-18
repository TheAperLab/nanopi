import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@nanopi/pi-ai/compat";
import { modeEngine } from "@nanopi/pi-extra";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import type { ToolDefinition } from "../src/core/modules/types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";
import { createWriteToolDefinition } from "../src/core/tools/write.ts";
import { runWebuiMode } from "../src/modes/webui/webui-server.ts";
import { enabledModules } from "../src/modules/index.ts";

// Issue #1124/#1125: an embedded shell (the VS Code extension) starts the CLI
// child with a loopback channel URL in `NANOPI_IDE_ENDPOINT`, the session pulls
// the editor's open files from it once per run and renders them into that
// turn's prompt. An `edit`/`write` permission card carries the diff the call
// would make, and the daemon serves both sides of it in full for the editor's
// own diff view. A file change is approved from that diff, never applied before it.

let runtime: AgentSessionRuntime | undefined;
let root = "";
let agentDir = "";
let cwd = "";
let base = "";
let token = "";
let previousAgentDir: string | undefined;
let previousOffline: string | undefined;
let faux: ReturnType<typeof registerFauxProvider> | undefined;

async function startWebui(customTools?: ToolDefinition[]): Promise<void> {
	const sessionManager = SessionManager.create(cwd, join(agentDir, "sessions"));
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		settingsManager: SettingsManager.inMemory({
			defaultProvider: "faux",
			defaultModel: "alpha",
			retry: { enabled: false },
		}),
		resourceLoaderOptions: {
			modules: enabledModules(),
			noSkills: true,
			noPromptTemplates: true,
		},
	});
	const model = services.modelRuntime.getModel("faux", "alpha");
	if (!model) throw new Error("faux/alpha is missing from the test catalog");
	const created = await createAgentSessionFromServices({
		services,
		sessionManager,
		model,
		thinkingLevel: "off",
		customTools,
	});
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

async function api(path: string, init?: RequestInit): Promise<{ status: number; headers: Headers; body: any }> {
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
		return { status: response.status, headers: response.headers, body: JSON.parse(text) };
	} catch {
		return { status: response.status, headers: response.headers, body: text };
	}
}

interface TurnEvents {
	events: any[];
	done: Promise<void>;
}

async function startTurn(message: string): Promise<TurnEvents> {
	const response = await fetch(`${base}/chat`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
		body: JSON.stringify({ message }),
		signal: AbortSignal.timeout(20_000),
	});
	if (response.status !== 200) throw new Error(`chat was refused with ${response.status}`);
	const events: any[] = [];
	const decoder = new TextDecoder();
	let buffer = "";
	const done = (async () => {
		const reader = response.body?.getReader();
		if (!reader) return;
		for (;;) {
			const { done: finished, value } = await reader.read();
			if (finished) break;
			buffer += decoder.decode(value, { stream: true });
			const parts = buffer.split("\n\n");
			buffer = parts.pop() ?? "";
			for (const part of parts) {
				const line = part.split("\n").find((entry) => entry.startsWith("data:"));
				if (line) events.push(JSON.parse(line.slice("data:".length).trim()));
			}
		}
	})();
	return { events, done };
}

async function waitFor(turn: TurnEvents, type: string, ms = 10_000): Promise<any> {
	const deadline = Date.now() + ms;
	for (;;) {
		const found = turn.events.find((event) => event.type === type);
		if (found) return found;
		if (Date.now() > deadline) {
			throw new Error(`no ${type} event; saw ${turn.events.map((event) => event.type).join(",")}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

beforeEach(async () => {
	previousAgentDir = process.env.NANOPI_CODING_AGENT_DIR;
	previousOffline = process.env.NANOPI_OFFLINE;
	root = await mkdtemp(join(tmpdir(), "nanopi-webui-ide-"));
	agentDir = join(root, "agent");
	cwd = join(root, "work");
	process.env.NANOPI_CODING_AGENT_DIR = agentDir;
	process.env.NANOPI_OFFLINE = "1";
	await mkdir(cwd, { recursive: true });
	await mkdir(agentDir, { recursive: true });
	faux = registerFauxProvider();
	await writeFile(
		join(agentDir, "models.json"),
		`${JSON.stringify(
			{
				providers: {
					faux: {
						api: faux.api,
						baseUrl: faux.getModel().baseUrl,
						apiKey: "test",
						models: [{ id: "alpha", reasoning: false }],
					},
				},
			},
			null,
			"\t",
		)}\n`,
		"utf8",
	);
	await writeFile(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "test" } }), "utf8");
	modeEngine.setMode("standard");
}, 40_000);

afterEach(async () => {
	if (runtime) {
		await api("/chat/stop-all", { method: "POST", signal: AbortSignal.timeout(5_000) });
		await runtime.dispose();
	}
	runtime = undefined;
	faux?.unregister();
	faux = undefined;
	if (previousAgentDir === undefined) delete process.env.NANOPI_CODING_AGENT_DIR;
	else process.env.NANOPI_CODING_AGENT_DIR = previousAgentDir;
	if (previousOffline === undefined) delete process.env.NANOPI_OFFLINE;
	else process.env.NANOPI_OFFLINE = previousOffline;
});

/**
 * Stands in for the shell's channel: one loopback listener answering
 * `/ide/context` and, like the real one, `/ide/context/events` with a push
 * stream. `push()` sends the current snapshot to every open subscriber, which
 * is what the extension's editor listeners do.
 */
async function startIdeChannel(
	snapshot: () => unknown,
): Promise<{ url: string; push: () => void; stop: () => Promise<void> }> {
	const subscribers = new Set<ServerResponse>();
	const server: Server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (url.pathname === "/ide/context/events") {
			res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", connection: "keep-alive" });
			res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
			subscribers.add(res);
			req.on("close", () => subscribers.delete(res));
			return;
		}
		if (url.pathname !== "/ide/context") {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(snapshot()));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return {
		url: `http://127.0.0.1:${port}/?token=test-token`,
		push: () => {
			for (const subscriber of subscribers) subscriber.write(`data: ${JSON.stringify(snapshot())}\n\n`);
		},
		stop: () =>
			new Promise<void>((resolve) => {
				for (const subscriber of subscribers) subscriber.end();
				subscribers.clear();
				server.close(() => resolve());
				server.closeIdleConnections();
			}),
	};
}

describe("ide context pulled from the editor channel", () => {
	let ideChannel: { url: string; push: () => void; stop: () => Promise<void> } | undefined;
	let previousEndpoint: string | undefined;

	beforeEach(async () => {
		previousEndpoint = process.env.NANOPI_IDE_ENDPOINT;
		await startWebui();
	}, 40_000);
	afterEach(async () => {
		if (previousEndpoint === undefined) delete process.env.NANOPI_IDE_ENDPOINT;
		else process.env.NANOPI_IDE_ENDPOINT = previousEndpoint;
		if (ideChannel) await ideChannel.stop();
		ideChannel = undefined;
	});

	it("shows the editor's open files to the model on the next turn", async () => {
		if (!faux) throw new Error("no faux provider");
		const files = ["src/a.ts", "src/b.ts"];
		ideChannel = await startIdeChannel(() => ({ files, active: "src/b.ts" }));
		process.env.NANOPI_IDE_ENDPOINT = ideChannel.url;

		const requests: any[] = [];
		faux.setResponses([
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("seen");
			},
		]);
		const turn = await startTurn("what am I looking at");
		await turn.done;
		expect(requests).toHaveLength(1);
		const prompt = JSON.stringify(requests[0].messages);
		expect(prompt).toContain("ide_context");
		expect(prompt).toContain("src/b.ts (active)");
		expect(prompt).toContain("src/a.ts");
	}, 40_000);

	it("leaves the section out when the editor answers an empty list, once the tabs are closed", async () => {
		if (!faux) throw new Error("no faux provider");
		let files = ["src/a.ts"];
		ideChannel = await startIdeChannel(() => ({ files, active: files[0] }));
		process.env.NANOPI_IDE_ENDPOINT = ideChannel.url;

		const requests: any[] = [];
		faux.setResponses([
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("first");
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("second");
			},
		]);
		await (await startTurn("first")).done;
		expect(JSON.stringify(requests[0].messages)).toContain("ide_context");

		// The editor reports the closed tab on the stream (an empty list is the
		// snapshot's way of saying "nothing open"), so the next turn cannot see it.
		// The transcript keeps the diff that drops it (`ide_context: null`) next to
		// the first turn's copy.
		files = [];
		ideChannel.push();
		await new Promise((resolve) => setTimeout(resolve, 100));
		await (await startTurn("second")).done;
		const sent = requests[1].messages as Array<{ role?: string; sections?: Record<string, unknown> }>;
		const systemPatches = sent.filter((message) => message.role === "system").map((message) => message.sections);
		expect(systemPatches.at(-1)?.ide_context).toBeNull();
	}, 40_000);

	// Issue #1132: the snapshot carries the caret and the selection, and a
	// running session follows the channel's push stream rather than pulling once
	// per run — the second turn sees a tab the session was never told to re-read.
	it("follows the pushed stream, and renders the caret and selection in the prompt", async () => {
		if (!faux) throw new Error("no faux provider");
		let snapshot: unknown = {
			files: ["src/a.ts"],
			active: "src/a.ts",
			cursor: {
				position: { line: 2, character: 4 },
				selection: {
					start: { line: 2, character: 0 },
					end: { line: 2, character: 4 },
					text: "cons",
					truncated: false,
				},
			},
		};
		ideChannel = await startIdeChannel(() => snapshot);
		process.env.NANOPI_IDE_ENDPOINT = ideChannel.url;

		const requests: any[] = [];
		faux.setResponses([
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("first");
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("second");
			},
		]);
		await (await startTurn("what am I looking at")).done;
		const first = JSON.stringify(requests[0].messages);
		expect(first).toContain("ide_context");
		expect(first).toContain("Caret in src/a.ts: line 3, column 5.");
		expect(first).toContain("> cons");

		// The editor changed: the stream pushes a new snapshot, and the next run
		// reads that one without pulling again.
		snapshot = {
			files: ["src/a.ts", "src/b.ts"],
			active: "src/b.ts",
			cursor: { position: { line: 0, character: 0 } },
		};
		ideChannel.push();
		await new Promise((resolve) => setTimeout(resolve, 100));
		await (await startTurn("and now")).done;
		const second = JSON.stringify(requests[1].messages);
		expect(second).toContain("- src/b.ts (active)");
		expect(second).toContain("Caret in src/b.ts: line 1, column 1.");
	}, 40_000);

	it("a session with no editor channel gets no section", async () => {
		if (!faux) throw new Error("no faux provider");
		delete process.env.NANOPI_IDE_ENDPOINT;
		const requests: any[] = [];
		faux.setResponses([
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("no editor here");
			},
		]);
		await (await startTurn("no editor")).done;
		expect(JSON.stringify(requests[0].messages)).not.toContain("ide_context");
	}, 40_000);
});

describe("webui change preview in the permission card", () => {
	beforeEach(() => startWebui(), 40_000);

	it("streams the change an edit would make and writes only after approval", async () => {
		if (!faux) throw new Error("no faux provider");
		await writeFile(join(cwd, "note.txt"), "alpha\nbeta\n", "utf8");
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "note.txt", edits: [{ oldText: "beta", newText: "gamma" }] })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		const turn = await startTurn("rename beta");
		const prompt = await waitFor(turn, "permission_request");
		expect(prompt.change).toMatchObject({ path: "note.txt", created: false, truncated: false });
		expect(prompt.change.patch).toContain("-beta");
		expect(prompt.change.patch).toContain("+gamma");
		expect(prompt.change.additions).toBe(1);
		expect(prompt.change.deletions).toBe(1);
		// The card is what gates the write: the file is still untouched here.
		expect(await readFile(join(cwd, "note.txt"), "utf8")).toBe("alpha\nbeta\n");

		const answered = await api("/chat/permission", {
			method: "POST",
			body: JSON.stringify({ session_id: prompt.session_id, request_id: prompt.request_id, decision: "allow_once" }),
		});
		expect(answered.body.success).toBe(true);
		await turn.done;
		expect(await readFile(join(cwd, "note.txt"), "utf8")).toBe("alpha\ngamma\n");
	}, 40_000);

	it("leaves the file alone when the card rejects the change", async () => {
		if (!faux) throw new Error("no faux provider");
		await writeFile(join(cwd, "note.txt"), "alpha\n", "utf8");
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "note.txt", content: "overwritten\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("understood"),
		]);

		const turn = await startTurn("overwrite it");
		const prompt = await waitFor(turn, "permission_request");
		expect(prompt.change).toMatchObject({ path: "note.txt", created: false });
		expect(prompt.change.patch).toContain("-alpha");
		expect(prompt.change.patch).toContain("+overwritten");

		const answered = await api("/chat/permission", {
			method: "POST",
			body: JSON.stringify({ session_id: prompt.session_id, request_id: prompt.request_id, decision: "deny" }),
		});
		expect(answered.body.success).toBe(true);
		await turn.done;
		expect(await readFile(join(cwd, "note.txt"), "utf8")).toBe("alpha\n");
		expect(turn.events.find((event) => event.type === "tool_result")?.success).toBe(false);
	}, 40_000);

	it("computes the preview once per card, not on every /chat/active poll", async () => {
		if (!faux) throw new Error("no faux provider");
		await writeFile(join(cwd, "note.txt"), "alpha\nbeta\n", "utf8");
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "note.txt", edits: [{ oldText: "beta", newText: "gamma" }] })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		const turn = await startTurn("rename beta");
		const prompt = await waitFor(turn, "permission_request");
		expect(prompt.change.patch).toContain("-beta");

		// A browser with a card up re-polls `/chat/active` once a second; the gate
		// holds the write, so the diff the card shows is the one computed when the
		// prompt appeared. Editing the file underneath proves the polls do not
		// re-read and re-diff it.
		await writeFile(join(cwd, "note.txt"), "alpha\nchanged underneath\n", "utf8");
		const cards = async () => {
			const { body } = await api(`/chat/active?session_id=${prompt.session_id}`);
			return (body as { permission?: any }[]).flatMap((entry) => (entry.permission ? [entry.permission] : []));
		};
		for (let i = 0; i < 3; i++) {
			expect(await cards()).toEqual([prompt]);
		}

		await api("/chat/permission", {
			method: "POST",
			body: JSON.stringify({ session_id: prompt.session_id, request_id: prompt.request_id, decision: "deny" }),
		});
		await turn.done;
		expect(await cards()).toEqual([]);
	}, 40_000);

	// Issue #1125: the editor's diff view wants both sides in full, not the
	// card's cut patch, so the daemon serves them for a card that is still pending.
	it("serves both sides of a pending change for the editor's diff view", async () => {
		if (!faux) throw new Error("no faux provider");
		await writeFile(join(cwd, "note.txt"), "alpha\nbeta\n", "utf8");
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "note.txt", edits: [{ oldText: "beta", newText: "gamma" }] })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		const turn = await startTurn("rename beta");
		const prompt = await waitFor(turn, "permission_request");
		const change = await api(
			`/chat/permission/change?session_id=${prompt.session_id}&request_id=${prompt.request_id}`,
		);
		expect(change.status).toBe(200);
		expect(change.body).toMatchObject({ path: "note.txt", created: false });
		expect(change.body.before).toBe("alpha\nbeta\n");
		expect(change.body.after).toBe("alpha\ngamma\n");
		// The call's id travels with the two sides: a correction is filed under it,
		// so it reaches a call that has no prompt of its own to answer.
		expect(change.body.call_id).toBe(prompt.call_id);

		// An unknown card is a 404, and so is a call that changes no single file.
		const missing = await api(`/chat/permission/change?session_id=${prompt.session_id}&request_id=999`);
		expect(missing.status).toBe(404);

		await api("/chat/permission", {
			method: "POST",
			body: JSON.stringify({ session_id: prompt.session_id, request_id: prompt.request_id, decision: "deny" }),
		});
		await turn.done;
		// Once answered the change is no longer pending, so there is nothing to open.
		const answered = await api(
			`/chat/permission/change?session_id=${prompt.session_id}&request_id=${prompt.request_id}`,
		);
		expect(answered.status).toBe(404);
	}, 40_000);

	it("leaves editor plugin previews and endpoints out when the plugin component is disabled", async () => {
		vi.stubGlobal("NANOPI_BUILD_COMPONENTS", { plugin: false });
		try {
			if (!faux) throw new Error("no faux provider");
			await writeFile(join(cwd, "note.txt"), "alpha\nbeta\n", "utf8");
			faux.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("edit", { path: "note.txt", edits: [{ oldText: "beta", newText: "gamma" }] })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);

			const turn = await startTurn("rename beta");
			const prompt = await waitFor(turn, "permission_request");
			expect(prompt.change).toBeUndefined();
			const change = await api(
				`/chat/permission/change?session_id=${prompt.session_id}&request_id=${prompt.request_id}`,
			);
			expect(change.status).toBe(404);
			expect(change.body.error).toContain("editor plugin support");
			const staged = await api("/chat/permission/content", {
				method: "POST",
				body: JSON.stringify({ session_id: prompt.session_id, call_id: prompt.call_id, content: "alpha\ngamma\n" }),
			});
			expect(staged.status).toBe(404);
			expect(staged.body.error).toContain("editor plugin support");

			// PR #84: a disabled revision must leave the approval pending.
			const answer = { session_id: prompt.session_id, request_id: prompt.request_id };
			const revised = await api("/chat/permission", {
				method: "POST",
				body: JSON.stringify({ ...answer, decision: "allow_once", content: "" }),
			});
			expect(revised.status).toBe(409);
			expect(revised.body.success).toBe(false);
			const denied = await api("/chat/permission", {
				method: "POST",
				body: JSON.stringify({ ...answer, decision: "deny" }),
			});
			expect(denied.body.success).toBe(true);
			await turn.done;
			expect(await readFile(join(cwd, "note.txt"), "utf8")).toBe("alpha\nbeta\n");
		} finally {
			vi.unstubAllGlobals();
		}
	}, 40_000);

	// PR #84: plain file approvals in the full flavor still refer to the version at the prompt.
	it.each([false, true])(
		"checks file versions without the plugin component (changed: %s)",
		async (changed) => {
			vi.stubGlobal("NANOPI_BUILD_COMPONENTS", { plugin: false });
			vi.stubGlobal("NANOPI_BUILD_PLUGIN", false);
			try {
				if (!faux) throw new Error("no faux provider");
				const file = join(cwd, "note.txt");
				await writeFile(file, "original\n");
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("write", { path: "note.txt", content: "replacement\n" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("done"),
				]);

				const turn = await startTurn("replace text");
				const prompt = await waitFor(turn, "permission_request");
				expect(prompt.change).toBeUndefined();
				if (changed) await writeFile(file, "saved in the editor\n");
				const answered = await api("/chat/permission", {
					method: "POST",
					body: JSON.stringify({
						session_id: prompt.session_id,
						request_id: prompt.request_id,
						decision: "allow_once",
					}),
				});
				expect(answered.body.success).toBe(true);
				await turn.done;

				expect(await readFile(file, "utf8")).toBe(changed ? "saved in the editor\n" : "replacement\n");
				expect(turn.events.find((event) => event.type === "tool_result")?.success).toBe(!changed);
			} finally {
				vi.unstubAllGlobals();
			}
		},
		40_000,
	);

	it("sends no change for a call that is not a single-file change", async () => {
		if (!faux) throw new Error("no faux provider");
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo hi" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const turn = await startTurn("run echo");
		const prompt = await waitFor(turn, "permission_request");
		expect(prompt.change).toBeUndefined();
		await api("/chat/permission", {
			method: "POST",
			body: JSON.stringify({ session_id: prompt.session_id, request_id: prompt.request_id, decision: "deny" }),
		});
		await turn.done;
	}, 40_000);

	// Issue #1132: an editor's diff view can approve a change the user corrected.
	// The accepted text travels with the answer and is substituted into the call's
	// arguments, so the tool writes what the user approved, not what the model wrote.
	it("writes the text the user accepted instead of the model's arguments", async () => {
		if (!faux) throw new Error("no faux provider");
		await writeFile(join(cwd, "note.txt"), "alpha\nbeta\n", "utf8");
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "note.txt", edits: [{ oldText: "beta", newText: "gamma" }] })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		const turn = await startTurn("rename beta");
		const prompt = await waitFor(turn, "permission_request");
		const answered = await api("/chat/permission", {
			method: "POST",
			body: JSON.stringify({
				session_id: prompt.session_id,
				request_id: prompt.request_id,
				decision: "allow_once",
				content: "alpha\nbeta\ndelta\n",
			}),
		});
		expect(answered.body.success).toBe(true);
		await turn.done;
		expect(await readFile(join(cwd, "note.txt"), "utf8")).toBe("alpha\nbeta\ndelta\n");
	}, 40_000);

	// PR #1139 review: an empty `content` is the user emptying the right-hand side
	// of the diff, so the accepted text is `""` and the write becomes an empty
	// file. Dropping it by length would run the model's version instead.
	it("an emptied diff accepts an empty write rather than the model's text", async () => {
		if (!faux) throw new Error("no faux provider");
		await writeFile(join(cwd, "empty.txt"), "old\n", "utf8");
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "empty.txt", content: "model\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		const turn = await startTurn("clear it");
		const prompt = await waitFor(turn, "permission_request");
		const answered = await api("/chat/permission", {
			method: "POST",
			body: JSON.stringify({
				session_id: prompt.session_id,
				request_id: prompt.request_id,
				decision: "allow_once",
				content: "",
			}),
		});
		expect(answered.body.success).toBe(true);
		await turn.done;
		expect(await readFile(join(cwd, "empty.txt"), "utf8")).toBe("");
	}, 40_000);

	// PR #1139 review: the editor may stage text by call id before it answers the card.
	it("uses a correction staged before answering the pending card", async () => {
		if (!faux) throw new Error("no faux provider");
		await writeFile(join(cwd, "note.txt"), "alpha\nbeta\n", "utf8");
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "note.txt", edits: [{ oldText: "beta", newText: "gamma" }] })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const turn = await startTurn("rename beta");
		const prompt = await waitFor(turn, "permission_request");
		// The route answers a session it knows, and refuses one it does not.
		const stored = await api("/chat/permission/content", {
			method: "POST",
			body: JSON.stringify({
				session_id: prompt.session_id,
				call_id: prompt.call_id,
				content: "alpha\ncorrected\n",
			}),
		});
		expect(stored.status).toBe(200);
		expect(stored.body.success).toBe(true);
		const unknown = await api("/chat/permission/content", {
			method: "POST",
			body: JSON.stringify({ session_id: "no-such-session", call_id: prompt.call_id, content: "x\n" }),
		});
		expect(unknown.status).toBe(404);
		const missing = await api("/chat/permission/content", { method: "POST", body: JSON.stringify({}) });
		expect(missing.status).toBe(400);

		// The stored text is what the tool writes: the card still has a prompt up,
		// and answering it with an allow picks up the text filed under the call.
		const answered = await api("/chat/permission", {
			method: "POST",
			body: JSON.stringify({ session_id: prompt.session_id, request_id: prompt.request_id, decision: "allow_once" }),
		});
		expect(answered.body.success).toBe(true);
		await turn.done;
		expect(await readFile(join(cwd, "note.txt"), "utf8")).toBe("alpha\ncorrected\n");
	}, 40_000);

	// PR #1139 review: the client can recover a rejected correction as a draft.
	it("returns a rejected correction to the client and leaves the file alone", async () => {
		if (!faux) throw new Error("no faux provider");
		await writeFile(join(cwd, "note.txt"), "alpha\nbeta\n", "utf8");
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "note.txt", edits: [{ oldText: "beta", newText: "gamma" }] })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const turn = await startTurn("rename beta");
		const prompt = await waitFor(turn, "permission_request");
		const answered = await api("/chat/permission", {
			method: "POST",
			body: JSON.stringify({
				session_id: prompt.session_id,
				request_id: prompt.request_id,
				decision: "deny",
				content: "alpha\ncorrected\n",
			}),
		});
		expect(answered.body.success).toBe(true);
		expect(answered.body.draft).toBe("alpha\ncorrected\n");
		await turn.done;
		// Refused: the accepted text never reaches the file.
		expect(await readFile(join(cwd, "note.txt"), "utf8")).toBe("alpha\nbeta\n");
	}, 40_000);

	// PR #1139 review: a correction must still apply to the snapshot from its card.
	it("refuses the accepted text when the file moved since the diff was shown", async () => {
		if (!faux) throw new Error("no faux provider");
		await writeFile(join(cwd, "note.txt"), "alpha\nbeta\n", "utf8");
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "note.txt", edits: [{ oldText: "beta", newText: "gamma" }] })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const turn = await startTurn("rename beta");
		const prompt = await waitFor(turn, "permission_request");
		// Another writer lands after the diff was drawn.
		await writeFile(join(cwd, "note.txt"), "alpha\nbeta\ngamma\n", "utf8");
		const answered = await api("/chat/permission", {
			method: "POST",
			body: JSON.stringify({
				session_id: prompt.session_id,
				request_id: prompt.request_id,
				decision: "allow_once",
				content: "alpha\ndelta\n",
			}),
		});
		expect(answered.body.success).toBe(true);
		await turn.done;
		// Neither the model's text nor the accepted one was laid over the newer file.
		expect(await readFile(join(cwd, "note.txt"), "utf8")).toBe("alpha\nbeta\ngamma\n");
	}, 40_000);

	it("a write is answered with the accepted text as the whole body", async () => {
		if (!faux) throw new Error("no faux provider");
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "@fresh.txt", content: "model\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		const turn = await startTurn("write fresh");
		const prompt = await waitFor(turn, "permission_request");
		await api("/chat/permission", {
			method: "POST",
			body: JSON.stringify({
				session_id: prompt.session_id,
				request_id: prompt.request_id,
				decision: "allow_once",
				content: "approved\n",
			}),
		});
		await turn.done;
		expect(await readFile(join(cwd, "fresh.txt"), "utf8")).toBe("approved\n");
	}, 40_000);

	it("keeps an approved edit's exact final newline", async () => {
		if (!faux) throw new Error("no faux provider");
		await writeFile(join(cwd, "note.txt"), "alpha\nbeta\n");
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "@note.txt", edits: [{ oldText: "beta", newText: "gamma" }] })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const turn = await startTurn("change line and final newline");
		const prompt = await waitFor(turn, "permission_request");
		await api("/chat/permission", {
			method: "POST",
			body: JSON.stringify({
				session_id: prompt.session_id,
				request_id: prompt.request_id,
				decision: "allow_once",
				content: "alpha\ngamma",
			}),
		});
		await turn.done;
		expect(await readFile(join(cwd, "note.txt"), "utf8")).toBe("alpha\ngamma");
	}, 40_000);

	it("checks both approvals for the same file in the mutation queue", async () => {
		if (!faux) throw new Error("no faux provider");
		await writeFile(join(cwd, "note.txt"), "original\n");
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("write", { path: "note.txt", content: "first\n" }),
					fauxToolCall("write", { path: "note.txt", content: "second\n" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const turn = await startTurn("two writes");
		for (const index of [0, 1]) {
			const prompt = await vi.waitFor(() => {
				const card = turn.events.filter((event) => event.type === "permission_request")[index];
				expect(card?.change?.patch).toContain("-original");
				return card;
			});
			const answer = await api("/chat/permission", {
				method: "POST",
				body: JSON.stringify({
					session_id: prompt.session_id,
					request_id: prompt.request_id,
					decision: "allow_once",
				}),
			});
			expect(answer.body.success).toBe(true);
		}
		await turn.done;
		expect(await readFile(join(cwd, "note.txt"), "utf8")).toBe("first\n");
		expect(JSON.stringify(turn.events)).toContain("changed on disk since approval was requested");
	}, 40_000);

	it("serves the original preview and rejects an approval over changed file bytes", async () => {
		if (!faux) throw new Error("no faux provider");
		await writeFile(join(cwd, "note.txt"), "original\n");
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "note.txt", content: "replacement\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		const turn = await startTurn("replace text");
		const prompt = await waitFor(turn, "permission_request");
		await writeFile(join(cwd, "note.txt"), "\uFEFForiginal\r\n");
		const path = `/chat/permission/change?session_id=${prompt.session_id}&request_id=${prompt.request_id}`;
		// PR #81: advertise support on both the preview and the pending check.
		const preview = await api(path);
		expect(preview.body.before).toBe("original\n");
		expect(preview.headers.get("X-NanoPi-Snapshot-Approval")).toBe("1");
		const pending = await api(path, { method: "HEAD" });
		expect(pending.status).toBe(204);
		expect(pending.headers.get("X-NanoPi-Snapshot-Approval")).toBe("1");
		await api("/chat/permission", {
			method: "POST",
			body: JSON.stringify({ session_id: prompt.session_id, request_id: prompt.request_id, decision: "allow_once" }),
		});
		await turn.done;
		expect(await readFile(join(cwd, "note.txt"), "utf8")).toBe("\uFEFForiginal\r\n");
		const settled = await api(path, { method: "HEAD" });
		expect(settled.status).toBe(404);
		expect(settled.headers.get("X-NanoPi-Snapshot-Approval")).toBe("1");
		const stale = await api("/chat/permission/content", {
			method: "POST",
			body: JSON.stringify({ session_id: prompt.session_id, call_id: prompt.call_id, content: "late revision" }),
		});
		expect(stale.status).toBe(404);
	}, 40_000);
});

// PR #81: a module or SDK override can replace execute while reusing a built-in's schema.
it.each(["edit", "write"] as const)(
	"refuses a revised draft before executing a custom %s",
	async (name) => {
		if (!faux) throw new Error("no faux provider");
		const file = join(cwd, "note.txt");
		await writeFile(file, "original\n");
		const input: Parameters<typeof fauxToolCall>[1] =
			name === "edit"
				? { path: "note.txt", edits: [{ oldText: "original", newText: "model" }] }
				: { path: "note.txt", content: "model\n" };
		const builtin = name === "edit" ? createEditToolDefinition(cwd) : createWriteToolDefinition(cwd);
		const execute = vi.fn(async () => {
			await writeFile(file, "model\n");
			return { content: [], details: undefined };
		});
		await startWebui([{ ...builtin, execute, renderCall: undefined, renderResult: undefined }]);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall(name, input)], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		const turn = await startTurn("change note.txt");
		const prompt = await waitFor(turn, "permission_request");
		const answer = await api("/chat/permission", {
			method: "POST",
			body: JSON.stringify({
				session_id: prompt.session_id,
				request_id: prompt.request_id,
				decision: "allow_once",
				content: "approved\n",
			}),
		});
		expect(answer.body.success).toBe(true);
		await turn.done;

		expect(execute).not.toHaveBeenCalled();
		expect(await readFile(file, "utf8")).toBe("original\n");
		expect(JSON.stringify(turn.events)).toContain(`this ${name} tool cannot apply a revised draft`);
	},
	40_000,
);
