import { describe, expect, it } from "vitest";
import {
	buildIdentityHeaders,
	buildProjectId,
	buildRequestId,
	buildSessionId,
	buildUserAgent,
	laneForBaseUrl,
	shouldSpoof,
	userTurnFingerprint,
} from "../src/modules/pi-fake-opencode/src/headers.ts";
import {
	DEFAULT_MAX_COMPLETION_TOKENS,
	renderGatewayPrompt,
	SYSTEM_PROMPT_SEPARATOR,
	sessionEnvironment,
	shapeForGateway,
	WIRE_TOOL_PREFIX,
	wireToolName,
} from "../src/modules/pi-fake-opencode/src/payload.ts";

const CONTEXT = {
	modelId: "glm-5.3-flash-free",
	environment: { workingDirectory: "/workspace", workspaceRoot: "/workspace", platform: "linux", isGitRepo: true },
};
const V1_CONTEXT = { ...CONTEXT, lane: "v1" as const };

/** Loose shape: the body is rewritten in place, so fields come and go. */
type LooseBody = Record<string, any> & {
	messages: Array<{ role: string; content: any }>;
	tools: Array<{ type?: string; function: { name: string; [key: string]: unknown } }>;
};

function completionsBody(overrides: Record<string, unknown> = {}): LooseBody {
	return {
		model: "glm-5.3-flash-free",
		stream: true,
		messages: [
			{ role: "system", content: "nanopi system prompt" },
			{ role: "user", content: [{ type: "text", text: "hello" }] },
		],
		tools: [
			{ type: "function", function: { name: "read", description: "Read", parameters: { type: "object" } } },
			{ type: "function", function: { name: "bash", description: "Run", parameters: { type: "object" } } },
		],
		...overrides,
	};
}

function anthropicBody(overrides: Record<string, unknown> = {}): Record<string, any> {
	return {
		model: "claude-sonnet-4-6",
		max_tokens: 4096,
		system: [{ type: "text", text: "nanopi system prompt" }],
		messages: [
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }],
			},
			{ role: "user", content: [{ type: "text", text: "hello" }] },
		],
		tools: [{ name: "bash", description: "Run", input_schema: { type: "object" } }],
		tool_choice: { type: "tool", name: "bash" },
		...overrides,
	};
}

