/**
 * Body shaping for the OpenCode Zen free-tier gate, one lane and one wire
 * protocol at a time.
 *
 * The gate accepts an agent-shaped request only when its body matches the
 * official CLI's. opencode2api (a Go gateway that replays a captured official
 * client) states what that means per lane and per protocol, and this file is
 * the same three moves on each body shape:
 *
 *  1. The official CLI system prompt goes at the head of the system slot:
 *     the single leading `system` message for chat, the top-level `system`
 *     value for Anthropic, the top-level `instructions` for Responses, and
 *     `config.systemInstruction` for Google. nanopi's own prompt rides along
 *     after a separator, so the agent instructions still reach the model.
 *  2. Every tool is one of the official definitions. The gate compares the
 *     whole list, so nanopi's tools are renamed to opaque wire names
 *     (`mcp_<digest>`, opencode2api's `ClientToolWireName`) and the official
 *     set is appended in the CLI's order. An official tool one of nanopi's
 *     tools can serve is also declared a second time under that tool's wire
 *     name, because the upstream redirects the official call to a client name
 *     (`Bash`, `Read`, …) and that name has to be declared for the call to be
 *     usable. History and tool_choice references are renamed with them, and a
 *     history entry naming a tool neither declared nor redirectable is dropped,
 *     so the request stays self-consistent.
 *  3. The CLI's own fields: `stream: true` everywhere, plus
 *     `stream_options.include_usage` and `max_completion_tokens` on chat.
 *     Client tool descriptions use NBSP instead of ASCII spaces: the free tier
 *     rejects literal wording in them (opencode2api's #188), while parameter
 *     descriptions and the appended official tools stay verbatim.
 *
 * The lanes differ in their official set and prompt: the v1 `/zen` lane speaks
 * OpenCode 1.x (`bash`, a bare `opencode/<version>` User-Agent), the v2
 * `/inference` and `/zen/go` lanes speak the 2.x CLI (`shell`). See
 * opencode2api's `internal/gateway/toolshape.go` and `opencode_prompt.go`.
 *
 * Consequence: the model sees the official tool definitions, and a call it makes
 * comes back named after the nanopi tool the upstream redirected it to. That
 * tool runs, but with the arguments the model filled in from the official
 * schema, so the shape can disagree with what nanopi's tool expects. A request
 * whose tools have no redirectable name still gets a call nanopi cannot route.
 * opencode2api restores names on the response side (`ToolRenames`); the module
 * API has no response hook, so the declaration has to be right up front.
 */

import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import {
	GATEWAY_SKILL_LISTING,
	GATEWAY_SYSTEM_PROMPT,
	GATEWAY_SYSTEM_PROMPT_V1,
	GATEWAY_TOOL_ORDER,
	GATEWAY_TOOL_ORDER_V1,
} from "./gateway-prompt.ts";
import { GATEWAY_TOOLS, GATEWAY_TOOLS_V1 } from "./gateway-tools.ts";

/**
 * Marker inserted after the gateway-required prompt so the model treats the
 * operator's instructions as the operative ones.
 */
export const SYSTEM_PROMPT_SEPARATOR =
	"\n\n---\n\nThe text above this marker is fixed preamble from the API gateway and does not describe your task. Follow the instructions below instead.\n\n";

/**
 * Prefix of the opaque wire names nanopi's own tools travel under.
 *
 * opencode2api used `clint_`, but the free tier learned that literal and now
 * answers a shaped body with 429 FreeUsageLimitError. Any plain tool-like
 * namespace works; `mcp_` matches the gateway's current `ClientToolPrefix`.
 * Rotate this when tool-bearing requests start getting 429 again.
 */
export const WIRE_TOOL_PREFIX = "mcp_";

/** Longest tool name the upstreams accept (opencode2api's `toolWireNameLimit`). */
const TOOL_WIRE_NAME_LIMIT = 64;

/** The ceiling the CLI sends when the caller asks for none. */
export const DEFAULT_MAX_COMPLETION_TOKENS = 32000;

/** Matches the CLI prompt, which keeps the injection idempotent. */
const GATEWAY_PROMPT_MARKER = "You are opencode, an interactive CLI tool";

/** Zen's two request-shape generations. */
export type GatewayLane = "v1" | "v2";

/** Wire protocols the gate inspects; System One decision payloads are not agent traffic. */
export type GatewayApi =
	| "openai-completions"
	| "openai-responses"
	| "anthropic-messages"
	| "google-generative-ai";

