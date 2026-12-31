import type * as ChildProcess from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Credential } from "@nanopi/pi-ai";
import { devinProvider } from "@nanopi/pi-ai/providers/devin";
import { bytesField, decodeProto, uintField } from "@nanopi/pi-ai/utils/protobuf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { resetCompletionCaches } from "../src/inline-completion/index.ts";
import { runWebuiMode } from "../src/modes/webui/webui-server.ts";

// The `auto` cases below must not pick up a GitHub login from the machine they
// run on: `gh auth token` is made to fail and `.netrc` points nowhere, so only
// the environment variables each case clears can supply a token. The callback
// form of `execFile` stays real for the other callers in the process.
const childProcessMocks = vi.hoisted(() => ({ gh: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof ChildProcess>();
	const execFile = ((...args: Parameters<typeof actual.execFile>) =>
		actual.execFile(...args)) as typeof actual.execFile;
	return {
		...actual,
		execFile: Object.assign(execFile, {
			[Symbol.for("nodejs.util.promisify.custom")]: childProcessMocks.gh,
		}),
	};
});

// Issue #1105: the VS Code extension asks `POST /completions` for editor inline
// completion. The endpoint runs `completeInline` against the configured source:
// a FIM model through the model runtime (here a local server) or GitHub
// Copilot. The server always answers 200 with `{text}` and, on failure, an
// `error` string the extension logs instead of showing per-keystroke dialogs.

let root = "";
let agentDir = "";
let cwd = "";
let base = "";
let token = "";
let fichServer: Server | undefined;
let fichUrl = "";
const completionRequests: Array<Record<string, unknown>> = [];
let previousAgentDir: string | undefined;
let previousOffline: string | undefined;
let heldResponseClosed: (() => void) | undefined;
const loopbackFetch = globalThis.fetch;

async function startFimServer(): Promise<void> {
	fichServer = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk as Buffer));
		req.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
			completionRequests.push(body);
			if (heldResponseClosed) {
				res.once("close", heldResponseClosed);
				return;
			}
			// The CodeWhisperer route answers JSON, the FIM route answers an SSE stream.
			if (req.url?.endsWith("/generatecompletions")) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ completions: [{ content: "return a + b;" }] }));
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(`data: ${JSON.stringify({ choices: [{ text: "return a + b;" }] })}\n\n`);
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((resolve) => fichServer!.listen(0, "127.0.0.1", resolve));
	const address = fichServer.address();
	fichUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}

async function writeAgentConfig(completionModel: string, credentials: Record<string, Credential> = {}): Promise<void> {
	await mkdir(agentDir, { recursive: true });
	await writeFile(
		join(agentDir, "models.json"),
		`${JSON.stringify(
			{
				providers: {
					fim: {
						api: "openai-completions",
						baseUrl: `${fichUrl}/beta`,
						apiKey: "test",
						models: [{ id: "fim-model", reasoning: false, input: ["text"] }],
					},
				},
			},
			null,
			"\t",
		)}\n`,
		"utf8",
	);
	await writeFile(
		join(agentDir, "auth.json"),
		JSON.stringify({ fim: { type: "api_key", key: "test" }, ...credentials }),
		"utf8",
	);
	await writeFile(join(agentDir, "settings.json"), JSON.stringify({ completion: { model: completionModel } }), "utf8");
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

async function startWebui(offline = false) {
	const sessionManager = SessionManager.create(cwd, join(agentDir, "sessions"));
	// `completion.model` lives in settings.json, so the test reads it from disk
	// the way the CLI does.
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		settingsManager,
		resourceLoaderOptions: { modules: [{ name: "test-module", factory: () => {} }] },
	});
	const model = services.modelRuntime.getModel("fim", "fim-model");
	if (!model) throw new Error("fim/fim-model is missing from the test catalog");
	const created = await createAgentSessionFromServices({ services, sessionManager, model, thinkingLevel: "off" });
	const runtime = await createAgentSessionRuntime(async () => ({ ...created, services, diagnostics: [] }), {
		cwd,
		agentDir,
		sessionManager,
	});
	await waitForWebui(() => runWebuiMode(runtime, { port: 0, host: "127.0.0.1" }));
	if (!offline) delete process.env.NANOPI_OFFLINE;
	return services.modelRuntime;
}

