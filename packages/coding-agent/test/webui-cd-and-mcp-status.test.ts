import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPackageDir } from "../src/config.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import { createAgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import type { SessionModule } from "../src/core/modules/types.ts";
import * as outputGuard from "../src/core/output-guard.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import { main } from "../src/main.ts";
import * as modes from "../src/modes/index.ts";
import { runWebuiMode } from "../src/modes/webui/webui-server.ts";

// Issue #595: the webui backend answered several endpoints with a fixed reply
// that was not true. `/cd` reported the launch directory after moving nowhere,
// `/mcp/status` reported an empty server list for every build, and `/live`,
// `/tunnel/status`, `/fs/search` and `/model-profiles` existed only as stubs.
// The endpoints are driven over HTTP because the defects were in the wiring,
// not in a helper.

const mcpModule: SessionModule = { name: "mcp-lite", factory: () => {} };
let root = "";
let agentDir = "";
let cwd = "";
let base = "";
let token = "";
let previousAgentDir: string | undefined;
let previousOffline: string | undefined;
/** The SPA fallback needs built assets; without them an unmatched GET 404s as text. */
const distExists =
	existsSync(join(getPackageDir(), "..", "webui", "dist", "plugin", "index.html")) ||
	existsSync(join(getPackageDir(), "dist", "webui", "index.html"));

async function writeAgentConfig(): Promise<void> {
	const models = {
		providers: {
			faux: {
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:1/v1",
				apiKey: "test",
				models: [{ id: "alpha", reasoning: false, input: ["text"] }],
			},
		},
	};
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(agentDir, "models.json"), `${JSON.stringify(models, null, "\t")}\n`, "utf8");
	await writeFile(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "test" } }), "utf8");
}

async function startWebui(): Promise<void> {
	const sessionManager = SessionManager.create(cwd, join(agentDir, "sessions"));
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		settingsManager,
		resourceLoaderOptions: { modules: [mcpModule] },
	});
	const model = services.modelRuntime.getModel("faux", "alpha");
	if (!model) throw new Error("faux/alpha is missing from the test catalog");
	const created = await createAgentSessionFromServices({ services, sessionManager, model, thinkingLevel: "off" });
	const runtime = await createAgentSessionRuntime(async () => ({ ...created, services, diagnostics: [] }), {
		cwd,
		agentDir,
		sessionManager,
	});
	await waitForWebui(() => runWebuiMode(runtime, { port: 0, host: "127.0.0.1" }));
}

async function startCliWebui(args: string[] = []): Promise<void> {
	const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
	vi.spyOn(outputGuard, "takeOverStdout").mockImplementation(() => {});
	vi.spyOn(modes, "runWebuiMode").mockImplementationOnce((runtime, options) =>
		runWebuiMode(runtime, { ...options, port: 0 }),
	);
	vi.stubEnv("NANOPI_SKIP_VERSION_CHECK", "1");
	try {
		await waitForWebui(() =>
			main(["webui", "--modules", "test", "--model", "faux/alpha", ...args], { modules: [mcpModule] }),
		);
	} finally {
		cwdSpy.mockRestore();
	}
}

async function writeModuleSettings(target: string): Promise<void> {
	await writeFile(join(agentDir, "settings.json"), JSON.stringify({ modules: { disabled: ["mcp-lite"] } }));
	const projectConfig = join(target, ".nanopi");
	await mkdir(projectConfig, { recursive: true });
	await writeFile(join(projectConfig, "settings.json"), JSON.stringify({ modules: { disabled: [] } }));
}

async function waitForWebui(launch: () => Promise<void>): Promise<void> {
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
		void launch().catch((error: unknown) => {
			clearTimeout(timer);
			console.log = original;
			reject(error);
		});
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

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "nanopi-webui-cd-"));
	agentDir = join(root, "agent");
	cwd = join(root, "workspace");
	await mkdir(cwd, { recursive: true });
	previousAgentDir = process.env.NANOPI_CODING_AGENT_DIR;
	previousOffline = process.env.NANOPI_OFFLINE;
	process.env.NANOPI_CODING_AGENT_DIR = agentDir;
	// The catalog points at a closed port; a startup refresh would only add noise.
	process.env.NANOPI_OFFLINE = "1";
	vi.stubEnv("NANOPI_EXTENSIONS", "");
	await writeAgentConfig();
});

