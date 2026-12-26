import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AskBrokerEvent, AskBrokerQuestion } from "../src/ask-broker.ts";
import { extraBridge } from "../src/bridge.ts";
import { createExtraExtension } from "../src/extension.ts";
import type { ExtraExtensionAPI, ExtraExtensionContext } from "../src/extension-api.ts";
import { modeEngine } from "../src/mode-engine.ts";
import * as mxc from "../src/mxc.ts";
import { globalExtraSettingsPath } from "../src/settings-store.ts";

// The webui switches the process-wide mode engine, so the session's tool set has
// to follow the engine for every frontend, and a session start must not reset a
// mode the user picked on the settings page. Both defects lived in the extension
// wiring, so the tests drive the real factory with a fake extension API.

const TOOLS = ["read", "write", "edit", "bash", "grep"];

/** Status key the extension writes its footer line under. */
const MODE_STATUS_KEY = "mode";
/** Last footer status the extension pushed, captured from the status channel. */
let modeStatus: string | undefined;

let home = "";
let previousAgentDir: string | undefined;
const openSessions = new Set<() => void>();
let nextSession = 1;

beforeEach(() => {
	previousAgentDir = process.env.NANOPI_CODING_AGENT_DIR;
	home = mkdtempSync(join(tmpdir(), "nanopi-extra-mode-"));
	process.env.NANOPI_CODING_AGENT_DIR = home;
	resetEngine();
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const shutdown of openSessions) shutdown();
	if (previousAgentDir === undefined) delete process.env.NANOPI_CODING_AGENT_DIR;
	else process.env.NANOPI_CODING_AGENT_DIR = previousAgentDir;
	resetEngine();
});

/** Reset the process-wide mode between tests. */
function resetEngine(): void {
	modeEngine.setMode("standard");
	modeEngine.setYolo(false);
	modeStatus = undefined;
}

function fakeApi(flags: Record<string, boolean | string> = {}): {
	api: ExtraExtensionAPI;
	sessionId: string;
	active: () => string[];
	start: (mode: string, reason?: "startup" | "new" | "reload") => void;
	shutdown: () => void;
	has: (name: string) => boolean;
	run: (name: string, args?: string) => Promise<string | undefined>;
	status: () => string | undefined;
	handlers: () => Map<string, (event: unknown, ctx: ExtraExtensionContext) => unknown>;
} {
	const sessionId = `test-${nextSession++}`;
	let active = [...TOOLS];
	let sessionContext: ExtraExtensionContext | undefined;
	const handlers = new Map<string, (event: unknown, ctx: ExtraExtensionContext) => unknown>();
	const shutdown = () => {
		if (!sessionContext) return;
		const ctx = sessionContext;
		sessionContext = undefined;
		openSessions.delete(shutdown);
		void handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "unload" }, ctx);
	};
	const api = {
		registerFlag: () => undefined,
		registerCommand: (name: string, options: { handler: (args: string, ctx: ExtraExtensionContext) => unknown }) => {
			handlers.set(`command:${name}`, options.handler as (event: unknown, ctx: ExtraExtensionContext) => unknown);
		},
		on: (event: string, handler: (payload: unknown, ctx: ExtraExtensionContext) => unknown) => {
			handlers.set(event, (payload, ctx) => {
				if (event === "session_start") {
					sessionContext = ctx;
					openSessions.add(shutdown);
				}
				return handler(payload, ctx);
			});
		},
		registerProvider: () => undefined,
		sendUserMessage: () => undefined,
		getAllTools: () => TOOLS.map((name) => ({ name })),
		getActiveTools: () => [...active],
		setActiveTools: (names: string[]) => {
			active = [...names];
		},
		getFlag: (name: string) => flags[name],
	} as unknown as ExtraExtensionAPI;
	const notes: string[] = [];
	return {
		api,
		sessionId,
		shutdown,
		active: () => active,
		has: (name) => handlers.has(`command:${name}`),
		handlers: () => handlers,
		status: () => modeStatus,
		run: async (name, args = "") => {
			const ctx = {
				mode: "tui",
				cwd: home,
				hasUI: false,
				ui: {
					select: async () => undefined,
					notify: (message: string) => notes.push(message),
					setStatus: (key: string, text: string | undefined) => {
						if (key === MODE_STATUS_KEY) modeStatus = text;
					},
					getEditorText: () => "",
					setTitle: () => undefined,
					theme: { fg: (_color: string, text: string) => text },
				},
			} as unknown as ExtraExtensionContext;
			await handlers.get(`command:${name}`)?.(args, ctx);
			return notes.at(-1);
		},
		start: (mode, reason = "startup") => {
			const ctx = {
				mode,
				hasUI: false,
				sessionManager: { getSessionId: () => sessionId },
				cwd: home,
				model: undefined,
				modelRegistry: undefined,
				ui: {
					select: async () => undefined,
					notify: () => undefined,
					setStatus: (key: string, text: string | undefined) => {
						if (key === MODE_STATUS_KEY) modeStatus = text;
					},
					getEditorText: () => "",
					setTitle: () => undefined,
					theme: { fg: (_color: string, text: string) => text },
				},
				getContextUsage: () => undefined,
			} as unknown as ExtraExtensionContext;
			void handlers.get("session_start")?.({ type: "session_start", reason }, ctx);
		},
	};
}