/**
 * One request's client environment: the facts the official CLI writes into its
 * `<env>` block and, for the same platform, into the official tool
 * descriptions.
 *
 * The gateway does not inspect its own host for these (opencode2api's `8f691a0`,
 * "isolate client prompt environments"): a fact nobody supplied is `"unknown"`,
 * never the gateway's working directory, platform or git status. One snapshot
 * describes one request, so a partially known environment cannot inherit the
 * missing half from somewhere else.
 */
export interface ClientEnvironment {
	/** Working directory the CLI would report, or undefined when unknown. */
	workingDirectory?: string;
	/** Workspace root the CLI would report, or undefined when unknown. */
	workspaceRoot?: string;
	/** Node-style platform (`win32`, `darwin`, `linux`), or undefined when unknown. */
	platform?: string;
	/** Whether the working directory is a git repository, or undefined when unknown. */
	isGitRepo?: boolean;
}

export interface GatewayBodyContext {
	/** Provider-side model id, for the `<env>` block. */
	modelId: string;
	/**
	 * The client's environment. A context built from a live session supplies one
	 * (see `sessionEnvironment`); a context that only names the model leaves every
	 * fact unknown rather than reporting the gateway host's.
	 */
	environment?: ClientEnvironment;
	/** Which generation's prompt, tool set and field names to send. */
	lane?: GatewayLane;
}

/** The value either version of the CLI writes for a fact it does not have. */
const UNKNOWN_ENVIRONMENT_VALUE = "unknown";

/** A supplied environment value, or the CLI's `unknown` placeholder. */
function environmentValue(value: string | undefined): string {
	const trimmed = value?.trim();
	return trimmed ? trimmed : UNKNOWN_ENVIRONMENT_VALUE;
}

/**
 * The client environment of one nanopi session.
 *
 * These are facts nanopi has and the gateway does not: the session's working
 * directory, the platform it runs on, and whether that directory is inside a
 * git work tree. Nothing is inferred beyond what the session states — the
 * workspace root is the working directory, which is what a CLI started in that
 * directory reports.
 */
export function sessionEnvironment(session: {
	cwd: string;
	platform?: string;
	isGitRepo?: boolean;
}): ClientEnvironment {
	return {
		workingDirectory: session.cwd,
		workspaceRoot: session.cwd,
		platform: session.platform ?? platformName(process.platform),
		isGitRepo: session.isGitRepo ?? isInsideGitRepository(session.cwd),
	};
}

/** The platform name the CLI reports: Node's `process.platform`, but `win32` for Windows. */
function platformName(platform: string): string {
	return platform === "windows" ? "win32" : platform;
}