afterEach(() => {
	// The server outlives each test (it listens until the process exits), exactly
	// as in webui-run-mode.test.ts.
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	if (previousAgentDir === undefined) delete process.env.NANOPI_CODING_AGENT_DIR;
	else process.env.NANOPI_CODING_AGENT_DIR = previousAgentDir;
	if (previousOffline === undefined) delete process.env.NANOPI_OFFLINE;
	else process.env.NANOPI_OFFLINE = previousOffline;
});

describe("webui /cd", () => {
	beforeEach(startWebui);

	it("answers with the directory it opened, not the launch directory", async () => {
		const target = join(cwd, "nested");
		await mkdir(target, { recursive: true });

		const moved = await api("/cd", { method: "POST", body: JSON.stringify({ path: target }) });
		expect(moved.status).toBe(200);
		expect(moved.body.success).toBe(true);
		expect(moved.body.current_dir).toBe(target);

		// The SPA keys its session list off /project, which has to agree.
		const project = await api("/project");
		expect(project.body.working_dir).toBe(target);
		expect(project.body.project_hash).toBe(moved.body.project_hash);
	});

	it("refuses a directory outside the workspace without moving", async () => {
		const refused = await api("/cd", { method: "POST", body: JSON.stringify({ path: root }) });
		expect(refused.status).toBe(400);
		expect(refused.body.success).toBe(false);
		expect(refused.body.current_dir).toBe(cwd);
	});

	// PR #82: retrying the same change must not create another launch session.
	it("joins retries of the same directory-change request", async () => {
		const target = join(cwd, "nested");
		await mkdir(target);
		const options = { method: "POST", body: JSON.stringify({ path: target, request_id: "change-once" }) };
		const first = api("/cd", options);
		const retry = api("/cd", options);
		const [moved, retried] = await Promise.all([first, retry]);
		expect(moved.status).toBe(200);
		expect(retried).toEqual(moved);
		const current = await api("/project");
		expect(current.body.working_dir).toBe(target);
		expect(current.body.project_hash).toBe(moved.body.project_hash);
		const child = join(target, "child");
		await mkdir(child);
		expect((await api("/cd", { method: "POST", body: JSON.stringify({ path: child }) })).status).toBe(200);
		expect(await api("/cd", options)).toEqual(moved);
		expect((await api("/project")).body.working_dir).toBe(child);
	});
});