describe("extra runtime lifecycle", () => {
	test("starts with --yolo while another registered factory is still unbound", () => {
		const unbound = fakeApi();
		const actions = vi.spyOn(unbound.api, "getAllTools").mockImplementation(() => {
			throw new Error("Module runtime not initialized");
		});
		createExtraExtension(unbound.api);
		const live = fakeApi({ yolo: true });
		createExtraExtension(live.api);

		expect(() => live.start("tui")).not.toThrow();
		expect(modeEngine.yolo).toBe(true);
		expect(actions).not.toHaveBeenCalled();
	});

	test("runs /plan after unload without calling the old runtime or clearing the new bridge", async () => {
		const old = fakeApi();
		createExtraExtension(old.api);
		old.start("tui");
		const live = fakeApi();
		const send = vi.spyOn(live.api, "sendUserMessage");
		createExtraExtension(live.api);
		live.start("tui");
		old.shutdown();
		const actions = vi.spyOn(old.api, "getAllTools").mockImplementation(() => {
			throw new Error("Module runtime not initialized");
		});

		await expect(live.run("plan", "Inspect mode switching")).resolves.toBeUndefined();
		expect(modeEngine.mode).toBe("plan");
		expect(send).toHaveBeenCalledWith("Inspect mode switching");
		expect(extraBridge.subsystemStatus().length).toBeGreaterThan(0);
		expect(actions).not.toHaveBeenCalled();
		live.shutdown();
		expect(extraBridge.subsystemStatus()).toEqual([]);
	});

	test("rebinds once after shutdown and reload", () => {
		const fake = fakeApi();
		createExtraExtension(fake.api);
		fake.start("tui");
		fake.shutdown();
		fake.start("tui", "reload");
		fake.start("tui", "reload");
		const getTools = vi.spyOn(fake.api, "getAllTools");

		modeEngine.setMode("minimal");
		expect(fake.active()).toEqual(["bash"]);
		expect(getTools).toHaveBeenCalledTimes(1);
	});
});