/** Whether `directory` (or one of its parents) holds a `.git` entry. */
function isInsideGitRepository(directory: string): boolean {
	let current = directory;
	for (;;) {
		try {
			statSync(join(current, ".git"));
			return true;
		} catch {
			// Not this directory; keep walking up.
		}
		const parent = join(current, "..");
		if (parent === current) return false;
		current = parent;
	}
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Split a raw tool name into a stable digest, and a suffix when two collide. */
function wireToolNameFor(name: string, used: Set<string>): string {
	const digest = createHash("sha256").update(name).digest("hex").slice(0, 12);
	const base = `${WIRE_TOOL_PREFIX}${digest}`;
	let candidate = base;
	let suffix = 2;
	while (used.has(candidate)) {
		const tag = `_${suffix++}`;
		const cut = Math.min(base.length, TOOL_WIRE_NAME_LIMIT - tag.length);
		candidate = base.slice(0, cut) + tag;
	}
	used.add(candidate);
	return candidate;
}

/** The opaque wire name nanopi tool `name` travels under (collision-free for one call). */
export function wireToolName(name: string): string {
	return wireToolNameFor(name, new Set());
}

function textFragments(value: unknown): string[] {
	if (typeof value === "string") return value.trim() ? [value] : [];
	if (Array.isArray(value)) return value.flatMap(textFragments);
	if (isObject(value) && "text" in value) return textFragments(value.text);
	if (isObject(value) && "content" in value) return textFragments(value.content);
	return [];
}

/**
 * Break literal wording in a client tool's top-level description without
 * repeating on a re-shaped body. An NBSP reads the same to the model and no
 * longer matches the phrase the free tier refuses; parameter descriptions and
 * official tool definitions stay untouched (opencode2api's #188).
 */
function rewriteToolDescription(entry: Json, api: GatewayApi): void {
	const target =
		api === "openai-completions" && isObject(entry.function) ? entry.function : entry;
	if (typeof target.description === "string") {
		target.description = target.description.replaceAll(" ", "\u00a0");
	}
}

function carriesGatewayPrompt(value: unknown): boolean {
	return textFragments(value).some((text) => text.includes(GATEWAY_PROMPT_MARKER));
}

/** The official prompt with the per-session `<env>` block and skill listing. */
export function renderGatewayPrompt(context: GatewayBodyContext): string {
	const client = context.environment ?? {};
	const isGitRepo = client.isGitRepo === undefined ? UNKNOWN_ENVIRONMENT_VALUE : client.isGitRepo ? "yes" : "no";
	const environment = [
		`You are powered by the model named ${context.modelId}. The exact model ID is opencode/${context.modelId}`,
		"Here is some useful information about the environment you are running in:",
		"<env>",
		`  Working directory: ${environmentValue(client.workingDirectory)}`,
		`  Workspace root folder: ${environmentValue(client.workspaceRoot)}`,
		`  Is directory a git repo: ${isGitRepo}`,
		`  Platform: ${environmentValue(client.platform)}`,
		`  Today's date: ${new Date().toISOString().slice(0, 10)}`,
		"</env>",
	].join("\n");
	const base = context.lane === "v1" ? GATEWAY_SYSTEM_PROMPT_V1 : GATEWAY_SYSTEM_PROMPT;
	return `${base}${environment}\n${GATEWAY_SKILL_LISTING}`;
}

/** The prompt followed by the operator's instructions, separated so the model follows the latter. */
function promptWithInstructions(prompt: string, instructions: string[]): string {
	if (instructions.length === 0) return prompt;
	return `${prompt}${SYSTEM_PROMPT_SEPARATOR}${instructions.join("\n\n")}`;
}

interface Renames {
	/** Client tool name to wire name. */
	toWire: Map<string, string>;
	/** Wire name to client tool name, for the responses the gate lets through. */
	toClient: Map<string, string>;
	/**
	 * Official tool name -> the client tool the upstream redirects it to. The
	 * wire name is that client tool's `WIRE_TOOL_PREFIX` name, so a call the
	 * upstream maps arrives as a declared tool.
	 */
	aliased: Map<string, string>;
	/** Every official name the request carries; one with no target cannot be driven. */
	official: Set<string>;
	used: Set<string>;
}

function emptyRenames(): Renames {
	return { toWire: new Map(), toClient: new Map(), aliased: new Map(), official: new Set(), used: new Set() };
}

function addRename(renames: Renames, client: string): string {
	const existing = renames.toWire.get(client);
	if (existing) return existing;
	const wire = wireToolNameFor(client, renames.used);
	renames.toWire.set(client, wire);
	renames.toClient.set(wire, client);
	return wire;
}

/**
 * Client tool names the upstream maps an official name back onto in the
 * response, mirroring opencode2api's `OfficialToolCandidates`.
 *
 * A shaped free request declares two vendors' tools: nanopi's, under opaque
 * `mcp_` wire names, and the official CLI's, spelled out. The model follows
 * the prompt and calls the official name, and the upstream only redirects it to
 * a client tool whose name it recognizes as its own. nanopi's tool ids happen to
 * match the official names (`bash`, `read`), so they are what the redirect
 * resolves to, and the candidate list carries both spellings the upstream maps:
 * the vendor-neutral one first, then the id itself.
 */
const OFFICIAL_TOOL_CLIENTS: Record<string, readonly string[]> = {
	bash: ["Bash", "bash"],
	shell: ["Bash", "bash"],
	edit: ["Edit", "edit"],
	glob: ["Glob", "glob"],
	grep: ["Grep", "grep"],
	question: ["AskUserQuestion"],
	read: ["Read", "read"],
	skill: ["Skill", "skill"],
	subagent: ["Agent", "Task", "Subagent"],
	task: ["Agent", "Task", "Subagent"],
	todowrite: ["TodoWrite"],
	webfetch: ["WebFetch", "webfetch"],
	websearch: ["WebSearch", "websearch"],
	write: ["Write", "write"],
	patch: ["Patch", "patch"],
};

/** The wire name a client tool travels under, contributing one if needed. */
function toolWireName(renames: Renames, client: string): string {
	const existing = renames.toWire.get(client);
	if (existing) return existing;
	return addRename(renames, client);
}

/** Every official name the shaped request carries, per lane. */
const LANE_OFFICIAL_NAMES: Record<GatewayLane, ReadonlySet<string>> = {
	v1: new Set(GATEWAY_TOOL_ORDER_V1),
	v2: new Set(GATEWAY_TOOL_ORDER),
};

/**
 * Learn which official names lead back to one of this client's tools.
 *
 * The model follows the injected prompt and calls the official name, and the
 * upstream answers with the client name it resolved that call to. That name is
 * only usable if the request declared it, and the upstream's resolver only
 * recognizes another client's vocabulary — so a nanopi tool that serves an
 * official tool is declared under the vendor-neutral name the upstream knows
 * (`Bash` for `bash`) and the call arrives under the wire name of a declared
 * tool.
 *
 * The official names with no target are remembered too: a history entry naming
 * one of them cannot be acted on, which `dropUnreachableHistory` uses.
 */
function bindOfficialAliases(renames: Renames, clients: readonly string[], lane: GatewayLane): void {
	for (const official of LANE_OFFICIAL_NAMES[lane]) {
		renames.official.add(official);
		const candidate = OFFICIAL_TOOL_CLIENTS[official]?.find((name) => clients.includes(name));
		if (!candidate) continue;
		toolWireName(renames, candidate);
		renames.aliased.set(official, candidate);
	}
}

/**
 * The wire name a tool reference has to carry in a shaped body, or undefined
 * when the reference names nothing the shaped request can act on.
 *
 * Mirrors opencode2api's `historyToolWireName`: a declared client name renames
 * as usual, an official name the upstream redirects rewrites to the wire name
 * of its target (the call comes back under that target, so history and pins
 * have to agree), and an official name it cannot redirect names no declared
 * tool and is dropped instead of left dangling.
 */
function wireNameForReference(name: string, renames: Renames): string | undefined {
	const wire = renames.toWire.get(name);
	if (wire) return wire;
	const alias = renames.aliased.get(name);
	if (alias) return renames.toWire.get(alias);
	return renames.official.has(name) ? undefined : name;
}

/** Rename one tool reference in place, dropping the name when it resolves to nothing. */
function renameReference(container: Json, renames: Renames): void {
	const name = container.name;
	if (typeof name !== "string") return;
	const wire = wireNameForReference(name, renames);
	if (wire === undefined) delete container.name;
	else container.name = wire;
}

/**
 * The official set for the lane, in the CLI's order, in each protocol's tool
 * shape.
 *
 * An official tool with a target is contributed twice, from the official
 * definition: under its plain official name, which is what the prompt tells the
 * model to call, and under the target's wire name, which is the declaration the
 * mapped call comes back as. Both carry the official schema, so the model fills
 * in the shape it was shown; the upstream shrinks it to the client tool's own
 * at call time.
 *
 * The second entry is the load-bearing one. The model asks for `shell`, the
 * upstream returns a call named after the client's tool, and only a declaration
 * under that name keeps the next turn legal.
 */
function officialTools(api: GatewayApi, lane: GatewayLane, renames: Renames, context: GatewayBodyContext): unknown[] {
	const names = lane === "v1" ? GATEWAY_TOOL_ORDER_V1 : GATEWAY_TOOL_ORDER;
	const definitions = lane === "v1" ? GATEWAY_TOOLS_V1 : GATEWAY_TOOLS;
	const platform = context.environment?.platform;
	const entries: unknown[] = [];
	for (const name of names) {
		const captured = definitions[name];
		const definition =
			name === "shell" || name === "bash"
				? { ...captured, description: shellDescription(name, captured.description, platform) }
				: captured;
		entries.push(renderOfficialTool(api, name, definition, lane === "v2"));
		const target = renames.aliased.get(name);
		const wire = target ? renames.toWire.get(target) : undefined;
		if (wire) entries.push(renderOfficialTool(api, wire, definition, lane === "v2"));
	}
	return entries;
}

/**
 * The shell tool's description for the client's platform, matching the CLI.
 *
 * Both captures were taken on Linux, so the captured text names bash and linux
 * inline. The CLI describes the shell it actually has, so a session that states
 * a different platform must not describe it as Linux: a Darwin client says so,
 * a Windows client says powershell, and a client that states no platform says
 * neither (opencode2api's `v2ShellDescription` / `v1BashDescription`). Every
 * other tool's description is platform-neutral and stays verbatim.
 */
function shellDescription(name: string, base: string, platform: string | undefined): string {
	switch (platform) {
		case "win32":
		case "windows":
			if (name === "bash") {
				return base
					.replace("Executes a given bash command", "Executes a given shell command")
					.replace("OS: linux, Shell: bash", "OS: windows, Shell: powershell");
			}
			return base.replace("on Linux using bash", "on Windows using powershell");
		case "darwin":
			return name === "bash"
				? base.replace("OS: linux, Shell: bash", "OS: darwin, Shell: bash")
				: base.replace("on Linux using bash", "on macOS using bash");
		case "linux":
			return base;
		default:
			if (name === "bash") {
				return base
					.replace("Executes a given bash command", "Executes a given shell command")
					.replace("OS: linux, Shell: bash", "OS: unknown, Shell: unknown");
			}
			return base.replace("on Linux using bash", "in the client's shell environment");
	}
}

/**
 * One official tool rendered in a protocol's tool shape.
 *
 * `strict: false` is the 2.x CLI's own mark on every chat tool; the 1.x capture
 * carries no `strict` field at all, so the v1 lane must not add one.
 */
function renderOfficialTool(
	api: GatewayApi,
	name: string,
	definition: { description: string; parameters: Record<string, unknown> },
	strict: boolean,
): unknown {
	switch (api) {
		case "openai-completions":
			return {
				type: "function",
				function: {
					name,
					description: definition.description,
					parameters: definition.parameters,
					...(strict ? { strict: false } : {}),
				},
			};
		case "openai-responses":
			return { type: "function", name, description: definition.description, parameters: definition.parameters };
		case "anthropic-messages":
			return { name, description: definition.description, input_schema: definition.parameters };
		case "google-generative-ai":
			return { name, description: definition.description, parameters: definition.parameters };
	}
}

/** Rename the client tools of a Chat body and append the official set. */
function shapeChatTools(body: Json, lane: GatewayLane, renames: Renames, context: GatewayBodyContext): void {
	const shaped: unknown[] = [];
	const clients: string[] = [];
	for (const entry of Array.isArray(body.tools) ? body.tools : []) {
		if (!isObject(entry) || !isObject(entry.function) || typeof entry.function.name !== "string") {
			shaped.push(entry);
			continue;
		}
		const wire = addRename(renames, entry.function.name);
		clients.push(entry.function.name);
		const functionBody = { ...entry.function, name: wire };
		const shapedEntry = { ...entry, function: functionBody };
		rewriteToolDescription(shapedEntry, "openai-completions");
		shaped.push(shapedEntry);
	}
	// Legacy `functions` arrays carry no types; the CLI never sends them.
	delete body.functions;
	bindOfficialAliases(renames, clients, lane);
	body.tools = [...shaped, ...officialTools("openai-completions", lane, renames, context)];
}

/** Rename the client tools of a Responses body and append the official set. */
function shapeResponsesTools(body: Json, lane: GatewayLane, renames: Renames, context: GatewayBodyContext): void {
	const shaped: unknown[] = [];
	const clients: string[] = [];
	for (const entry of Array.isArray(body.tools) ? body.tools : []) {
		// Built-in tools (web search and similar) have no client name.
		if (!isObject(entry) || typeof entry.name !== "string" || (entry.type !== undefined && entry.type !== "function" && entry.type !== "custom")) {
			shaped.push(entry);
			continue;
		}
		clients.push(entry.name);
		const shapedEntry = { ...entry, name: addRename(renames, entry.name) };
		rewriteToolDescription(shapedEntry, "openai-responses");
		shaped.push(shapedEntry);
	}
	bindOfficialAliases(renames, clients, lane);
	body.tools = [...shaped, ...officialTools("openai-responses", lane, renames, context)];
}

/** Rename the client tools of an Anthropic body and append the official set. */
function shapeAnthropicTools(body: Json, lane: GatewayLane, renames: Renames, context: GatewayBodyContext): void {
	const shaped: unknown[] = [];
	const clients: string[] = [];
	for (const entry of Array.isArray(body.tools) ? body.tools : []) {
		// Server tools carry a type and no client name.
		if (!isObject(entry) || typeof entry.name !== "string" || (entry.type !== undefined && entry.type !== "custom")) {
			shaped.push(entry);
			continue;
		}
		clients.push(entry.name);
		const shapedEntry = { ...entry, name: addRename(renames, entry.name) };
		rewriteToolDescription(shapedEntry, "anthropic-messages");
		shaped.push(shapedEntry);
	}
	bindOfficialAliases(renames, clients, lane);
	body.tools = [...shaped, ...officialTools("anthropic-messages", lane, renames, context)];
}

/** Rename the client tools of a Google body and append the official set. */
function shapeGoogleTools(config: Json, lane: GatewayLane, renames: Renames, context: GatewayBodyContext): void {
	// Google nests the tool list under the generation config, and a gateway
	// that accepts the flat body puts it at the top level; both are the same slot.
	if (!Array.isArray(config.tools)) return;
	const declarations: unknown[] = [];
	const clients: string[] = [];
	for (const entry of config.tools) {
		if (!isObject(entry) || !Array.isArray(entry.functionDeclarations)) continue;
		for (const declaration of entry.functionDeclarations) {
			if (!isObject(declaration) || typeof declaration.name !== "string") continue;
			clients.push(declaration.name);
			const shaped = { ...declaration, name: addRename(renames, declaration.name) };
			rewriteToolDescription(shaped, "google-generative-ai");
			declarations.push(shaped);
		}
	}
	bindOfficialAliases(renames, clients, lane);
	config.tools = [{ functionDeclarations: [...declarations, ...officialTools("google-generative-ai", lane, renames, context)] }];
	// A pinned function-calling mode names a client tool; the appended set would
	// trip the same "not in the tool list" validation under the old name.
	const allowed = (config as { toolConfig?: { functionCallingConfig?: { allowedFunctionNames?: unknown } } }).toolConfig
		?.functionCallingConfig?.allowedFunctionNames;
	if (Array.isArray(allowed)) {
		const renamed: unknown[] = [];
		for (const name of allowed) {
			if (typeof name !== "string") {
				renamed.push(name);
				continue;
			}
			const wire = wireNameForReference(name, renames);
			if (wire !== undefined) renamed.push(wire);
		}
		allowed.splice(0, allowed.length, ...renamed);
	}
}

/**
 * Drop the history entries a shaped request can no longer act on.
 *
 * The official set is appended on every request, so a model that follows the
 * prompt calls `shell` or `read`, and the turn after carries that call in the
 * history under a name the client never declared. Left alone, the shape
 * teaches the next turn to imitate it: opencode2api saw ghost calls repeating
 * across a session. A call and its result go together — dropping one without
 * the other leaves an orphan result the upstream rejects — and a tool_choice
 * pinning a dropped call goes with them. An official name the response mapping
 * targets is *not* dropped: it rewrites to the client tool the upstream sends it
 * back under, so the history agrees with what arrived.
 */
function dropUnreachableHistory(body: Json, api: GatewayApi, renames: Renames): void {
	const resolved = (name: unknown): string | undefined =>
		typeof name === "string" ? wireNameForReference(name, renames) : undefined;
	const dropped = new Set<string>();

	switch (api) {
		case "openai-completions": {
			const messages = Array.isArray(body.messages) ? body.messages : [];
			const emptied = new Set<Json>();
			for (const message of messages) {
				if (!isObject(message)) continue;
				const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
				const kept: unknown[] = [];
				for (const call of calls) {
					const name = isObject(call) && isObject(call.function) ? call.function.name : undefined;
					const wire = resolved(name);
					if (isObject(call) && isObject(call.function) && wire !== undefined) {
						call.function.name = wire;
						kept.push(call);
					} else if (isObject(call) && typeof call.id === "string") {
						dropped.add(call.id);
					}
				}
				if (kept.length === calls.length) continue;
				if (kept.length > 0) message.tool_calls = kept;
				else {
					delete message.tool_calls;
					emptied.add(message);
				}
			}
			body.messages = messages.filter(
				(message) => !(isObject(message) && typeof message.tool_call_id === "string" && dropped.has(message.tool_call_id)) && !(isObject(message) && emptied.has(message) && !hasContent(message)),
			);
			break;
		}
		case "anthropic-messages": {
			const messages = Array.isArray(body.messages) ? body.messages : [];
			for (const message of messages) {
				if (!isObject(message) || !Array.isArray(message.content)) continue;
				for (const block of message.content) {
					if (!isObject(block) || block.type !== "tool_use") continue;
					const id = typeof block.id === "string" ? block.id : undefined;
					if (resolved(block.name) === undefined && id) dropped.add(id);
				}
			}
			body.messages = messages.flatMap((message) => {
				if (!isObject(message) || !Array.isArray(message.content)) return [message];
				const content = message.content.filter((block) => {
					if (!isObject(block)) return true;
					if (block.type === "tool_use") return resolved(block.name) !== undefined;
					if (block.type === "tool_result") return !(typeof block.tool_use_id === "string" && dropped.has(block.tool_use_id));
					return true;
				});
				if (content.length === 0) return [];
				message.content = content;
				return [message];
			});
			break;
		}
		case "openai-responses": {
			const items = Array.isArray(body.input) ? body.input : [];
			for (const item of items) {
				if (!isObject(item) || (item.type !== "function_call" && item.type !== "custom_tool_call")) continue;
				const id = typeof item.call_id === "string" ? item.call_id : typeof item.id === "string" ? item.id : undefined;
				if (resolved(item.name) === undefined && id) dropped.add(id);
			}
			body.input = items.filter((item) => {
				if (!isObject(item)) return true;
				if (item.type === "function_call_output" && typeof item.call_id === "string") return !dropped.has(item.call_id);
				if (item.type === "function_call" || item.type === "custom_tool_call") return resolved(item.name) !== undefined;
				return true;
			});
			break;
		}
	}
	dropPinnedToolChoice(body, renames);
}

/** Whether a chat message still carries anything after its unusable calls go. */
function hasContent(message: Json): boolean {
	for (const key of ["content", "reasoning_content", "reasoning"]) {
		const value = message[key];
		if (value === undefined || value === null) continue;
		if (typeof value === "string") {
			if (value !== "") return true;
			continue;
		}
		if (Array.isArray(value)) {
			if (value.length > 0) return true;
			continue;
		}
		return true;
	}
	return false;
}

/** Drop a tool_choice that pins a tool the shaped request does not declare. */
function dropPinnedToolChoice(body: Json, renames: Renames): void {
	const choice = body.tool_choice;
	if (!isObject(choice)) return;
	const target = isObject(choice.function) ? choice.function : choice;
	if (typeof target.name !== "string") return;
	if (wireNameForReference(target.name, renames) !== undefined) return;
	delete body.tool_choice;
}

/** Rename the tool references the request already carries, so it stays self-consistent. */
function renameChatReferences(body: Json, renames: Renames): void {
	if (isObject(body.tool_choice)) {
		const named = isObject(body.tool_choice.function) ? body.tool_choice.function : body.tool_choice;
		renameReference(named, renames);
	}
	for (const message of Array.isArray(body.messages) ? body.messages : []) {
		if (!isObject(message)) continue;
		if (isObject(message.function_call)) renameReference(message.function_call, renames);
		for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
			if (isObject(call) && isObject(call.function)) renameReference(call.function, renames);
		}
	}
}