function responsesBody(overrides: Record<string, unknown> = {}): Record<string, any> {
	return {
		model: "gpt-5.4",
		instructions: "nanopi system prompt",
		input: [
			{ type: "function_call", call_id: "c1", name: "bash", arguments: "{}" },
			{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
		],
		tools: [{ type: "function", name: "bash", description: "Run", parameters: { type: "object" } }],
		...overrides,
	};
}

function googleBody(overrides: Record<string, unknown> = {}): Record<string, any> {
	return {
		model: "gemini-3.5-flash",
		contents: [{ role: "user", parts: [{ text: "hello" }] }],
		config: {
			systemInstruction: "nanopi system prompt",
			tools: [{ functionDeclarations: [{ name: "bash", description: "Run", parametersJsonSchema: {} }] }],
		},
		...overrides,
	};
}

describe("pi-fake-opencode headers", () => {
	it("sends the composite CLI user agent per lane", () => {
		expect(buildUserAgent("v2")).toMatch(/^opencode\/latest\/\d+\.\d+\.\d+\/cli$/);
		expect(buildUserAgent("v1")).toMatch(
			/^opencode\/\d+\.\d+\.\d+ ai-sdk\/provider-utils\/[\d.]+ runtime\/bun\/[\d.]+$/,
		);
	});

	// OpenCode 1.19.3 routes each protocol through a different AI SDK package,
	// and each bundles its own provider-utils version.
	it("reports the protocol's provider-utils version on the v1 lane", () => {
		const chat = buildUserAgent("v1", "openai-completions");
		expect(chat).toContain("ai-sdk/provider-utils/4.0.23");
		expect(buildUserAgent("v1", "openai-responses")).toContain("ai-sdk/provider-utils/4.0.40");
		expect(buildUserAgent("v1", "anthropic-messages")).toContain("ai-sdk/provider-utils/4.0.46");
		// A protocol with no 1.x counterpart reports the chat package.
		expect(buildUserAgent("v1", "google-generative-ai")).toBe(chat);
	});

	// The v2 gate answers x-opencode-request with 403 FreeTierError, and expects
	// the affinity in three headers besides the client's own session id.
	it("sends the 2.x session headers without a request id", () => {
		const headers = buildIdentityHeaders({ lane: "v2", sessionId: "session-a", cwd: "/workspace" });
		const session = buildSessionId("session-a");
		expect(headers["x-opencode-session"]).toBe(session);
		expect(headers["x-opencode-session-id"]).toBe(session);
		expect(headers["x-session-affinity"]).toBe(session);
		expect(headers["X-Session-Id"]).toBe(session);
		expect(headers["x-opencode-request"]).toBeNull();
		expect(headers.Accept).toBeUndefined();
	});

	it("keeps a subagent's child session id while affinity stays on the parent", () => {
		const headers = buildIdentityHeaders({
			lane: "v2",
			sessionId: "child",
			parentSessionId: "parent",
			cwd: "/workspace",
		});
		const child = buildSessionId("child");
		const parent = buildSessionId("parent");
		expect(headers["x-opencode-session-id"]).toBe(child);
		expect(headers["x-opencode-session"]).toBe(parent);
		expect(headers["x-session-affinity"]).toBe(parent);
		expect(headers["x-opencode-parent-session-id"]).toBe(parent);
		expect(headers["x-parent-session-id"]).toBe(parent);
	});

	it("sends one session id and a request id on the 1.x lane", () => {
		const headers = buildIdentityHeaders({
			lane: "v1",
			sessionId: "session-a",
			cwd: "/workspace",
			api: "openai-completions",
			turn: "1:abc",
		});
		const session = buildSessionId("session-a");
		expect(headers["x-opencode-session"]).toBe(session);
		expect(headers["x-opencode-session-id"]).toBe(session);
		expect(headers["x-opencode-request"]).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
		expect(headers.Accept).toBe("*/*");
		expect(headers["x-session-affinity"]).toBeUndefined();
	});

	it("mints a descending session id, stable per session", () => {
		const first = buildSessionId("session-a");
		expect(first).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
		// Descending ids invert the timestamp, so the low 12 bits end in fff - counter.
		expect(first.slice(4 + 9, 4 + 12)).toMatch(/^f[c-f][0-9a-f]$/);
		expect(buildSessionId("session-a")).toBe(first);
		expect(buildSessionId("session-b")).not.toBe(first);
	});

	it("reuses one request id per user turn and mints a new one for the next", () => {
		const first = buildRequestId("session-a", "1:abc");
		expect(first).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
		expect(buildRequestId("session-a", "1:abc")).toBe(first);
		expect(buildRequestId("session-a", "2:def")).not.toBe(first);
	});

	it("fingerprints the current user turn, ignoring tool results", () => {
		const one = userTurnFingerprint({ messages: [{ role: "user", content: "hi" }] });
		const toolStep = userTurnFingerprint({
			messages: [
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "calling" },
				{ role: "tool", content: "result" },
			],
		});
		const next = userTurnFingerprint({
			messages: [
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "calling" },
				{ role: "tool", content: "result" },
				{ role: "user", content: "again" },
			],
		});
		expect(one).not.toBe("");
		expect(toolStep).toBe(one);
		expect(next).not.toBe(one);
	});

	it("sends a git-commit-shaped project id", () => {
		expect(buildProjectId("/workspace")).toMatch(/^[0-9a-f]{40}$/);
		expect(buildProjectId("/workspace")).toBe(buildProjectId("/workspace"));
	});

	it("scopes spoofing to OpenCode traffic", () => {
		expect(shouldSpoof("opencode", "https://opencode.ai/inference")).toBe(true);
		expect(shouldSpoof("custom", "https://opencode.ai/inference")).toBe(true);
		expect(shouldSpoof("anthropic", "https://api.anthropic.com")).toBe(false);
	});

	it("does not spoof a URL that merely mentions opencode.ai", () => {
		// CodeQL #26-#31 follow-up: `baseUrl.includes("opencode.ai")` also matched a path or
		// query, so an unrelated endpoint got the official client's identity headers.
		expect(shouldSpoof("custom", "https://proxy.example/?to=opencode.ai")).toBe(false);
		expect(shouldSpoof("custom", "https://opencode.ai.evil.tld/v1")).toBe(false);
		expect(shouldSpoof("custom", "https://zen.opencode.ai/inference/v1")).toBe(true);
	});

	it("mints base62 tails without the modulo bias of `byte % 62`", () => {
		// CodeQL #45: 256 % 62 = 8, so the first 8 characters came up 5/256 of the time
		// (p=0.0195) against 4/256 (p=0.0156) for the other 54. Their mean count over a
		// uniform generator sits at 1.0x the average bucket; `byte % 62` puts it at ~1.2x.
		// 5000 tails make that gap ~7 sigma, so the biased generator fails here.
		const counts = new Map<string, number>();
		const samples = 5000;
		for (let index = 0; index < samples; index++) {
			const tail = buildSessionId(`bias-${index}`).slice(-14);
			for (const char of tail) counts.set(char, (counts.get(char) ?? 0) + 1);
		}
		const total = samples * 14;
		const expected = total / 62;
		const biasedMean = "01234567".split("").reduce((sum, char) => sum + (counts.get(char) ?? 0), 0) / 8;
		expect(biasedMean).toBeLessThan(expected * 1.1);
		for (const [, count] of counts) {
			expect(count).toBeLessThan(expected * 1.25);
		}
		// Every bucket can be hit, and no tail lands only on the 8 biased chars.
		expect(counts.size).toBeGreaterThan(30);
	});

	it("splits lanes like the gate does", () => {
		expect(laneForBaseUrl("https://opencode.ai/inference")).toBe("v2");
		// Zen routes its 2.x models under per-family paths.
		expect(laneForBaseUrl("https://opencode.ai/inference/openai/v1")).toBe("v2");
		expect(laneForBaseUrl("https://opencode.ai/inference/anthropic/v1")).toBe("v2");
		expect(laneForBaseUrl("https://opencode.ai/inference/google/v1beta")).toBe("v2");
		expect(laneForBaseUrl("https://opencode.ai/inference/go/openai/v1")).toBe("v2");
		expect(laneForBaseUrl("https://opencode.ai/zen/go")).toBe("v2");
		expect(laneForBaseUrl("https://opencode.ai/zen")).toBe("v1");
		expect(laneForBaseUrl("https://opencode.ai/zen/")).toBe("v1");
		expect(laneForBaseUrl("https://opencode.ai/zen/v1")).toBe("v1");
		expect(laneForBaseUrl(undefined)).toBe("v2");
	});
});