describe("webui mode switching", () => {
	test("a mode switched from the webui narrows the active tools", () => {
		const fake = fakeApi();
		createExtraExtension(fake.api);
		fake.start("webui");
		expect(fake.active()).toEqual(TOOLS);

		// The engine notify is what carries the tool set to every frontend: before
		// the fix only the TUI badge listened, so the webui changed the mode while
		// the session kept every tool.
		modeEngine.setMode("minimal", "webui");
		expect(fake.active()).toEqual(["bash"]);

		// Leaving minimal restores the tool set captured on entry.
		modeEngine.setMode("standard", "webui");
		expect(fake.active()).toEqual(TOOLS);
	});

	test("the bridge restores each live session's own tools", () => {
		const first = fakeApi();
		createExtraExtension(first.api);
		first.api.setActiveTools(["bash", "read"]);
		first.start("webui");
		const second = fakeApi();
		createExtraExtension(second.api);
		second.api.setActiveTools(["bash", "edit"]);
		second.start("webui");

		expect(extraBridge.setMode("minimal")).toEqual({ ok: true, mode: "minimal" });
		expect(first.active()).toEqual(["bash"]);
		expect(second.active()).toEqual(["bash"]);
		expect(extraBridge.setMode("bogus")).toMatchObject({ ok: false });
		expect(modeEngine.mode).toBe("minimal");

		expect(extraBridge.setMode("plan")).toEqual({ ok: true, mode: "plan" });
		expect(first.active()).toEqual(["bash", "read"]);
		expect(second.active()).toEqual(["bash", "edit"]);
	});

	test.each([false, true])("a session opened in minimal respects saved switches (previous yolo: %s)", (yolo) => {
		mkdirSync(join(home, "extra"), { recursive: true });
		writeFileSync(globalExtraSettingsPath(), JSON.stringify({ subsystems: { lsp: false } }), "utf8");
		const fake = fakeApi();
		const initialTools = [...TOOLS, "lsp_diagnostics"];
		vi.spyOn(fake.api, "getAllTools").mockReturnValue(initialTools.map((name) => ({ name })));
		fake.api.setActiveTools(initialTools);
		createExtraExtension(fake.api);

		modeEngine.setMode("minimal", "webui");
		modeEngine.setYolo(yolo);
		fake.start("webui");
		expect(fake.active()).toEqual(["bash"]);

		expect(extraBridge.setMode("standard")).toEqual({ ok: true, mode: "standard" });
		expect(fake.active()).toEqual(TOOLS);
	});

	test("restoring tools reconciles the PowerShell fallback with the current MXC backend", async () => {
		vi.spyOn(mxc, "detectMxc").mockReturnValue({
			available: true,
			kind: "mxc",
			launcher: "C:\\MXC\\wxc-exec.exe",
			shells: { powershell: { exe: "C:\\Tools\\pwsh.exe", root: "C:\\Tools" } },
		});
		const fake = fakeApi();
		vi.spyOn(fake.api, "getAllTools").mockReturnValue([...TOOLS, "powershell"].map((name) => ({ name })));
		createExtraExtension(fake.api);
		fake.start("tui");

		await fake.run("minimal");
		expect(await fake.run("sandbox", "on --engine mxc")).toContain("mxc (network off; powershell)");
		expect(fake.active()).toEqual(["bash", "powershell"]);
		await fake.run("minimal");
		expect(fake.active()).toEqual([...TOOLS, "powershell"]);

		await fake.run("minimal");
		await fake.run("sandbox", "off");
		expect(fake.active()).toEqual(["bash"]);
		await fake.run("minimal");
		expect(fake.active()).toEqual(TOOLS);
	});

	test("a webui session start keeps the mode the user picked", () => {
		const fake = fakeApi();
		createExtraExtension(fake.api);
		fake.start("webui");
		modeEngine.setMode("plan", "webui");
		// Creating a session used to replay `defaultMode` over the live choice,
		// which is what the SPA does on the first send of a tab.
		fake.start("webui", "new");
		expect(modeEngine.mode).toBe("plan");
	});

	test("a tui session start still applies the configured default mode", () => {
		const fake = fakeApi();
		createExtraExtension(fake.api);
		fake.start("webui");
		modeEngine.setMode("plan", "webui");
		fake.start("tui", "new");
		expect(modeEngine.mode).toBe("standard");
	});
});

test("shutting down one webui session dismisses only its pending cards", async () => {
	const a = fakeApi();
	const b = fakeApi();
	createExtraExtension(a.api);
	createExtraExtension(b.api);
	a.start("webui");
	b.start("webui");
	const first = extraBridge.promptsForSession(a.sessionId);
	const second = extraBridge.promptsForSession(b.sessionId);
	const questions: AskBrokerQuestion[] = [
		{ header: "Plan", question: "Go ahead?", mode: "single", options: [{ label: "yes" }] },
	];
	const permission = { callId: "same", toolName: "bash", summary: "echo hi", args: {} };
	const askA = first.asks.ask(questions);
	const permissionA = first.permissions.prompter(permission);
	const askB = second.asks.ask(questions);
	const permissionB = second.permissions.prompter(permission);
	const bAskId = second.asks.pending!.requestId;
	const bPermissionId = second.permissions.pending!.requestId;

	a.shutdown();
	await expect(askA).resolves.toBeUndefined();
	await expect(permissionA).resolves.toBeUndefined();
	expect(extraBridge.findSessionPrompts(a.sessionId)).toBeUndefined();
	expect(second.asks.answer(bAskId, { type: "batch", answers: [] })).toBe(true);
	expect(second.permissions.answer(bPermissionId, "deny")).toBe(true);
	await expect(askB).resolves.toMatchObject({ type: "batch" });
	await expect(permissionB).resolves.toBe("deny");
});