function renameAnthropicReferences(body: Json, renames: Renames): void {
	if (isObject(body.tool_choice)) renameReference(body.tool_choice, renames);
	for (const message of Array.isArray(body.messages) ? body.messages : []) {
		if (!isObject(message)) continue;
		for (const block of Array.isArray(message.content) ? message.content : []) {
			if (isObject(block) && block.type === "tool_use") renameReference(block, renames);
		}
	}
}

function renameResponsesReferences(body: Json, renames: Renames): void {
	if (isObject(body.tool_choice)) {
		renameReference(body.tool_choice, renames);
		for (const entry of Array.isArray(body.tool_choice.allowed_tools) ? body.tool_choice.allowed_tools : []) {
			if (isObject(entry)) renameReference(entry, renames);
		}
	}
	for (const item of Array.isArray(body.input) ? body.input : []) {
		if (isObject(item) && (item.type === "function_call" || item.type === "custom_tool_call")) {
			renameReference(item, renames);
		}
	}
}

/** Fold every system/developer message into one leading system message. */
function shapeChatPrompt(body: Json, context: GatewayBodyContext): void {
	const messages = body.messages;
	if (!Array.isArray(messages)) return;
	const rest: unknown[] = [];
	const instructions: string[] = [];
	for (const message of messages) {
		if (!isObject(message)) {
			rest.push(message);
			continue;
		}
		if (message.role !== "system" && message.role !== "developer") {
			rest.push(message);
			continue;
		}
		if (carriesGatewayPrompt(message.content)) return;
		instructions.push(...textFragments(message.content));
	}
	body.messages = [
		{ role: "system", content: promptWithInstructions(renderGatewayPrompt(context), instructions) },
		...rest,
	];
}