async function api(path: string, body: unknown): Promise<{ status: number; body: any }> {
	const response = await fetch(`${base}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
		body: JSON.stringify(body),
	});
	return { status: response.status, body: await response.json() };
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "nanopi-webui-completions-"));
	agentDir = join(root, "agent");
	cwd = join(root, "workspace");
	await mkdir(cwd, { recursive: true });
	previousAgentDir = process.env.NANOPI_CODING_AGENT_DIR;
	previousOffline = process.env.NANOPI_OFFLINE;
	process.env.NANOPI_CODING_AGENT_DIR = agentDir;
	process.env.NANOPI_OFFLINE = "1";
	vi.stubEnv("NANOPI_EXTENSIONS", "");
	// `auto` tries GitHub Copilot first; keep the machine's own GitHub sign-in
	// out of these cases so the local server is the only thing asked.
	childProcessMocks.gh.mockRejectedValue(new Error("gh is not installed"));
	vi.stubEnv("GH_TOKEN", "");
	vi.stubEnv("GITHUB_TOKEN", "");
	vi.stubEnv("COPILOT_GITHUB_TOKEN", "");
	vi.stubEnv("NETRC", "/invalid-netrc-path-for-test");
	resetCompletionCaches();
	completionRequests.length = 0;
	heldResponseClosed = undefined;
	await startFimServer();
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	if (previousAgentDir === undefined) delete process.env.NANOPI_CODING_AGENT_DIR;
	else process.env.NANOPI_CODING_AGENT_DIR = previousAgentDir;
	if (previousOffline === undefined) delete process.env.NANOPI_OFFLINE;
	else process.env.NANOPI_OFFLINE = previousOffline;
	await new Promise<void>((resolve) => fichServer?.close(() => resolve()) ?? resolve());
	fichServer = undefined;
});

describe("webui /completions", () => {
	it("honors offline mode before contacting the provider", async () => {
		await writeAgentConfig("fim/fim-model");
		await startWebui(true);
		const result = await api("/completions", { prefix: "const sample = ", suffix: "" });
		expect(result.body.error).toMatch(/offline mode/);
		expect(completionRequests).toHaveLength(0);
	});

	it("cancels the provider request when the editor disconnects", async () => {
		await writeAgentConfig("fim/fim-model");
		await startWebui();
		let cancelled = false;
		heldResponseClosed = () => {
			cancelled = true;
		};
		const controller = new AbortController();
		const request = fetch(`${base}/completions`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
			body: JSON.stringify({ prefix: "const sample = ", suffix: "" }),
			signal: controller.signal,
		});
		await vi.waitFor(() => expect(completionRequests).toHaveLength(1));
		controller.abort();
		await expect(request).rejects.toMatchObject({ name: "AbortError" });
		await vi.waitFor(() => expect(cancelled).toBe(true));
	});
	it("answers with the FIM model's text and forwards prefix and suffix", async () => {
		await writeAgentConfig("fim/fim-model");
		await startWebui();

		const result = await api("/completions", {
			prefix: "function add(a, b) {\n  ",
			suffix: "\n}",
			max_tokens: 64,
		});

		expect(result.status).toBe(200);
		expect(result.body.error).toBeUndefined();
		expect(result.body.source).toBe("fim/fim-model");
		expect(result.body.text).toBe("return a + b;");
		expect(completionRequests).toHaveLength(1);
		expect(completionRequests[0]).toMatchObject({
			model: "fim-model",
			prompt: "function add(a, b) {\n  ",
			suffix: "\n}",
			max_tokens: 64,
			stream: true,
		});
	});

	it("reports an unavailable source as an empty suggestion with a reason", async () => {
		await writeAgentConfig("fim/does-not-exist");
		await startWebui();

		const result = await api("/completions", { prefix: "const x = 1;", suffix: "" });

		expect(result.status).toBe(200);
		expect(result.body.text).toBe("");
		expect(result.body.error).toMatch(/not available/);
		expect(completionRequests).toHaveLength(0);
	});

	it("uses only GitHub Copilot when the editor selects it", async () => {
		await writeAgentConfig("fim/fim-model");
		await startWebui();

		const input = { prefix: "const x = ", suffix: ";" };
		await expect(api("/completions/github-copilot", input)).resolves.toEqual({
			status: 200,
			body: { text: "", error: "No GitHub sign-in for GitHub Copilot completions." },
		});
		expect(completionRequests).toHaveLength(0);
		const configured = await api("/completions", input);
		expect(configured.body.source).toBe("fim/fim-model");
		expect(completionRequests).toHaveLength(1);
	});

	it("rejects unsupported editor providers before asking the configured model", async () => {
		await writeAgentConfig("fim/fim-model");
		await startWebui();

		await expect(api("/completions/fim", { prefix: "const x = ", suffix: ";" })).resolves.toEqual({
			status: 200,
			body: { text: "", error: "Unknown inline completion provider." },
		});
		expect(completionRequests).toHaveLength(0);
	});

	it("generates OpenAI inline text with ChatGPT OAuth and ignores non-JSON output", async () => {
		await writeAgentConfig("fim/fim-model", {
			openai: {
				type: "oauth",
				access: "chatgpt-access-token",
				refresh: "test",
				expires: Number.MAX_SAFE_INTEGER,
				modelIds: ["gpt-6-luna"],
			},
		});
		await startWebui();
		let reply = '```json\n{"text":"  return a + b;"}\n```';
		const provider = vi.fn<typeof fetch>(async (input, init) => {
			expect(String(input)).toBe("https://api.openai.com/v1/responses");
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer chatgpt-access-token");
			const body = JSON.parse(String(init?.body)) as { input: Array<{ role: string; content: unknown }> };
			expect(body).toMatchObject({ model: "gpt-6-luna", stream: true, store: false });
			expect(body).not.toHaveProperty("tools");
			expect(body).not.toHaveProperty("max_output_tokens");
			expect(JSON.stringify(body.input.find((message) => message.role === "user")?.content)).toContain("typescript");
			const output = {
				type: "message",
				id: "msg_completion",
				role: "assistant",
				content: [{ type: "output_text", text: reply }],
			};
			return new Response(
				[
					{ type: "response.output_item.done", output_index: 0, item: output },
					{
						type: "response.completed",
						response: { id: "resp_completion", status: "completed", output: [output] },
					},
				]
					.map((event) => `data: ${JSON.stringify(event)}\n\n`)
					.join(""),
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
		vi.stubGlobal("fetch", ((input, init) =>
			String(input).startsWith(`${base}/`)
				? loopbackFetch(input, init)
				: provider(input, init)) satisfies typeof fetch);
		const input = { prefix: "function add(a, b) {\n", suffix: "\n}", language: "typescript" };
		await expect(api("/completions/openai", input)).resolves.toEqual({
			status: 200,
			body: { text: "  return a + b;", source: "openai/gpt-6-luna" },
		});
		reply = "Here is a suggested completion.";
		await expect(api("/completions/openai", input)).resolves.toEqual({
			status: 200,
			body: { text: "", source: "openai/gpt-6-luna" },
		});
		expect(provider).toHaveBeenCalledTimes(2);
	});

	it("generates Devin inline text through Connect and derives the language for Visual Studio", async () => {
		const access = `devin-session-token$header.${Buffer.from('{"sub":"test-account"}').toString("base64url")}.fixture`;
		await writeAgentConfig("devin/swe-1.6", {
			devin: { type: "oauth", access, refresh: "", expires: Number.MAX_SAFE_INTEGER },
		});
		const runtime = await startWebui();
		runtime.registerNativeProvider(devinProvider());
		await runtime.refresh({ allowNetwork: false, providers: ["devin"] });
		const provider = vi.fn<typeof fetch>(async (input, init) => {
			expect(String(input)).toBe("https://server.codeium.com/exa.api_server_pb.ApiServerService/GetChatMessage");
			expect(new Headers(init?.headers).get("authorization")).toBe(`Basic ${access}-${access}`);
			if (!Buffer.isBuffer(init?.body)) throw new Error("Expected a Connect request body");
			const fields = decodeProto(init.body.subarray(5));
			const message = fields.get(3)?.[0];
			if (!Buffer.isBuffer(message)) throw new Error("Expected a Devin user message");
			expect(decodeProto(message).get(3)?.[0]?.toString()).toBe(
				JSON.stringify({ prefix: "int Add(int a, int b) {\n", suffix: "\n}", language: "csharp", maxTokens: 64 }),
			);
			expect(fields.has(10)).toBe(false);
			const payload = Buffer.concat([bytesField(3, '{"text":"    return a + b;"}'), uintField(5, 2)]);
			const header = Buffer.alloc(5);
			header.writeUInt32BE(payload.length, 1);
			const trailer = Buffer.from([2, 0, 0, 0, 2, 123, 125]);
			return new Response(Buffer.concat([header, payload, trailer]), {
				headers: { "content-type": "application/connect+proto" },
			});
		});
		vi.stubGlobal("fetch", ((input, init) =>
			String(input).startsWith(`${base}/`)
				? loopbackFetch(input, init)
				: provider(input, init)) satisfies typeof fetch);
		const input = { prefix: "int Add(int a, int b) {\n", suffix: "\n}", filename: "src/Math.cs", max_tokens: 64 };
		await expect(api("/completions/devin", input)).resolves.toEqual({
			status: 200,
			body: { text: "    return a + b;", source: expect.stringMatching(/^devin\//) },
		});
		await expect(api("/completions", input)).resolves.toEqual({
			status: 200,
			body: { text: "    return a + b;", source: "devin/swe-1.6" },
		});
		expect(provider).toHaveBeenCalledTimes(2);
	});

	it("requires OAuth even when OpenAI has an API key", async () => {
		await writeAgentConfig("openai", { openai: { type: "api_key", key: "sk-test" } });
		await startWebui();
		const provider = vi.fn<typeof fetch>(async () => {
			throw new Error("Unexpected provider request");
		});
		vi.stubGlobal("fetch", ((input, init) =>
			String(input).startsWith(`${base}/`)
				? loopbackFetch(input, init)
				: provider(input, init)) satisfies typeof fetch);
		const result = await api("/completions", { prefix: "const x = ", suffix: ";" });
		expect(result.body).toMatchObject({ text: "", error: expect.stringMatching(/sign in with OAuth/i) });
		expect(provider).not.toHaveBeenCalled();
	});

	// Issue #1105: Kiro's CodeWhisperer route is the one provider-specific
	// adapter the webui route feeds extra context to. The session still runs on
	// the fim model (the CLI needs one to start), while completion picks kiro
	// from the configured catalog and reads the route from the provider id.
	it("sends a Kiro model's completion to the CodeWhisperer route with file context", async () => {
		await mkdir(agentDir, { recursive: true });
		await writeFile(
			join(agentDir, "models.json"),
			`${JSON.stringify(
				{
					providers: {
						fim: {
							api: "openai-completions",
							baseUrl: `${fichUrl}/beta`,
							apiKey: "test",
							models: [{ id: "fim-model", reasoning: false, input: ["text"] }],
						},
						kiro: {
							api: "openai-completions",
							baseUrl: `${fichUrl}/generateAssistantResponse`,
							apiKey: "test",
							models: [{ id: "claude-sonnet-4.5", reasoning: false, input: ["text"] }],
						},
					},
				},
				null,
				"\t",
			)}\n`,
			"utf8",
		);
		await writeFile(
			join(agentDir, "auth.json"),
			JSON.stringify({
				fim: { type: "api_key", key: "test" },
				kiro: { type: "oauth", access: "kiro-access", refresh: "r", expires: Number.MAX_SAFE_INTEGER },
			}),
			"utf8",
		);
		await writeFile(join(agentDir, "settings.json"), JSON.stringify({ completion: { model: "auto" } }), "utf8");
		await startWebui();

		const result = await api("/completions", {
			prefix: "function add(a, b) {\n  ",
			suffix: "\n}",
			filename: "src/add.ts",
			language: "typescript",
		});

		expect(result.status).toBe(200);
		expect(result.body.source).toBe("kiro");
		expect(result.body.text).toBe("return a + b;");
		expect(completionRequests).toHaveLength(1);
		expect(completionRequests[0]).toMatchObject({
			fileContext: {
				leftFileContent: "function add(a, b) {\n  ",
				rightFileContent: "\n}",
				filename: "src/add.ts",
				programmingLanguage: { languageName: "typescript" },
			},
			maxResults: 1,
			predictionTypes: ["COMPLETIONS"],
		});
	});

	it("rejects an unauthorized request like every other API route", async () => {
		await writeAgentConfig("fim/fim-model");
		await startWebui();

		const response = await fetch(`${base}/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ prefix: "x", suffix: "" }),
		});
		expect(response.status).toBe(401);
	});
});