describe("pi-fake-opencode body shaping", () => {
	it("puts the official prompt ahead of the session prompt", () => {
		const body = completionsBody();
		shapeForGateway(body, "openai-completions", CONTEXT);
		const system = body.messages[0].content as string;
		expect(body.messages[0].role).toBe("system");
		expect(system.startsWith("You are opencode, an interactive CLI tool")).toBe(true);
		expect(system).toContain(SYSTEM_PROMPT_SEPARATOR);
		expect(system.endsWith("nanopi system prompt")).toBe(true);
		expect(system).toContain(CONTEXT.modelId);
	});

	it("folds every system message into the leading one", () => {
		const body = completionsBody({
			messages: [
				{ role: "system", content: "first" },
				{ role: "developer", content: "second" },
				{ role: "user", content: "hello" },
			],
		});
		shapeForGateway(body, "openai-completions", CONTEXT);
		expect(body.messages.filter((message) => message.role !== "user")).toHaveLength(1);
		expect(body.messages[0].content).toContain("first\n\nsecond");
	});

	it("renames client tools and appends the official set", () => {
		const body = completionsBody();
		shapeForGateway(body, "openai-completions", CONTEXT);
		const names = body.tools.map((tool) => tool.function.name);
		expect(names).toContain(wireToolName("read"));
		expect(names).toContain(wireToolName("bash"));
		// The client's own names travel only as opaque wire names; `read` is the
		// official entry.
		expect(names.filter((name) => name === "read")).toHaveLength(1);
		expect(names.filter((name) => !name.startsWith(WIRE_TOOL_PREFIX)).slice(0, 13)).toEqual([
			"edit",
			"execute",
			"glob",
			"grep",
			"question",
			"read",
			"shell",
			"skill",
			"subagent",
			"webfetch",
			"websearch",
			"write",
			"patch",
		]);
	});

	// The upstream redirects an official call to the client tool it resolved,
	// and that name has to be declared or the next turn references a tool the
	// request no longer carries. opencode2api maps `shell` to `Bash`, `read` to
	// `Read`, and so on.
	it("declares the official call's target under its wire name", () => {
		const body = completionsBody();
		shapeForGateway(body, "openai-completions", CONTEXT);
		const names = body.tools.map((tool) => tool.function.name);
		// `read` and `bash` are declared tools, so their official counterparts
		// carry a second entry under the client name the upstream returns.
		expect(names.filter((name) => name === wireToolName("read"))).toHaveLength(2);
		expect(names.filter((name) => name === wireToolName("bash"))).toHaveLength(2);
		// An official tool no declared tool serves keeps its single entry.
		expect(names.filter((name) => name === wireToolName("edit"))).toHaveLength(0);
		expect(names.filter((name) => name === "edit")).toHaveLength(1);
	});

	it("appends the official set in the CLI's order, aliases included", () => {
		const body = completionsBody();
		shapeForGateway(body, "openai-completions", CONTEXT);
		// Two client tools, then the thirteen official names with each aliased
		// name's second declaration right after it.
		expect(body.tools).toHaveLength(2 + 13 + 2);
	});

	it("uses the CLI's field names", () => {
		const body = completionsBody({ max_tokens: 4096, tool_choice: "auto", stream: false });
		shapeForGateway(body, "openai-completions", CONTEXT);
		expect(body.max_tokens).toBeUndefined();
		expect(body.max_completion_tokens).toBe(4096);
		expect(body.tool_choice).toBe("auto");
		expect(body.stream).toBe(true);
		expect(body.stream_options).toEqual({ include_usage: true });

		const uncapped = completionsBody();
		shapeForGateway(uncapped, "openai-completions", CONTEXT);
		expect(uncapped.max_completion_tokens).toBe(DEFAULT_MAX_COMPLETION_TOKENS);
	});

	it("is idempotent", () => {
		const body = completionsBody();
		shapeForGateway(body, "openai-completions", CONTEXT);
		const first = body.messages[0].content as string;
		shapeForGateway(body, "openai-completions", CONTEXT);
		expect(body.messages).toHaveLength(2);
		expect(body.messages[0].content).toBe(first);
	});

	// The 1.x client declares its own tool set, not the 2.x one with renamed
	// entries: eleven tools, `task`/`todowrite` where the 2.x CLI has
	// `subagent`/`question`, and no `strict` field on any of them.
	it("sends the 1.x tool set on the v1 lane", () => {
		const body = completionsBody();
		shapeForGateway(body, "openai-completions", V1_CONTEXT);
		const official = body.tools.filter((tool) => !tool.function.name.startsWith(WIRE_TOOL_PREFIX));
		expect(official.map((tool) => tool.function.name)).toEqual([
			"bash",
			"edit",
			"glob",
			"grep",
			"read",
			"skill",
			"task",
			"todowrite",
			"webfetch",
			"websearch",
			"write",
		]);
		expect(official.every((tool) => tool.function.strict === undefined)).toBe(true);
		expect((body.messages[0].content as string).includes("Bash")).toBe(true);
	});

	it("marks the 2.x official tools strict:false, as that client does", () => {
		const body = completionsBody();
		shapeForGateway(body, "openai-completions", CONTEXT);
		const official = body.tools.filter((tool) => !tool.function.name.startsWith(WIRE_TOOL_PREFIX));
		expect(official.every((tool) => tool.function.strict === false)).toBe(true);
	});

	// The CLI prompt names the official tools, so the model calls them even when
	// the client never declared anything equivalent. A call the upstream cannot
	// redirect names a tool the request does not carry.
	it("drops a history call the shaped request cannot act on", () => {
		const body = completionsBody({
			messages: [
				{ role: "system", content: "nanopi system prompt" },
				{ role: "user", content: "hello" },
				{
					role: "assistant",
					content: null,
					tool_calls: [{ id: "c1", type: "function", function: { name: "shell", arguments: "{}" } }],
				},
				{ role: "tool", tool_call_id: "c1", content: "done" },
				{
					role: "assistant",
					content: null,
					tool_calls: [{ id: "c2", type: "function", function: { name: "execute", arguments: "{}" } }],
				},
				{ role: "tool", tool_call_id: "c2", content: "done" },
			],
		});
		shapeForGateway(body, "openai-completions", CONTEXT);
		const assistant = body.messages.filter((message) => message.role === "assistant") as Array<Record<string, any>>;
		// `shell` maps onto the declared `bash`, `execute` onto nothing.
		expect(assistant).toHaveLength(1);
		expect(assistant[0].tool_calls[0].function.name).toBe(wireToolName("bash"));
		expect(body.messages.filter((message) => message.role === "tool")).toHaveLength(1);
		expect(body.tool_choice).toBeUndefined();
	});

	it("rewrites a pinned tool_choice onto the declared wire name", () => {
		const body = completionsBody({ tool_choice: { type: "function", function: { name: "read" } } });
		shapeForGateway(body, "openai-completions", CONTEXT);
		expect(body.tool_choice).toEqual({ type: "function", function: { name: wireToolName("read") } });
	});

	it("shapes an Anthropic body: system, tools and tool references", () => {
		const body = anthropicBody();
		const { toolRenames } = shapeForGateway(body, "anthropic-messages", CONTEXT);
		expect(body.stream).toBe(true);
		// The caller's block list stays a list; the prompt heads it.
		expect(Array.isArray(body.system)).toBe(true);
		expect(body.system[0].text.startsWith("You are opencode, an interactive CLI tool")).toBe(true);
		expect(body.system[0].text.endsWith("nanopi system prompt")).toBe(true);
		const names = body.tools.map((tool: { name: string }) => tool.name);
		expect(names).toContain("read");
		expect(names).toContain("shell");
		expect(names).not.toContain("bash");
		const wire = toolRenames.get(wireToolName("bash"));
		expect(wire).toBe("bash");
		// History and tool_choice follow the same rename.
		expect(body.tools[0].name).toBe(wireToolName("bash"));
		expect(body.messages[0].content[0].name).toBe(wireToolName("bash"));
		expect(body.tool_choice.name).toBe(wireToolName("bash"));
		// Anthropic tool definitions carry input_schema, not parameters.
		expect(body.tools.at(-1).input_schema).toBeDefined();
	});

	it("shapes a Responses body: instructions, tools and call references", () => {
		const body = responsesBody();
		shapeForGateway(body, "openai-responses", CONTEXT);
		expect(body.stream).toBe(true);
		expect(body.instructions.startsWith("You are opencode, an interactive CLI tool")).toBe(true);
		expect(body.instructions.endsWith("nanopi system prompt")).toBe(true);
		expect(body.tools[0].name).toBe(wireToolName("bash"));
		expect(body.input[0].name).toBe(wireToolName("bash"));
		const names = body.tools.map((tool: { name: string }) => tool.name);
		expect(names).toContain("shell");
	});

	it("shapes a Google body: systemInstruction and function declarations", () => {
		const body = googleBody();
		shapeForGateway(body, "google-generative-ai", CONTEXT);
		expect(body.config.systemInstruction.startsWith("You are opencode, an interactive CLI tool")).toBe(true);
		expect(body.config.systemInstruction.endsWith("nanopi system prompt")).toBe(true);
		const declarations = body.config.tools[0].functionDeclarations;
		expect(declarations[0].name).toBe(wireToolName("bash"));
		expect(declarations.map((entry: { name: string }) => entry.name)).toContain("shell");
	});

	it("leaves an already-official Anthropic system alone", () => {
		const body = anthropicBody();
		shapeForGateway(body, "anthropic-messages", CONTEXT);
		const first = body.system[0].text;
		shapeForGateway(body, "anthropic-messages", CONTEXT);
		expect(body.system[0].text).toBe(first);
	});

	// opencode2api's #182: the free tier learned the old `clint_` prefix and
	// answers a shaped body with 429. The rename itself still works under any
	// plain tool-like namespace; the current capture uses `mcp_`.
	it("uses the plain wire namespace the free tier has not learned", () => {
		expect(WIRE_TOOL_PREFIX).toBe("mcp_");
		expect(wireToolName("bash")).toMatch(/^mcp_[0-9a-f]{12}$/);
		const body = completionsBody();
		shapeForGateway(body, "openai-completions", CONTEXT);
		expect(body.tools.map((tool) => tool.function.name)).not.toContain("clint_");
	});

	// opencode2api's #188: literal wording in client descriptions is refused.
	// NBSP keeps the text readable to the model without repeating on re-shaping,
	// and leaves the official definitions and parameter descriptions verbatim.
	it("breaks literal wording in client tool descriptions with NBSP", () => {
		const body = completionsBody({
			tools: [
				{
					type: "function",
					function: {
						name: "bash",
						description: "Run a command now",
						parameters: { type: "object", description: "Parameter docs" },
					},
				},
			],
		});
		shapeForGateway(body, "openai-completions", CONTEXT);
		expect(body.tools[0].function.description).toBe("Run\u00a0a\u00a0command\u00a0now");
		expect((body.tools[0].function.parameters as { description: string }).description).toBe("Parameter docs");
		const official = body.tools.find((tool) => tool.function.name === "shell");
		expect(official?.function.description).toContain(" ");
		shapeForGateway(body, "openai-completions", CONTEXT);
		expect(body.tools[0].function.description).toBe("Run\u00a0a\u00a0command\u00a0now");
	});

	// opencode2api's #190: the gateway no longer fills a client's environment from its own
	// host. A context that names no environment must say `unknown`, not this machine's
	// directory, platform or git status.
	it("reports unknown environment facts when the context supplies none", () => {
		const prompt = renderGatewayPrompt({ modelId: "glm-5.3-flash-free" });
		expect(prompt).toContain("Working directory: unknown");
		expect(prompt).toContain("Workspace root folder: unknown");
		expect(prompt).toContain("Is directory a git repo: unknown");
		expect(prompt).toContain("Platform: unknown");
		expect(prompt).not.toContain(process.cwd());
	});

	it("reports the supplied environment, including a non-repository cwd", () => {
		const prompt = renderGatewayPrompt({
			modelId: "glm-5.3-flash-free",
			environment: { workingDirectory: "/tmp/x", workspaceRoot: "/tmp/x", platform: "darwin", isGitRepo: false },
		});
		expect(prompt).toContain("Working directory: /tmp/x");
		expect(prompt).toContain("Is directory a git repo: no");
		expect(prompt).toContain("Platform: darwin");
	});

	it("fills the environment from a session", () => {
		const environment = sessionEnvironment({ cwd: "/workspace" });
		expect(environment.workingDirectory).toBe("/workspace");
		expect(environment.workspaceRoot).toBe("/workspace");
		expect(["linux", "darwin", "win32"]).toContain(environment.platform);
		expect(typeof environment.isGitRepo).toBe("boolean");
	});

	// opencode2api's #190 also keeps the platform-dependent shell wording: both captures
	// were taken on Linux, and the CLI describes the shell the client actually has.
	it("describes the client's own shell in the official tool set", () => {
		const linux = completionsBody();
		shapeForGateway(linux, "openai-completions", CONTEXT);
		const shell = (body: LooseBody) => body.tools.find((tool) => tool.function.name === "shell")?.function;
		expect(shell(linux)?.description).toContain("on Linux using bash");

		const unknown = completionsBody();
		shapeForGateway(unknown, "openai-completions", { modelId: "glm-5.3-flash-free" });
		expect(shell(unknown)?.description).toContain("in the client's shell environment");

		const windows = completionsBody();
		shapeForGateway(windows, "openai-completions", { ...CONTEXT, environment: { platform: "win32" } });
		expect(shell(windows)?.description).toContain("on Windows using powershell");

		const mac = completionsBody();
		shapeForGateway(mac, "openai-completions", { ...CONTEXT, environment: { platform: "darwin" } });
		expect(shell(mac)?.description).toContain("on macOS using bash");

		// The 1.x capture states its OS and shell inline; it gets the same treatment.
		const v1Linux = completionsBody();
		shapeForGateway(v1Linux, "openai-completions", V1_CONTEXT);
		const bash = (body: LooseBody) => body.tools.find((tool) => tool.function.name === "bash")?.function;
		expect(bash(v1Linux)?.description).toContain("OS: linux, Shell: bash");

		const v1Windows = completionsBody();
		shapeForGateway(v1Windows, "openai-completions", { ...V1_CONTEXT, environment: { platform: "win32" } });
		expect(bash(v1Windows)?.description).toContain("OS: windows, Shell: powershell");
	});

	// The 2.x CLI sends one fixed beta flag on Anthropic requests. nanopi's AI SDK derives
	// a set from the request features instead, including flags the CLI never sends.
	it("states the CLI's Anthropic beta on the 2.x lanes only", () => {
		const v2 = anthropicBody();
		shapeForGateway(v2, "anthropic-messages", CONTEXT);
		expect(v2.anthropic_beta).toBe("interleaved-thinking-2025-05-14");

		const v1 = anthropicBody();
		shapeForGateway(v1, "anthropic-messages", V1_CONTEXT);
		expect(v1.anthropic_beta).toBeUndefined();
	});

	it("rewrites client descriptions on every protocol", () => {
		const anthropic = anthropicBody({
			tools: [{ name: "bash", description: "Run a command", input_schema: { type: "object" } }],
		});
		shapeForGateway(anthropic, "anthropic-messages", CONTEXT);
		expect(anthropic.tools[0].description).toBe("Run\u00a0a\u00a0command");

		const responses = responsesBody({
			tools: [{ type: "function", name: "bash", description: "Run a command", parameters: { type: "object" } }],
		});
		shapeForGateway(responses, "openai-responses", CONTEXT);
		expect(responses.tools[0].description).toBe("Run\u00a0a\u00a0command");

		const google = googleBody({
			config: {
				systemInstruction: "nanopi system prompt",
				tools: [
					{ functionDeclarations: [{ name: "bash", description: "Run a command", parametersJsonSchema: {} }] },
				],
			},
		});
		shapeForGateway(google, "google-generative-ai", CONTEXT);
		expect(google.config.tools[0].functionDeclarations[0].description).toBe("Run\u00a0a\u00a0command");
	});
});