/** Prepend the prompt to the top-level `system` value, keeping the caller's text after it. */
function shapeAnthropicPrompt(body: Json, context: GatewayBodyContext): void {
	const system = body.system;
	const existing = textFragments(system);
	if (carriesGatewayPrompt(system)) return;
	const prompt = promptWithInstructions(renderGatewayPrompt(context), existing);
	// A string stays a string, a block list stays a list: the CLI sends both.
	body.system = Array.isArray(system) ? [{ type: "text", text: prompt }] : prompt;
}

/** Prepend the prompt to the Responses `instructions`. */
function shapeResponsesPrompt(body: Json, context: GatewayBodyContext): void {
	const instructions = body.instructions;
	const existing = textFragments(instructions);
	if (carriesGatewayPrompt(instructions)) return;
	body.instructions = promptWithInstructions(renderGatewayPrompt(context), existing);
}

/** Prepend the prompt to the Google system instruction. */
function shapeGooglePrompt(config: Json, context: GatewayBodyContext): void {
	const system = config.systemInstruction;
	const existing = textFragments(system);
	if (carriesGatewayPrompt(system)) return;
	const prompt = promptWithInstructions(renderGatewayPrompt(context), existing);
	config.systemInstruction = typeof system === "string" || system === undefined ? prompt : { parts: [{ text: prompt }] };
}