describe("plan exit prompt by frontend", () => {
	const EXIT_OPTIONS = ["Exit plan mode and execute", "Keep planning (type what to change)"];

	function webuiCtx(): ExtraExtensionContext {
		return {
			mode: "webui",
			hasUI: false,
			cwd: home,
			model: undefined,
			modelRegistry: undefined,
			ui: {
				select: async () => undefined,
				notify: () => undefined,
				setStatus: () => undefined,
				getEditorText: () => "",
				setTitle: () => undefined,
				theme: { fg: (_color: string, text: string) => text },
			},
			getContextUsage: () => undefined,
		} as unknown as ExtraExtensionContext;
	}

	/** Arm `/plan`, settle a turn, and capture the question the webui card receives. */
	async function settleWebuiPlan(
		fake: ReturnType<typeof fakeApi>,
		sent: string[],
	): Promise<{ requestId: number; questions: AskBrokerQuestion[] }> {
		const prompt = new Promise<{ requestId: number; questions: AskBrokerQuestion[] }>((resolve) => {
			const unsubscribe = extraBridge.promptsForSession(fake.sessionId).asks.subscribe((event: AskBrokerEvent) => {
				if (event.type !== "prompt") return;
				unsubscribe();
				resolve({ requestId: event.requestId, questions: event.questions });
			});
		});
		await fake.run("plan");
		sent.length = 0;
		fake.handlers().get("agent_settled")?.({ type: "agent_settled", aborted: false, messages: [] }, webuiCtx());
		return prompt;
	}

	test("the webui asks through the bridge and executes on approval", async () => {
		const fake = fakeApi();
		const sent: string[] = [];
		fake.api.sendUserMessage = (content) => sent.push(content);
		createExtraExtension(fake.api);
		fake.start("webui");

		const { requestId, questions } = await settleWebuiPlan(fake, sent);
		expect(questions[0]).toMatchObject({
			question: "Execute it, or keep refining?",
			options: EXIT_OPTIONS.map((label) => ({ label })),
			custom: false,
		});

		extraBridge.promptsForSession(fake.sessionId).asks.answer(requestId, {
			type: "single",
			answer: { declined: false, selected: [EXIT_OPTIONS[0]], text: null },
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(modeEngine.mode).toBe("standard");
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain("Plan approved");
	});

	test("the webui keeps planning when the exit prompt is declined", async () => {
		const fake = fakeApi();
		const sent: string[] = [];
		fake.api.sendUserMessage = (content) => sent.push(content);
		createExtraExtension(fake.api);
		fake.start("webui");

		const { requestId } = await settleWebuiPlan(fake, sent);
		extraBridge.promptsForSession(fake.sessionId).asks.answer(requestId, {
			type: "single",
			answer: { declined: false, selected: [EXIT_OPTIONS[1]], text: null },
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(modeEngine.mode).toBe("plan");
		expect(sent).toEqual([]);
	});
});

describe("run-mode CLI flags", () => {
	test("--minimal starts a session in minimal mode", () => {
		const fake = fakeApi({ minimal: true });
		createExtraExtension(fake.api);
		fake.start("tui", "new");
		expect(modeEngine.mode).toBe("minimal");
		expect(fake.active()).toEqual(["bash"]);
		fake.api.setActiveTools(TOOLS);
	});

	test("--plan starts a session in plan mode", () => {
		const fake = fakeApi({ plan: true });
		createExtraExtension(fake.api);
		fake.start("tui", "new");
		expect(modeEngine.mode).toBe("plan");
	});

	test("--plan wins over the configured default", () => {
		// The settings file still says minimal; the flag is the more specific request.
		mkdirSync(join(home, "extra"), { recursive: true });
		writeFileSync(globalExtraSettingsPath(), JSON.stringify({ defaultMode: "minimal", subsystems: {} }), "utf8");
		const fake = fakeApi({ plan: true });
		createExtraExtension(fake.api);
		fake.start("tui", "new");
		expect(modeEngine.mode).toBe("plan");
		fake.api.setActiveTools(TOOLS);
	});

	test("no flag falls back to the settings default", () => {
		mkdirSync(join(home, "extra"), { recursive: true });
		writeFileSync(globalExtraSettingsPath(), JSON.stringify({ defaultMode: "plan", subsystems: {} }), "utf8");
		const fake = fakeApi();
		createExtraExtension(fake.api);
		fake.start("tui", "new");
		expect(modeEngine.mode).toBe("plan");
	});
});

describe("slash commands for the mode switches", () => {
	test("/mode is not registered: one command per mode, no dispatcher", async () => {
		const fake = fakeApi();
		createExtraExtension(fake.api);
		fake.start("tui", "new");
		expect(fake.has("mode")).toBe(false);
		expect(fake.has("plan")).toBe(true);
		expect(fake.has("minimal")).toBe(true);
	});

	test("/minimal switches the mode and narrows the tool set", async () => {
		const fake = fakeApi();
		createExtraExtension(fake.api);
		fake.start("tui", "new");
		expect(await fake.run("minimal")).toBe("Switched to minimal mode");
		expect(modeEngine.mode).toBe("minimal");
		expect(fake.active()).toEqual(["bash"]);
		fake.api.setActiveTools(TOOLS);
	});

	test("/yolo toggles yolo without persisting it", async () => {
		const fake = fakeApi();
		createExtraExtension(fake.api);
		fake.start("tui", "new");
		expect(modeEngine.yolo).toBe(false);
		await fake.run("yolo", "on");
		expect(modeEngine.yolo).toBe(true);
		expect(await fake.run("yolo")).toBe("Left yolo mode");
		expect(modeEngine.yolo).toBe(false);
	});

	test("a bare /yolo flips the switch instead of reporting it", async () => {
		const fake = fakeApi();
		createExtraExtension(fake.api);
		fake.start("tui", "new");
		expect(await fake.run("yolo")).toBe("Yolo mode on");
		expect(modeEngine.yolo).toBe(true);
		expect(await fake.run("yolo")).toBe("Left yolo mode");
		expect(modeEngine.yolo).toBe(false);
	});

	test("/minimal typed twice leaves minimal mode", async () => {
		const fake = fakeApi();
		createExtraExtension(fake.api);
		fake.start("tui", "new");
		expect(await fake.run("minimal")).toBe("Switched to minimal mode");
		expect(fake.active()).toEqual(["bash"]);
		expect(await fake.run("minimal")).toBe("Left minimal mode");
		expect(modeEngine.mode).toBe("standard");
		expect(fake.active()).toEqual(TOOLS);
		// The badge goes with the mode: standard is the absence of one.
		expect(fake.status()).toBeUndefined();
	});

	test("/minimal from plan mode says plan was left", async () => {
		const fake = fakeApi();
		createExtraExtension(fake.api);
		fake.start("tui", "new");
		await fake.run("plan");
		expect(await fake.run("minimal")).toBe("Switched to minimal mode (left plan mode)");
		expect(modeEngine.mode).toBe("minimal");
		fake.api.setActiveTools(TOOLS);
	});

	test("no command names standard: the mode's own command turns it off", async () => {
		const fake = fakeApi();
		createExtraExtension(fake.api);
		fake.start("tui", "new");
		expect(fake.has("standard")).toBe(false);
	});

	test("/plan typed twice asks for a plan again, it does not leave plan mode", async () => {
		const fake = fakeApi();
		createExtraExtension(fake.api);
		fake.start("tui", "new");
		await fake.run("plan");
		expect(modeEngine.mode).toBe("plan");
		expect(await fake.run("plan")).toContain("Already in plan mode");
		expect(modeEngine.mode).toBe("plan");
	});
});

describe("permission prompts by frontend", () => {
	/** Drive one `bash` tool_call through the gate and report whether it was blocked. */
	async function runBashCall(
		fake: ReturnType<typeof fakeApi>,
		session: { mode: string; hasUI: boolean; select: () => Promise<string | undefined> },
		notes: string[],
	): Promise<{ blocked: boolean; reason?: string; asked: number }> {
		return runToolCall(fake, session, notes, "bash", { command: "echo hi" });
	}

	/** The same for any tool name: the gate keys off it, not off the arguments. */
	async function runToolCall(
		fake: ReturnType<typeof fakeApi>,
		session: { mode: string; hasUI: boolean; select: () => Promise<string | undefined> },
		notes: string[],
		toolName: string,
		input: Record<string, unknown>,
	): Promise<{ blocked: boolean; reason?: string; asked: number }> {
		let asked = 0;
		const ctx = {
			mode: session.mode,
			hasUI: session.hasUI,
			cwd: home,
			model: undefined,
			modelRegistry: undefined,
			ui: {
				select: async () => {
					asked++;
					return session.select();
				},
				notify: (message: string) => notes.push(message),
				setStatus: () => undefined,
				getEditorText: () => "",
				setTitle: () => undefined,
				theme: { fg: (_color: string, text: string) => text },
			},
			getContextUsage: () => undefined,
		} as unknown as ExtraExtensionContext;
		const handlers = fake.handlers();
		await handlers.get("session_start")?.({ type: "session_start", reason: "new" }, ctx);
		const result = (await handlers.get("tool_call")?.(
			{ type: "tool_call", toolCallId: "call-1", toolName, input },
			ctx,
		)) as { block?: boolean; reason?: string } | undefined;
		return { blocked: result?.block === true, reason: result?.reason, asked };
	}

	test("a session with no prompt runs gated calls instead of denying them all", async () => {
		// Print mode, `--output json` and every subagent land here: the fake
		// prompter used to settle each call as dismissed, which left subagents
		// unable to edit or write a file.
		const fake = fakeApi();
		createExtraExtension(fake.api);
		const notes: string[] = [];
		const outcome = await runBashCall(fake, { mode: "print", hasUI: false, select: async () => undefined }, notes);
		expect(outcome).toEqual({ blocked: false, reason: undefined, asked: 0 });
	});

	test("an interactive session still asks", async () => {
		const fake = fakeApi();
		createExtraExtension(fake.api);
		const notes: string[] = [];
		const outcome = await runBashCall(
			fake,
			{ mode: "tui", hasUI: true, select: async () => "Reject (this call only)" },
			notes,
		);
		expect(outcome.asked).toBe(1);
		expect(outcome.blocked).toBe(true);
	});

	test("a paid image generation asks before the model spends anything", async () => {
		// `generate_image` is in GATED_TOOL_NAMES: the guideline lets the model
		// draw on its own when the task's output is an image, so the gate is the
		// only place the spend is approved (issue #757).
		const fake = fakeApi();
		createExtraExtension(fake.api);
		const notes: string[] = [];
		const outcome = await runToolCall(
			fake,
			{ mode: "tui", hasUI: true, select: async () => "Reject (this call only)" },
			notes,
			"generate_image",
			{ prompt: "a red fox" },
		);
		expect(outcome).toMatchObject({ asked: 1, blocked: true });
	});

	test("delegating a writing subagent asks before the child starts", async () => {
		// Issue #965: a child runs headless (`--output json -p`), where the gate
		// cannot prompt. Its only approval point is the parent's `subagent` call,
		// so that call is gated even though no file is written in this process.
		const fake = fakeApi();
		createExtraExtension(fake.api);
		const notes: string[] = [];
		const outcome = await runToolCall(
			fake,
			{ mode: "tui", hasUI: true, select: async () => "Reject (this call only)" },
			notes,
			"subagent",
			{ action: "spawn", task: "rewrite the config", tools: "read,write,bash" },
		);
		expect(outcome).toMatchObject({ asked: 1, blocked: true });
	});

	test("an applied LSP edit asks, but a preview does not", async () => {
		// `lsp_edit` writes workspace-wide with apply=true; a dry run changes
		// nothing and stays outside the gate like the other read-only LSP tools.
		const fake = fakeApi();
		createExtraExtension(fake.api);
		const notes: string[] = [];
		const preview = await runToolCall(
			fake,
			{ mode: "tui", hasUI: true, select: async () => "Reject (this call only)" },
			notes,
			"lsp_edit",
			{ kind: "rename", newName: "renamed", apply: false },
		);
		expect(preview).toEqual({ blocked: false, reason: undefined, asked: 0 });

		const applied = await runToolCall(
			fake,
			{ mode: "tui", hasUI: true, select: async () => "Reject (this call only)" },
			notes,
			"lsp_edit",
			{ kind: "rename", newName: "renamed", apply: true },
		);
		expect(applied).toMatchObject({ asked: 1, blocked: true });
	});

	test("picking Explain in the dialog pauses the call instead of rejecting it", async () => {
		// Explain used to return `undefined`, which the gate settled as a dismissal:
		// the model was told the user rejected the very call they asked about. The
		// pause is one turn plus the answer to the prompt that follows it, so the
		// dialog answers Explain first and Allow once second.
		const fake = fakeApi();
		createExtraExtension(fake.api);
		const explained: string[] = [];
		fake.api.sendUserMessage = (content: string) => explained.push(content);
		const answers = ["Explain what this does", "Allow once (this call only)"];
		const notes: string[] = [];
		const outcome = await runBashCall(fake, { mode: "tui", hasUI: true, select: async () => answers.shift() }, notes);
		expect(outcome).toEqual({ blocked: false, reason: undefined, asked: 2 });
		expect(explained.length).toBe(1);
		expect(explained[0]).toContain("Explain what it does and why");
	});
});
