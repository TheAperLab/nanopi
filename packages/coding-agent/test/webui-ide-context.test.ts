import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@nanopi/pi-ai/compat";
import { extraBridge, modeEngine } from "@nanopi/pi-extra";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { runWebuiMode } from "../src/modes/webui/webui-server.ts";
import { enabledModules } from "../src/modules/index.ts";

// Issue #1124: the VS Code shell posts the editor's open files to the workspace
// daemon (`POST /ide/context`), the daemon renders them into the next turn's
// prompt, and an `edit`/`write` permission card carries the diff the call would
// make. A file change is approved from that diff, never applied before it.

let runtime: AgentSessionRuntime | undefined;
let root = "";
let agentDir = "";
let cwd = "";
let base = "";
let token = "";
let previousAgentDir: string | undefined;
let previousOffline: string | undefined;
let faux: ReturnType<typeof registerFauxProvider> | undefined;

async function startWebui(): Promise<void> {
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
	extraBridge.setIdeContext(undefined);
	await startWebui();
}, 40_000);

afterEach(async () => {
	if (runtime) {
		await api("/chat/stop-all", { method: "POST", signal: AbortSignal.timeout(5_000) });
		await runtime.dispose();
	}
	runtime = undefined;
	faux?.unregister();
	faux = undefined;
	extraBridge.setIdeContext(undefined);
	if (previousAgentDir === undefined) delete process.env.NANOPI_CODING_AGENT_DIR;
	else process.env.NANOPI_CODING_AGENT_DIR = previousAgentDir;
	if (previousOffline === undefined) delete process.env.NANOPI_OFFLINE;
	else process.env.NANOPI_OFFLINE = previousOffline;
});

describe("webui editor context", () => {
	it("stores the posted open files and shows them to the model on the next turn", async () => {
		if (!faux) throw new Error("no faux provider");
		const posted = await api("/ide/context", {
			method: "POST",
			body: JSON.stringify({ files: ["src/a.ts", "src/b.ts"], active: "src/b.ts" }),
		});
		expect(posted.status).toBe(200);
		expect(posted.body).toMatchObject({ ok: true, context: { files: ["src/a.ts", "src/b.ts"], active: "src/b.ts" } });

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

	it("leaves the section out of a prompt when no editor reported, and clears on an empty post", async () => {
		if (!faux) throw new Error("no faux provider");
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
		await (await startTurn("no editor here")).done;
		expect(JSON.stringify(requests[0].messages)).not.toContain("ide_context");

		await api("/ide/context", { method: "POST", body: JSON.stringify({ files: ["src/a.ts"] }) });
		const cleared = await api("/ide/context", { method: "POST", body: JSON.stringify({ files: [] }) });
		expect(cleared.body.context).toBeNull();
		await (await startTurn("still no editor")).done;
		expect(JSON.stringify(requests[1].messages)).not.toContain("ide_context");
	}, 40_000);
});

describe("webui change preview in the permission card", () => {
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
});