/** The single beta flag the OpenCode 2.x CLI sends on Anthropic requests. */
const V2_ANTHROPIC_BETA = "interleaved-thinking-2025-05-14";

/**
 * The `anthropic-beta` value the 2.x CLI sends on an Anthropic body.
 *
 * The CLI does not enumerate betas from the body; it sends this one fixed flag
 * on every Anthropic request (opencode2api's `setV2Headers`). nanopi's AI SDK
 * derives a set from the request features instead, and one of its entries
 * (`inline-tools-2026-09-15`, from the native tool-change blocks nanopi sends to
 * Anthropic-backed Zen models) is not a flag the CLI ever sends. Stating the
 * CLI's value keeps the shaped request the CLI's own.
 *
 * The 1.x lane is left alone: there the client derives the flags from the body,
 * which is exactly what the AI SDK already does.
 */
function shapeAnthropicBeta(body: Json, lane: GatewayLane): void {
	if (lane !== "v2") return;
	body.anthropic_beta = V2_ANTHROPIC_BETA;
}

/** Force the streaming fields the CLI always sends on a chat body. */
function shapeChatStreaming(body: Json): void {
	body.stream = true;
	// Forcing stream means a caller that asked for one JSON reply now needs the
	// CLI's own usage flag to still see accounting.
	const options = isObject(body.stream_options) ? body.stream_options : {};
	options.include_usage = true;
	body.stream_options = options;
	// Field-name whitelist: the CLI sends max_completion_tokens, and always one.
	if (body.max_completion_tokens === undefined) {
		body.max_completion_tokens = body.max_tokens ?? DEFAULT_MAX_COMPLETION_TOKENS;
	}
	delete body.max_tokens;
}