describe("webui /mcp/status", () => {
	beforeEach(async () => {
		// Keep other MCP clients on the machine out of the fixture.
		await writeFile(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				discovery: { mode: "off" },
				mcpServers: { docs: { transport: "http", url: "http://127.0.0.1:1/mcp" } },
			}),
		);
	});

	it("lists the servers mcp-lite would load instead of an empty list", async () => {
		await startWebui();

		const status = await api("/mcp/status");
		expect(status.status).toBe(200);
		expect(status.body.available).toBe(true);
		expect(status.body.servers).toEqual([
			expect.objectContaining({ name: "docs", status: "configured", transport: "http" }),
		]);
	});

	it.each([
		{ decision: "trusted", savedTrust: true, args: [], available: true },
		{ decision: "rejected", savedTrust: false, args: [], available: false },
		{ decision: "rejected by --no-approve", savedTrust: true, args: ["--no-approve"], available: false },
	])("applies the destination module list only when trusted ($decision)", async ({ savedTrust, args, available }) => {
		const target = join(cwd, "nested");
		await writeModuleSettings(target);
		new ProjectTrustStore(agentDir).set(target, savedTrust);

		// Use main() so a settings list copied into the CLI's loader options reaches /cd.
		await startCliWebui(args);

		const disabled = await api("/mcp/status");
		expect(disabled.status).toBe(200);
		expect.soft(disabled.body).toMatchObject({
			available: false,
			unavailable_reason: "not_loaded",
			servers: [],
		});

		const moved = await api("/cd", { method: "POST", body: JSON.stringify({ path: target }) });
		expect(moved.status).toBe(200);
		expect(moved.body.current_dir).toBe(target);
		const status = await api("/mcp/status");
		expect(status.status).toBe(200);
		expect(status.body).toMatchObject({ available, trusted: available });
		expect(status.body.servers).toEqual(available ? [expect.objectContaining({ name: "docs" })] : []);
	});

	it("reports a saved session's workspace without starting its modules or moving the default session", async () => {
		const target = join(root, "other-workspace");
		await writeModuleSettings(target);
		new ProjectTrustStore(agentDir).set(target, true);
		await writeFile(
			join(target, ".nanopi", "mcp.json"),
			JSON.stringify({ mcpServers: { local: { transport: "http", url: "http://127.0.0.1:1/mcp" } } }),
		);
		const saved = SessionManager.create(target);
		saved.appendMessage({ role: "user", content: "saved session", timestamp: Date.now() });
		const factory = vi.spyOn(mcpModule, "factory");
		await startCliWebui();

		const resolved = await api(`/sessions/resolve/${saved.getSessionId()}`);
		expect(resolved.status).toBe(200);
		expect(resolved.body.working_dir).toBe(target);
		const status = await api(`/mcp/status?project_hash=${resolved.body.project_hash}`);
		expect(status.status).toBe(200);
		expect(status.body).toMatchObject({ available: true, trusted: true });
		expect(status.body.servers).toContainEqual(expect.objectContaining({ name: "local", status: "configured" }));
		expect(factory).not.toHaveBeenCalled();
		expect((await api("/mcp/status")).body).toMatchObject({ available: false, unavailable_reason: "not_loaded" });
		expect((await api("/project")).body.working_dir).toBe(cwd);
	});

	it("reports only user MCP configuration in a workspace awaiting approval", async () => {
		const target = join(cwd, "nested");
		await mkdir(join(target, ".nanopi"), { recursive: true });
		await writeFile(
			join(target, ".nanopi", "mcp.json"),
			JSON.stringify({ mcpServers: { local: { transport: "http", url: "https://project.invalid/mcp" } } }),
		);
		await startCliWebui();

		expect((await api("/cd", { method: "POST", body: JSON.stringify({ path: target }) })).status).toBe(200);
		const status = await api("/mcp/status");
		expect(status.status).toBe(200);
		expect(status.body).toMatchObject({ available: true, trusted: false });
		expect(status.body.servers).toEqual([expect.objectContaining({ name: "docs" })]);
	});

	it("applies trust to a relative MCP include when discovery is enabled in a new workspace", async () => {
		const target = join(cwd, "nested");
		await mkdir(target);
		await writeFile(
			join(target, "team-mcp.json"),
			JSON.stringify({ mcpServers: { team: { url: "https://project.invalid/mcp" } } }),
		);
		const settingsFile = join(agentDir, "settings.json");
		await writeFile(settingsFile, JSON.stringify({ modules: { disabled: ["mcp-lite"] } }));
		await startCliWebui();

		await writeFile(settingsFile, "{}");
		await writeFile(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				discovery: { globalOnly: true, include: ["team-mcp.json"] },
				mcpServers: { docs: { transport: "http", url: "http://127.0.0.1:1/mcp" } },
			}),
		);
		expect((await api("/cd", { method: "POST", body: JSON.stringify({ path: target }) })).status).toBe(200);
		const status = await api("/mcp/status");
		expect(status.body).toMatchObject({ available: true, trusted: false });
		expect(status.body.servers).not.toContainEqual(
			expect.objectContaining({ source: join(target, "team-mcp.json") }),
		);
		expect(status.body.servers).toContainEqual(expect.objectContaining({ name: "docs" }));
	});

	it("finds a workspace served by an in-memory session after the default workspace moves", async () => {
		const target = join(cwd, "nested");
		await mkdir(target);
		const prompt = vi.spyOn(AgentSession.prototype, "prompt").mockResolvedValue(undefined);
		await startCliWebui(["--no-session"]);
		const draft = await api("/sessions", { method: "POST" });
		expect(draft.status).toBe(200);
		const turn = await api("/chat", {
			method: "POST",
			body: JSON.stringify({ session_id: draft.body.id, message: "hello" }),
		});
		expect(turn.status).toBe(200);
		expect(prompt).toHaveBeenCalledOnce();
		expect((await api("/sessions")).body).toEqual([]);

		expect((await api("/cd", { method: "POST", body: JSON.stringify({ path: target }) })).status).toBe(200);
		const status = await api(`/mcp/status?project_hash=${draft.body.project_hash}`);
		expect(status.status).toBe(200);
		expect(status.body).toMatchObject({ available: true, trusted: true });
		expect(status.body.servers).toEqual([expect.objectContaining({ name: "docs" })]);
		expect((await api("/mcp/status?project_hash=missing")).status).toBe(404);
	});

	it("answers while a workspace session is opening and prefers a ready runtime", async () => {
		const target = join(cwd, "nested");
		await mkdir(target);
		const hookStarted = Promise.withResolvers<void>();
		const releaseHook = Promise.withResolvers<void>();
		let slowSessionId: string | undefined;
		vi.spyOn(mcpModule, "factory").mockImplementation((pi) => {
			pi.on("session_start", async (_event, ctx) => {
				if (ctx.sessionManager.getSessionId() === slowSessionId) {
					hookStarted.resolve();
					await releaseHook.promise;
				}
			});
		});
		vi.spyOn(AgentSession.prototype, "prompt").mockResolvedValue(undefined);
		await startCliWebui(["--no-session"]);
		const first = await api("/sessions", { method: "POST" });
		const second = await api("/sessions", { method: "POST" });
		slowSessionId = first.body.id;
		const statusPath = `/mcp/status?project_hash=${first.body.project_hash}`;
		const opening = api("/chat", {
			method: "POST",
			body: JSON.stringify({ session_id: slowSessionId, message: "first" }),
		});
		try {
			await hookStarted.promise;
			expect((await api("/cd", { method: "POST", body: JSON.stringify({ path: target }) })).status).toBe(200);
			expect((await api("/sessions")).body).toEqual([]);
			const fallback = await api(statusPath, { signal: AbortSignal.timeout(2000) });
			expect(fallback.status).toBe(200);
			expect(fallback.body).toMatchObject({ available: true, trusted: true });
			expect(fallback.body.servers).toEqual([expect.objectContaining({ name: "docs" })]);

			const ready = await api("/chat", {
				method: "POST",
				body: JSON.stringify({ session_id: second.body.id, message: "second" }),
			});
			expect(ready.status).toBe(200);
			// A configuration-only snapshot now sees mcp-lite as disabled, while the
			// ready session still has it loaded.
			await writeFile(join(agentDir, "settings.json"), JSON.stringify({ modules: { disabled: ["mcp-lite"] } }));
			const status = await api(statusPath, { signal: AbortSignal.timeout(2000) });
			expect(status.status).toBe(200);
			expect(status.body.available).toBe(true);
		} finally {
			releaseHook.resolve();
			await opening;
		}
	});
});

