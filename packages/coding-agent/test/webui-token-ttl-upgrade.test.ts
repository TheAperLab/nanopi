import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { runWebuiMode } from "../src/modes/webui/webui-server.ts";

// Issue #1072: the launch URL token can expire. The browser presents it as a
// `?token=` query parameter on the /terminal WebSocket upgrade, so expiry must
// be checked before any credential form is compared. These tests drive the real
// server because the upgrade path is where a bypass would actually open a shell.

let runtime: AgentSessionRuntime | undefined;
let root = "";
let agentDir = "";
let cwd = "";
let port = 0;
let token = "";
let previousAgentDir: string | undefined;
let previousOffline: string | undefined;

const TOKEN_TTL_MS = 80;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Raw WebSocket upgrade handshake; returns the HTTP status line from the server. */
function upgrade(queryToken: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, "127.0.0.1");
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error("upgrade did not respond"));
		}, 3_000);
		socket.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		socket.once("data", (chunk) => {
			clearTimeout(timer);
			const line = chunk.toString("utf8").split("\r\n", 1)[0];
			socket.destroy();
			resolve(line);
		});
		socket.once("connect", () => {
			const key = "dGhlIHNhbXBsZSBub25jZQ==";
			socket.write(
				`GET /terminal?token=${encodeURIComponent(queryToken)} HTTP/1.1\r\n` +
					"Host: 127.0.0.1\r\n" +
					"Upgrade: websocket\r\n" +
					"Connection: Upgrade\r\n" +
					`Sec-WebSocket-Key: ${key}\r\n` +
					"Sec-WebSocket-Version: 13\r\n\r\n",
			);
		});
	});
}

beforeEach(async () => {
	previousAgentDir = process.env.NANOPI_CODING_AGENT_DIR;
	previousOffline = process.env.NANOPI_OFFLINE;
	root = await mkdtemp(join(tmpdir(), "nanopi-webui-ttl-"));
	agentDir = join(root, "agent");
	cwd = join(root, "work");
	process.env.NANOPI_CODING_AGENT_DIR = agentDir;
	process.env.NANOPI_OFFLINE = "1";
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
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
	await writeFile(join(agentDir, "models.json"), JSON.stringify(models), "utf8");
	await writeFile(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "test" } }), "utf8");
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
	});
	const model = services.modelRuntime.getModel("faux", "alpha");
	if (!model) throw new Error("faux/alpha is missing from the test catalog");
	const sessionManager = SessionManager.create(cwd, join(agentDir, "sessions"));
	const created = await createAgentSessionFromServices({ services, sessionManager, model, thinkingLevel: "off" });
	runtime = await createAgentSessionRuntime(async () => ({ ...created, services, diagnostics: [] }), {
		cwd,
		agentDir,
		sessionManager,
	});
	const started = await new Promise<{ port: number; token: string }>((resolve, reject) => {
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
				token: new URL(open[1] as string).searchParams.get("token") ?? "",
			});
		};
		void runWebuiMode(runtime as AgentSessionRuntime, {
			port: 0,
			host: "127.0.0.1",
			tokenTtlMs: TOKEN_TTL_MS,
		}).catch(() => {});
	});
	port = started.port;
	token = started.token;
}, 40_000);

afterEach(() => {
	runtime = undefined;
	if (previousAgentDir === undefined) delete process.env.NANOPI_CODING_AGENT_DIR;
	else process.env.NANOPI_CODING_AGENT_DIR = previousAgentDir;
	if (previousOffline === undefined) delete process.env.NANOPI_OFFLINE;
	else process.env.NANOPI_OFFLINE = previousOffline;
});

describe("webui token TTL on the terminal upgrade", () => {
	it("accepts the ?token= credential before expiry", async () => {
		expect(await upgrade(token)).toContain("101 Switching Protocols");
	});

	it("rejects the ?token= credential after expiry", async () => {
		await sleep(TOKEN_TTL_MS + 40);
		expect(await upgrade(token)).toContain("401 Unauthorized");
	});
});