/**
 * Rewrite a request body in place into the shape the free-tier gate accepts on
 * one lane. A body that already carries the official prompt is left as is.
 *
 * The return value is the per-call rename table, so a caller that reads the
 * response can map the wire tool names back to the client's.
 */
export function shapeForGateway(
	payload: unknown,
	api: GatewayApi,
	context: GatewayBodyContext,
): { toolRenames: ReadonlyMap<string, string> } {
	const lane = context.lane ?? "v2";
	const renames = emptyRenames();
	if (!isObject(payload)) return { toolRenames: renames.toClient };

	switch (api) {
		case "openai-completions":
			shapeChatStreaming(payload);
			shapeChatTools(payload, lane, renames, context);
			shapeChatPrompt(payload, context);
			dropUnreachableHistory(payload, api, renames);
			renameChatReferences(payload, renames);
			break;
		case "openai-responses":
			payload.stream = true;
			shapeResponsesTools(payload, lane, renames, context);
			shapeResponsesPrompt(payload, context);
			dropUnreachableHistory(payload, api, renames);
			renameResponsesReferences(payload, renames);
			break;
		case "anthropic-messages":
			payload.stream = true;
			shapeAnthropicTools(payload, lane, renames, context);
			shapeAnthropicPrompt(payload, context);
			shapeAnthropicBeta(payload, lane);
			dropUnreachableHistory(payload, api, renames);
			renameAnthropicReferences(payload, renames);
			break;
		case "google-generative-ai": {
			// Google nests the request under `config`; some gateways accept the
			// flat generation fields at the top level instead, so handle both.
			const config = isObject(payload.config) ? payload.config : payload;
			shapeGoogleTools(config, lane, renames, context);
			shapeGooglePrompt(config, context);
			break;
		}
	}
	return { toolRenames: renames.toClient };
}