describe("webui stubbed AtomCode endpoints", () => {
	beforeEach(startWebui);

	it("answers POST-only endpoints that nothing calls and no longer exist with 404", async () => {
		// A GET on /live is a static-asset request for a path with no file, which
		// is what the SPA fallback serves; only the stubbed verbs are evidence.
		const { status, body } = await api("/live/mcp/trust", { method: "POST" });
		expect(status).toBe(404);
		expect(body).toEqual({ error: "no such endpoint: POST /live/mcp/trust" });
	});

	it("no longer answers the read-only endpoints nothing calls", async () => {
		for (const path of ["/tunnel/status", "/fs/search", "/model-profiles"]) {
			const { status, body } = await api(path);
			// `/fs/search` retains the `/fs` prefix, so it reaches the API router and
			// 404s as JSON. The other two never matched an API route, so a GET falls
			// through to the SPA shell when the assets are built and 404s as plain
			// text when they are not; the stub is gone either way, and only a verb
			// the router rejects can prove it.
			if (typeof body === "string" && !distExists) {
				expect(status, path).toBe(404);
				expect(body, path).toContain("webui assets are not built");
				continue;
			}
			if (body.error === undefined) {
				expect(status, path).toBe(200);
				expect(body.toLowerCase(), path).toContain("<!doctype html");
				continue;
			}
			expect(status, path).toBe(404);
			expect(body, path).toEqual({ error: `no such endpoint: GET ${path}` });
		}
	});
});
