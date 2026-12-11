import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@nanopi/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { runWebuiMode } from "../src/modes/webui/webui-server.ts";
import { enabledModules } from "../src/modules/index.ts";
import { SUBAGENT_VIEW_CHANNEL } from "../src/modules/shared-channels.ts";

// Issue #978: the subagent widget channel had no browser consumer. Drive the
// real webui turn and assert a `subagents` snapshot reaches the SSE stream.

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
	const sessionManager = SessionManager.create(cwd);
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		resourceLoaderOptions: { modules: enabledModules(), noSkills: true, noPromptTemplates: true },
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

async function active(sessionId?: string): Promise<unknown> {
	const query = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : "";
	const response = await fetch(`${base}/chat/active${query}`, { headers: { authorization: `Bearer ${token}` } });
	expect(response.status).toBe(200);
	return response.json();
}

beforeEach(async () => {
	previousAgentDir = process.env.NANOPI_CODING_AGENT_DIR;
	previousOffline = process.env.NANOPI_OFFLINE;
	root = await mkdtemp(join(tmpdir(), "nanopi-webui-subagent-stream-"));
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
	await startWebui();
}, 40_000);

afterEach(() => {
	runtime = undefined;
	faux?.unregister();
	faux = undefined;
	if (previousAgentDir === undefined) delete process.env.NANOPI_CODING_AGENT_DIR;
	else process.env.NANOPI_CODING_AGENT_DIR = previousAgentDir;
	if (previousOffline === undefined) delete process.env.NANOPI_OFFLINE;
	else process.env.NANOPI_OFFLINE = previousOffline;
});

describe("webui subagent snapshots", () => {
	it("returns current subagent jobs for an idle parent session (#978)", async () => {
		if (!runtime) throw new Error("missing webui fixture");
		const sessionId = runtime.session.sessionId;
		const channel = runtime.session.moduleRegistry.getUIContext().channel(SUBAGENT_VIEW_CHANNEL);
		const job = { id: "sa-1", status: "running", elapsed: "2s", scope: "review", detail: "", report: "" };

		channel.update({ label: "subagent views", kind: "view", jobs: [job] });
		expect(await active(sessionId)).toEqual([{ session_id: sessionId, subagents: [job] }]);
		expect(await active("another-session")).toEqual([]);
		expect(await active()).toEqual([]);

		const failed = { ...job, status: "failed", elapsed: "4s", report: "fixture error" };
		channel.update({ label: "subagent views", kind: "view", jobs: [failed] });
		expect(await active(sessionId)).toEqual([{ session_id: sessionId, subagents: [failed] }]);
		channel.update(undefined);
		expect(await active(sessionId)).toEqual([]);
	});

	it("streams subagent snapshots and live usage without sending messages again", async () => {
		if (!faux) throw new Error("no faux provider");
		faux.setResponses([fauxAssistantMessage("done")]);
		const response = await fetch(`${base}/chat`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
			body: JSON.stringify({ message: "hello" }),
		});
		expect(response.status).toBe(200);
		const text = await response.text();
		const events = text
			.split("\n\n")
			.map((part) => part.split("\n").find((line) => line.startsWith("data:")))
			.filter((line): line is string => Boolean(line))
			.map((line) => JSON.parse(line.slice("data:".length).trim()));
		expect(events.some((event) => event.type === "subagents" && Array.isArray(event.jobs))).toBe(true);
		const usage = events.at(-1);
		const recorded = runtime?.session.getSessionStats();
		expect(recorded?.tokens.input).toBeGreaterThan(0);
		expect(usage).toMatchObject({
			type: "session_usage",
			stats: { input: recorded?.tokens.input, output: recorded?.tokens.output },
		});
		expect(usage).not.toHaveProperty("messages");
		// #978: a streaming tab can acknowledge the same revision that idle tabs poll.
		expect(events.slice(0, -1)).toContainEqual(
			expect.objectContaining({
				type: "done",
				settled_turn_revision: 1,
			}),
		);
	}, 40_000);

	it("streams a completion report as a message during the turn (#978)", async () => {
		if (!faux || !runtime) throw new Error("missing webui fixture");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		faux.setResponses([
			async () => {
				entered.resolve();
				await release.promise;
				return fauxAssistantMessage("first reply");
			},
			fauxAssistantMessage("second reply"),
		]);
		const response = await fetch(`${base}/chat`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
			body: JSON.stringify({ message: "hello" }),
		});
		try {
			await entered.promise;
			expect(runtime.session.moduleRegistry.hasUI()).toBe(false);
			runtime.session.moduleRegistry
				.getUIContext()
				.channel(SUBAGENT_VIEW_CHANNEL)
				.update({
					label: "subagent views",
					kind: "view",
					jobs: [{ id: "fixture", status: "running", elapsed: "", scope: "test", detail: "", report: "" }],
				});
			expect(
				await runtime.session.deliverCustomMessage(
					{ customType: "subagent-complete", content: "report fixture", display: true },
					{ startTurn: true },
				),
			).toBe("queued");
		} finally {
			release.resolve();
		}
		const stream = await response.text();
		expect(stream).toContain('"type":"subagents","jobs":[{"id":"fixture","status":"running"');
		expect(stream).toContain('"type":"subagent_report","message":{"role":"subagent","content":"report fixture"');
		expect(stream).toContain("second reply");
		expect(await active(runtime.session.sessionId)).toContainEqual({
			session_id: runtime.session.sessionId,
			settled_turn_revision: 1,
		});
	});

	it("advances the transcript revision when a report starts a run after the parent settles (#978)", async () => {
		if (!faux || !runtime) throw new Error("missing webui fixture");
		const session = runtime.session;
		const sessionId = session.sessionId;
		const headers = { authorization: `Bearer ${token}` };
		faux.setResponses([fauxAssistantMessage("parent reply"), fauxAssistantMessage("reply to late report")]);
		const parent = await fetch(`${base}/chat`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify({ message: "hello" }),
		});
		expect(parent.status).toBe(200);
		expect(await parent.text()).toContain('"settled_turn_revision":1');
		expect(await active(sessionId)).toEqual([{ session_id: sessionId, settled_turn_revision: 1 }]);

		expect(
			await session.deliverCustomMessage(
				{ customType: "subagent-complete", content: "late subagent report", display: true },
				{ startTurn: true },
			),
		).toBe("started");
		await session.waitForIdle();
		expect(await active(sessionId)).toEqual([{ session_id: sessionId, settled_turn_revision: 2 }]);

		const project = await fetch(`${base}/project`, { headers });
		expect(project.status).toBe(200);
		const { project_hash: hash } = (await project.json()) as { project_hash: string };
		const response = await fetch(`${base}/projects/${hash}/sessions/${sessionId}`, { headers });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			settled_turn_revision: 2,
			messages: expect.arrayContaining([
				expect.objectContaining({ role: "subagent", content: "late subagent report" }),
				expect.objectContaining({ role: "assistant", content: "reply to late report" }),
			]),
		});
	}, 40_000);
});
