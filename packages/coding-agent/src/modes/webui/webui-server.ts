/**
 * WebUI mode: serves the browser UI from packages/webui and bridges its HTTP/SSE
 * API onto a headless AgentSession.
 *
 * Frontend contract ported from AtomCode's webui (MIT). Only the `/chat` + SSE
 * transport exists: AtomCode's `?sync=1` `/live` transport has no caller here
 * and its endpoints were removed rather than answered with a stub (#595). The
 * extra module (packages/extra) supplies run modes and per-call permission
 * gating through `extraBridge`; when a build flavor excludes it the bridge
 * reports unavailable, every /extra endpoint 404s, permission requests never
 * surface, and the webui hides its mode selector.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, normalize, relative as relativePath, resolve } from "node:path";
import type { AgentMessage } from "@nanopi/pi-agent-core";
import {
	type AssistantMessageEvent,
	getSupportedThinkingLevels,
	type ImageContent,
	type Message,
	type Model,
	type ToolResultMessage,
	type Usage,
} from "@nanopi/pi-ai";
import { countTextTokens, getCurrentSystemMessage } from "@nanopi/pi-ai/module-surface";
import { collapseOpenAILoginProviders, openAILoginDisplay } from "@nanopi/pi-ai/providers/openai-auth-group";
import { type AskBrokerAnswer, type AskBrokerQuestion, extraBridge, type PermissionCallInfo } from "@nanopi/pi-extra";
import { isBuildComponentEnabled } from "../../build-components.ts";
import { createProjectTrustContext } from "../../cli/project-trust.ts";
import { getPackageDir } from "../../config.ts";
import type { AgentSession, AgentSessionEvent } from "../../core/agent-session.ts";
import {
	AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	type CreateAgentSessionRuntimeResult,
} from "../../core/agent-session-runtime.ts";
import {
	type AgentSessionServices,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "../../core/agent-session-services.ts";
import { estimateProjectedContextTokens, estimateTokens, getAssistantUsage } from "../../core/compaction/index.ts";
import { DEFAULT_THINKING_LEVEL } from "../../core/defaults.ts";
import type { MessageTypeCodecMap } from "../../core/messages/codec.ts";
import { createCustomMessage } from "../../core/messages.ts";
import type { ModelRuntime } from "../../core/model-runtime.ts";
import type { ContextUsage, LoadModulesResult } from "../../core/modules/types.ts";
import { resolveProjectTrusted } from "../../core/project-trust.ts";
import {
	buildSessionProjection,
	type FileEntry,
	parseSessionEntries,
	type SessionEntry,
	SessionFileIndex,
	SessionManager,
	type SessionMetadata,
} from "../../core/session-manager.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { captureFileChange } from "../../core/tools/change-preview.ts";
import { decodeFileForEdit } from "../../core/tools/edit-diff.ts";
import { fileVersion, saveVersionedFile, VersionedSaveConflict } from "../../core/tools/file-hash.ts";
import { withFileMutationQueue } from "../../core/tools/file-mutation-queue.ts";
import {
	hasTrustRequiringProjectResources,
	isMcpModuleConfigured,
	ProjectTrustStore,
} from "../../core/trust-manager.ts";
import { addUsageToTotals, createUsageTotals, getSessionEntryUsage } from "../../core/usage-totals.ts";
import { completeInline } from "../../inline-completion/index.ts";
import { loadMcpConfig } from "../../modules/mcp-lite/src/config.ts";
import { commandAvailable } from "../../modules/mcp-lite/src/executables.ts";
import { SUBAGENT_VIEW_CHANNEL, type SubagentViewEntry } from "../../modules/shared-channels.ts";
import { withoutSessionEnv } from "../../utils/child-process.ts";
import {
	getPowerShellConfig,
	killProcessTree,
	POWERSHELL_UTF8_OUTPUT_PREFIX,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utils/shell.ts";
import { dropUnauthenticated, mergeModelLists, modelsWithinAllowlist } from "./model-list.ts";
import {
	addAccountModels,
	createAccount,
	deleteAccount,
	deleteAccountModel,
	discoverModels,
	editAccount,
	editAccountModel,
	listAccounts,
	PROVIDER_PRESETS,
	PROVIDER_PROTOCOLS,
	ProviderAccountError,
	providerAccountsPath,
	readAccountDiscovery,
} from "./provider-accounts.ts";

/** Default port for `nanopi webui`. */
export const DEFAULT_WEBUI_PORT = 5335;

/** Bound the ids reserved by clients that never submit a first message. */
const MAX_SESSION_DRAFTS = 128;
const SESSION_IDLE_TIMEOUT_MS = 15 * 60_000;

/**
 * Version of the running build, read once for `/health`.
 *
 * A webui served from a build without the `module/mcp-lite` component and one
 * with it answer `/mcp/status` differently, and the browser cannot tell them
 * apart from the launch URL alone; this is what a report can quote so the next
 * reader knows which binary produced the answer.
 */
const APP_VERSION: string = (() => {
	try {
		const manifest = JSON.parse(readFileSync(join(getPackageDir(), "package.json"), "utf8")) as {
			version?: unknown;
		};
		return typeof manifest.version === "string" ? manifest.version : "";
	} catch {
		/* an install without a readable manifest still serves; the version is just empty */
		return "";
	}
})();

export interface WebuiModeOptions {
	port: number;
	host?: string;
	projectTrustOverride?: boolean;
	/** Lifetime of the launch URL token. Omit for a token that never expires. */
	tokenTtlMs?: number;
	/** How long an idle, reloadable runtime stays in memory. */
	sessionIdleTimeoutMs?: number;
}

interface SessionRuntimeEntry {
	cwd: string;
	workspaceHash: string;
	pending: Promise<AgentSessionRuntime>;
	opened?: AgentSessionRuntime;
	closing?: Promise<void>;
	lastActivity: number;
	keepAlive: boolean;
}

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".webmanifest": "application/manifest+json",
	".map": "application/json",
};

/** Wire types from the webui frontend (see packages/webui/src/lib/api.ts). */
interface WebuiModelInfo {
	provider: string;
	model: string;
	provider_type: string;
	is_default: boolean;
	/** The catalog entry accepts image input, so the composer may attach an image to a turn. */
	supports_image: boolean;
	effort_applicable: boolean;
	reasoning_effort: string | null;
	reasoning_effort_override?: string;
	effort_allows_off: boolean;
	effort_levels: string[];
	/** False for a catalog model whose provider has no usable credential, e.g. a models.json entry with no key. */
	available: boolean;
	/** The model comes from a models.json provider, not from a subscription login or the packaged catalog. */
	is_custom: boolean;
	/** Prompt budget the model can hold, for the composer's context meter. */
	context_window?: number;
}

/** One segment of the context meter, with the wire labels the UI prints as-is. */
interface WebuiContextSegment {
	key: string;
	label: string;
	tokens: number;
	color: string;
}

interface WebuiSessionMeta {
	id: string;
	name: string;
	working_dir: string;
	created_at: number;
	updated_at: number;
	message_count: number;
	file_size?: number;
}

/**
 * One subagent job as the browser sees it. Progress and completion reports ride
 * the widget channel `pi-subagent-mini` already writes; webui has no terminal
 * widget, so it exposes the snapshots through SSE and `/chat/active`.
 */
export interface WebuiSubagentJob {
	id: string;
	status: string;
	elapsed: string;
	scope: string;
	detail: string;
	report: string;
	prompt?: string;
	model?: string;
	toolUses?: number;
	tokens?: number;
	recentActivities?: readonly string[];
}

/**
 * What one assistant reply was billed for, so the transcript bubble can say
 * how long it took and how many tokens it cost. `context` is the prompt the
 * request carried, which is what fills the context window; `cache_read` is the
 * part of it that a cache served.
 */
interface WebuiTurnUsage {
	input: number;
	output: number;
	cache_read: number;
	cache_write: number;
	cost: number;
	context: number;
}

/** Session-level usage, summed from the transcript entries a live session counts. */
export interface WebuiSessionStats {
	input: number;
	output: number;
	cache_read: number;
	cache_write: number;
	cost: number;
	/** Live context estimate for the current model; absent after compaction until the next reply. */
	context_usage?: {
		tokens: number | null;
		context_window: number;
		percent: number | null;
		breakdown?: WebuiContextSegment[];
		/** Rows the expanded meter prints under the segment list, as the TUI dialog does. */
		message_count?: number;
		compact_threshold?: number;
		provider_input?: number;
	};
}

interface WebuiSessionMessage {
	role: "system" | "user" | "assistant" | "tool" | "subagent";
	content: string;
	/** `provider/model` that produced an assistant reply. */
	provider?: string;
	synthetic?: boolean;
	tool_calls?: { id: string; name: string; arguments: string; display: string }[];
	tool_result?: { call_id: string; success: boolean; summary: string; line_count: number };
	/** Thinking blocks of a restored assistant reply, in the order the model emitted them. */
	reasoning?: string[];
	images?: { media_type: string; data: string }[];
	/** What this assistant reply was billed for; absent outside assistant replies. */
	usage?: WebuiTurnUsage;
	/** Job snapshot carried by a `subagent` transcript row. */
	subagent?: WebuiSubagentJob;
	created_at?: number;
}

/** What GET session detail derives from one transcript file. */
interface SessionDetailContent {
	messages: WebuiSessionMessage[];
	thinking_level?: string;
	/** Plan of the last todo result on the recorded branch; absent without one. */
	plan?: PlanItem[];
	/**
	 * Why a transcript that billed tokens reports no totals: one branch was
	 * compacted, so the split between the summarized and the live part is lost and
	 * a sum over the file would charge the summarized span twice. The live session
	 * knows the split (`AgentSession.getSessionStats`), so this one field is the
	 * only part of the read path that has to refuse.
	 */
	stats_unavailable?: "compacted";
	/** Session usage as the live session counts it; absent when nothing was billed. */
	stats?: WebuiSessionStats;
}

interface ChatRequestBody {
	message?: string;
	/**
	 * Run mode the sender is in. The settings page switches the engine directly,
	 * but a turn carries the mode too, so a client that only knows the mode of its
	 * own copy of the state (a freshly loaded tab) still runs the turn under it.
	 */
	approval_mode?: string;
	session_id?: string;
	/**
	 * Client-generated id of this request, echoed to `/chat/active` and matched by
	 * `/chat/stop`, so a stop names one turn instead of every turn of a session.
	 */
	request_id?: string;
	provider?: string;
	images?: { media_type: string; data: string }[];
	/**
	 * Queue behind the running turn instead of answering 409. A producer that cannot
	 * ask again later (a background job reporting in) sets this; a user-driven send
	 * does not, because the frontend knows it is blocked.
	 */
	queue?: boolean;
}

type SseEvent = Record<string, unknown> & { type: string };

/**
 * One started `/chat` turn. The run outlives the HTTP response that asked for it:
 * `attach` streams it, and `runDetached` is for a turn with no reader at all (a
 * queued prompt).
 */
interface WebuiTurn {
	sessionId: string;
	/** Id the browser sent on `/chat`; `/chat/active` reports it and `/chat/stop` matches it. */
	turnId: string;
	attach(req: IncomingMessage, res: ServerResponse): void;
	emitPrompt(event: SseEvent): void;
	/** Attach a read-only stream to a turn another tab started; never aborts it. */
	follow(req: IncomingMessage, res: ServerResponse): void;
	runDetached(): void;
}

/** One running turn, as `/chat/active` reports it and `/chat` answers in its 409. */
interface TurnHolder {
	turn_id: string;
	session_id: string;
	started_at: number;
}

/** Stable identifier for a working directory, used as the project bucket hash. */
function projectHash(cwd: string): string {
	return createHash("sha1").update(cwd).digest("hex").slice(0, 16);
}

/** Constant-time `Authorization: Bearer <token>` check; exported for tests. */
export function bearerTokenMatches(expected: string, authorization: string | undefined): boolean {
	if (!authorization?.startsWith("Bearer ")) return false;
	const presented = Buffer.from(authorization.slice("Bearer ".length));
	const wanted = Buffer.from(expected);
	return presented.length === wanted.length && timingSafeEqual(presented, wanted);
}

/** Unit suffixes accepted by `--token-ttl`, normalized to milliseconds. */
const TOKEN_TTL_UNITS: Record<string, number> = {
	s: 1_000,
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
};

/** Longest lifetime accepted by `--token-ttl`: one year. */
const MAX_TOKEN_TTL_MS = 365 * TOKEN_TTL_UNITS.d;

/** Parse `--token-ttl` (`30s`, `5m`, `2h`, `1d`) into milliseconds; undefined means reject. */
export function parseTokenTtl(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const match = /^([1-9]\d*)([smhd])$/.exec(value.trim());
	if (!match) return undefined;
	const unit = TOKEN_TTL_UNITS[match[2]];
	if (!unit) return undefined;
	const ms = Number(match[1]) * unit;
	return Number.isSafeInteger(ms) && ms <= MAX_TOKEN_TTL_MS ? ms : undefined;
}

/**
 * Parse `-p/--port` for `nanopi webui`. `0` asks the OS for a free port and is
 * valid: an embedding host (the VS Code panel) starts the child with `-p 0` and
 * reads the real port from the `Open:` banner, so two panels never race for
 * the fixed default.
 */
export function parseWebuiPort(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	// Digits only: `Number.parseInt` accepts the prefix of `8080abc` / `0x2071`
	// and would silently start on a port nobody asked for.
	if (!/^\d+$/.test(value)) return undefined;
	const port = Number(value);
	return port <= 65535 ? port : undefined;
}

/** Whether a token issued at `issuedAt` is still usable at `now`; no TTL never expires. */
export function tokenWithinTtl(now: number, issuedAt: number, ttlMs: number | undefined): boolean {
	return ttlMs === undefined || now - issuedAt < ttlMs;
}

/** Node clamps setTimeout to 2^31-1 ms; longer waits must be rescheduled. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * Call `log` once when `expiresAt` passes. Waits in bounded slices so a TTL
 * longer than setTimeout's signed-32-bit limit does not fire immediately.
 * Exported for tests; the timer is unref'd so it never keeps the process up.
 */
export function scheduleTokenExpiryLog(expiresAt: number, log: () => void): void {
	const tick = () => {
		const remaining = expiresAt - Date.now();
		if (remaining <= 0) {
			log();
			return;
		}
		setTimeout(tick, Math.min(remaining, MAX_TIMER_DELAY_MS)).unref();
	};
	tick();
}

function modelKey(model: Model<any>): string {
	return `${model.provider}/${model.id}`;
}

/**
 * Split a provider error string into a display message and the HTTP status it
 * carries. Provider adapters compose errors as `"<status>: <body>"` or
 * `"<prefix> (<status>): <body>"`, so the status is recoverable without
 * wrapping every adapter's error type.
 */
/**
 * Browser-login provider cards for /config and /extra/oauth/providers.
 *
 * Both OpenAI OAuth flows use the same callback port. Show one sign-in card;
 * logout still lists each stored credential separately.
 */
export async function listOAuthProviderInfos(modelRuntime: Pick<ModelRuntime, "getProviders" | "listCredentials">) {
	const stored = new Set((await modelRuntime.listCredentials()).map((entry) => entry.providerId));
	const providers = modelRuntime
		.getProviders()
		.filter((provider) => provider.auth.oauth)
		.map((provider) => ({
			id: provider.id,
			name: provider.name ?? provider.id,
			login_label: provider.auth.oauth?.loginLabel ?? undefined,
			logged_in: stored.has(provider.id),
		}));
	const preferred = providers.find((provider) => provider.id === "openai");
	return collapseOpenAILoginProviders(
		providers,
		(provider) => provider.id,
		preferred && openAILoginDisplay(preferred),
	);
}

export function describeProviderError(raw: string | undefined): { message: string; code?: number } {
	const text = (raw ?? "").trim();
	if (!text) return { message: "unknown provider error" };
	const prefix = /^(?:[A-Za-z][\w .-]*\s)?\((\d{3})\)\s*:?\s*/.exec(text);
	const bare = /^(\d{3})\s*:\s*/.exec(text);
	const code = prefix ? Number(prefix[1]) : bare ? Number(bare[1]) : undefined;
	if (code === undefined) return { message: text };
	const message = text.slice(prefix ? prefix[0].length : bare ? bare[0].length : 0).trim() || text;
	return { message, code };
}

/** One row of the todo extension's plan, as the browser renders it. */
export interface PlanItem {
	id: number;
	text: string;
	status: "pending" | "in_progress" | "completed" | "cancelled";
	isVerification?: boolean;
}

/**
 * The `todo` tool keeps the session plan in its result `details`, which the
 * text `output` does not carry. Send that snapshot alongside the result so the
 * browser can mirror the plan the TUI shows in its working line; without it the
 * plan exists only inside the model's context and `/chat` streams a cmd-only
 * transcript. Other tools carry no plan, so the field stays absent instead of
 * shipping an empty list on every call.
 */
export function planSnapshotOf(toolName: string, details: unknown): { plan?: PlanItem[] } {
	if (toolName !== "todo") return {};
	const raw = (details as { todos?: unknown } | undefined)?.todos;
	if (!Array.isArray(raw)) return {};
	const statuses = new Set(["pending", "in_progress", "completed", "cancelled"]);
	const plan: PlanItem[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const record = item as Record<string, unknown>;
		const status = typeof record.status === "string" ? record.status : "";
		if (typeof record.id !== "number" || !statuses.has(status)) continue;
		if (typeof record.text !== "string") continue;
		plan.push({
			id: record.id,
			text: record.text,
			status: status as PlanItem["status"],
			...(record.isVerification === true ? { isVerification: true } : {}),
		});
	}
	return { plan };
}

/** Packages the build registers as bundled extras (auto-registered when unfiltered). */
const _BUNDLED_EXTRA_PACKAGE_NAMES = new Set(["pi-subagent-mini", "ask-lite", "todo-lite", "mcp-lite"]);

function _packageSourceName(source: string): string {
	const spec = source.replace(/^npm:/, "").trim();
	const versionSeparator = spec.lastIndexOf("@");
	return versionSeparator > 0 ? spec.slice(0, versionSeparator) : spec;
}

/** Largest file the viewer will read into memory. */
const MAX_VIEWABLE_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Resolve a user-supplied path against the workspace root; undefined when empty.
 *
 * `~` is expanded because the composer shows it, but the result has to stay
 * inside `cwd`: the endpoints below list, read and write whatever they are
 * given, and only the bearer token stood between the browser and any file the
 * user can reach.
 */
function resolveWorkspacePath(requested: string, cwd: string): string | undefined {
	const trimmed = requested.trim();
	if (!trimmed) return undefined;
	const expanded = trimmed.startsWith("~") ? join(homedir(), trimmed.slice(1).replace(/^\//, "")) : trimmed;
	const target = normalize(isAbsolute(expanded) ? expanded : resolve(cwd, expanded));
	return isInsideWorkspace(target, cwd) ? target : undefined;
}

/** Whether `target` is the workspace root or below it. */
function isInsideWorkspace(target: string, cwd: string): boolean {
	const relative = relativePath(cwd, target);
	return relative === "" || (!relative.startsWith("..") && !isAbsolute(relative));
}

async function isDirectory(target: string): Promise<boolean> {
	try {
		return (await stat(target)).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Replace the session the runtime serves with a fresh one rooted at the target
 * working directory.
 *
 * None of the runtime's public replacements can move the directory:
 * `switchSession` hands `cwdOverride` to `SessionManager.open`, which roots the
 * manager at the override while the runtime rebuilds its cwd-bound services
 * from the *previous* directory, and `newSession` is rooted at the process cwd
 * by construction. So the replacement is done the way the runtime does it
 * internally, with a session manager created at the target.
 *
 * `SessionManager.create(cwd)` gets no explicit session directory on purpose:
 * `resolvePath` treats a path like `/project/nested` as already absolute, so
 * reusing the old session directory silently pinned the manager back to the
 * directory the server started in.
 *
 * The runtime's own factory would still build services for the launch
 * directory; `setServicesHop` builds them for this one. The runtime then binds
 * the new session back to the WebUI.
 *
 * The conversation stays behind in the old transcript. It was about the old
 * directory, and carrying it along would mix two projects into one session.
 */
async function replaceSessionCwd(runtime: AgentSessionRuntime, cwd: string): Promise<void> {
	const previousSessionFile = runtime.session.sessionFile;
	const internals = runtime as unknown as {
		services: AgentSessionServices;
		createRuntime(options: {
			cwd: string;
			agentDir: string;
			sessionManager: SessionManager;
			sessionStartEvent?: {
				type: "session_start";
				reason: "new" | "resume";
				previousSessionFile?: string;
			};
		}): Promise<CreateAgentSessionRuntimeResult>;
		teardownCurrent(reason: "new" | "resume", targetSessionFile?: string): Promise<void>;
		apply(result: CreateAgentSessionRuntimeResult): void;
		finishSessionReplacement(): Promise<void>;
	};
	const sessionManager = SessionManager.create(cwd);
	await internals.teardownCurrent("new", sessionManager.getSessionFile());
	internals.apply(
		await internals.createRuntime({
			cwd: sessionManager.getCwd(),
			agentDir: internals.services.agentDir,
			sessionManager,
			sessionStartEvent: { type: "session_start", reason: "new", previousSessionFile },
		}),
	);
	await internals.finishSessionReplacement();
}

/**
 * The working directory the runtime is serving.
 *
 * The session's own cwd wins: a session opened through `switchSession` carries
 * the directory of the file it came from, and a session replaced by
 * `replaceSessionCwd` carries the target. The runtime's cwd is the fallback for
 * the window where the two have not been reconciled, and it is the launch
 * directory, so reporting it when the session knows better would undo a `/cd`.
 */
function sessionCwdOf(runtime: AgentSessionRuntime): string {
	return runtime.session.sessionManager.getCwd() || runtime.cwd;
}

/**
 * What `GET /mcp/status` answers.
 *
 * This is the MCP *configuration* read from `mcp-lite` (the module the agent's
 * subagent bridge loads), not a live connection table: no server is connected
 * until a session starts, and connecting from an HTTP handler would spawn
 * processes nobody is waiting for on every settings-page render. Every server
 * therefore reports `configured`, plus why its stdio command is missing when
 * the lookup fails on this machine.
 *
 * The server list is only relevant if the workspace can use mcp-lite. An open
 * runtime supplies its loaded modules. For a saved or still-opening session,
 * the module selection and settings supply a configuration-only snapshot.
 */
function mcpStatusPayload(cwd: string, agentDir: string, trusted: boolean, enabled: boolean): Record<string, unknown> {
	const included = isBuildComponentEnabled("module/mcp-lite");
	if (!included || !enabled) {
		return {
			available: false,
			unavailable_reason: included ? "not_loaded" : "not_built",
			servers: [],
			trusted,
			blocked: [],
		};
	}
	const config = loadMcpConfig(cwd, { agentDir, includeProject: trusted });
	const servers = [...config.servers].map(([name, server]) => ({
		name,
		status: "configured",
		transport: server.transport,
		source: config.origins.get(name),
		error:
			server.transport === "stdio" && !commandAvailable(server.command)
				? `${server.command} is not on PATH`
				: undefined,
	}));
	const blocked = [...(trusted ? [] : [join(cwd, ".nanopi", "mcp.json")]), ...config.problems];
	return { available: true, servers, trusted, blocked };
}

/**
 * Incremental WebSocket text reader. One reader per connection: the handshake
 * takes the first frame and `push` continues with the rest, so no chunk is lost
 * between the two consumers.
 */
class WebSocketTextReader {
	private buffered = Buffer.alloc(0);
	private readonly queue: string[] = [];
	private readonly waiters: Array<(frame: string) => void> = [];
	private readonly socket: Socket;

	/** Start reading frames; the caller consumes them through `next`. */
	constructor(socket: Socket) {
		this.socket = socket;
		// `prepend` keeps our unbuffered reader ahead of any other listener once
		// the socket switches into flowing mode.
		socket.prependListener("data", this.handleData);
	}

	readonly handleData = (chunk: Buffer): void => {
		this.buffered = Buffer.concat([this.buffered, chunk]);
		for (;;) {
			const frame = this.takeFrame();
			if (frame === undefined) return;
			const pending = this.waiters.shift();
			if (pending) pending(frame);
			else this.queue.push(frame);
		}
	};

	/** Resolve with the next frame, pulling from the queue or waiting on the socket. */
	next(): Promise<string> {
		const queued = this.queue.shift();
		if (queued !== undefined) return Promise.resolve(queued);
		return new Promise((resolve) => this.waiters.push(resolve));
	}

	/** Stop delivering frames; the caller owns the socket from here on. */
	detach(): void {
		this.socket.off("data", this.handleData);
	}

	private takeFrame(): string | undefined {
		if (this.buffered.length < 2) return undefined;
		const opcode = this.buffered[0] & 0x0f;
		const masked = (this.buffered[1] & 0x80) !== 0;
		let length = this.buffered[1] & 0x7f;
		let offset = 2;
		if (length === 126) {
			if (this.buffered.length < 4) return undefined;
			length = this.buffered.readUInt16BE(2);
			offset = 4;
		} else if (length === 127) {
			if (this.buffered.length < 10) return undefined;
			length = Number(this.buffered.readBigUInt64BE(2));
			offset = 10;
		}
		const maskOffset = offset;
		if (masked) offset += 4;
		if (this.buffered.length < offset + length) return undefined;
		let payload = this.buffered.subarray(offset, offset + length);
		if (masked) {
			const mask = this.buffered.subarray(maskOffset, maskOffset + 4);
			payload = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
		}
		this.buffered = this.buffered.subarray(offset + length);
		if (opcode === 0x8) return "\u0000close";
		if (opcode === 0x9 || opcode === 0xa) return undefined;
		return payload.toString("utf8");
	}
}

/** Encode one unmasked text frame. */
function encodeWebSocketText(text: string): Buffer {
	const payload = Buffer.from(text, "utf8");
	const length = payload.length;
	if (length < 126) return Buffer.concat([Buffer.from([0x81, length]), payload]);
	if (length < 65_536) {
		const head = Buffer.alloc(4);
		head[0] = 0x81;
		head[1] = 126;
		head.writeUInt16BE(length, 2);
		return Buffer.concat([head, payload]);
	}
	const head = Buffer.alloc(10);
	head[0] = 0x81;
	head[1] = 127;
	head.writeBigUInt64BE(BigInt(length), 2);
	return Buffer.concat([head, payload]);
}

/** One scratch shell: commands run one at a time in the session's directory. */
interface TerminalSession {
	shell: string;
	cwd: string;
	/** The command currently running, so the UI can cancel it. */
	running: ChildProcess | undefined;
	exec(command: string): Promise<{ output: string; code: number | null }>;
	cancel(): void;
	kill(): void;
}

/** Cap on retained output per command; a runaway command must not freeze the tab. */
const MAX_TERMINAL_OUTPUT_CHARS = 200_000;

/** Terminal protocol messages, newest client to newest server. */
type TerminalMessage =
	| { type: "exec"; command: string; id: string }
	| { type: "cd"; path: string }
	| { type: "cancel" };

interface TerminalState {
	cwd: string;
	session: TerminalSession;
	/** Id of the command in flight, so a second one is rejected instead of racing. */
	running: string | undefined;
}

/** Exported for tests: the scratch-shell process lifecycle is not reachable over HTTP alone. */
export function startTerminal(cwd: string): TerminalSession {
	const shell = process.env.SHELL;
	const usePowerShell = process.platform === "win32" && !shell;
	const config = usePowerShell ? getPowerShellConfig() : { shell: shell || "/bin/sh", args: ["-c"] };
	// Each command has its own shell with piped stdio. A long-lived
	// interactive shell looked simpler, but it needs a tty to drive the command
	// loop reliably: without one it buffers prompts and stops consuming stdin,
	// so writes seem to succeed and no output ever arrives.
	const session: TerminalSession = {
		shell: config.shell,
		cwd,
		running: undefined,
		exec(command) {
			return new Promise((resolve) => {
				const script = usePowerShell ? POWERSHELL_UTF8_OUTPUT_PREFIX + command : command;
				const child = spawn(config.shell, [...config.args, script], {
					cwd: session.cwd,
					// The terminal is the user's own shell, not the editor's channel: it
					// takes the inherited env minus this session's variables.
					env: { ...withoutSessionEnv(), TERM: "dumb" },
					// Own process group, so cancel reaches any process the command spawns.
					// spawns (`sh -c "make"` leaves make in the shell's group, not ours).
					detached: process.platform !== "win32",
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
				});
				session.running = child;
				if (child.pid) trackDetachedChildPid(child.pid);
				let output = "";
				let truncated = false;
				const collect = (data: string) => {
					if (truncated) return;
					output += data;
					if (output.length > MAX_TERMINAL_OUTPUT_CHARS) {
						output = output.slice(0, MAX_TERMINAL_OUTPUT_CHARS);
						truncated = true;
					}
				};
				child.stdout.setEncoding("utf8").on("data", collect);
				child.stderr.setEncoding("utf8").on("data", collect);
				child.on("error", (error) => {
					session.running = undefined;
					if (child.pid) untrackDetachedChildPid(child.pid);
					resolve({ output: `${output}${error.message}\n`, code: null });
				});
				child.on("close", (code) => {
					session.running = undefined;
					if (child.pid) untrackDetachedChildPid(child.pid);
					const suffix = truncated ? "\n[output truncated]\n" : "";
					resolve({ output: `${output}${suffix}`, code });
				});
			});
		},
		cancel() {
			const child = session.running;
			session.running = undefined;
			if (!child?.pid) return;
			killProcessTree(child.pid);
			untrackDetachedChildPid(child.pid);
		},
		kill() {
			session.cancel();
		},
	};
	return session;
}

/**
 * One browser-driven OAuth login flow.
 *
 * Every step of a login is either a notification the browser renders or a
 * prompt it answers. `prompt` holds the prompt the flow is waiting on right
 * now (absent while it waits on the browser callback or the provider), and
 * `answer` releases it. `abort` cancels the whole flow: some providers wait on
 * a local callback server or a device-code poll that no answer can end, and a
 * flow nobody is looking at any more must not keep a port or a loop alive.
 */
interface OAuthFlowState {
	id: string;
	provider: string;
	name: string;
	status: "pending" | "done" | "error";
	url: string | undefined;
	deviceCode?: { userCode: string; verificationUri: string };
	info: string | undefined;
	error: string | undefined;
	prompt?: {
		id: string;
		type: "text" | "secret" | "manual_code" | "select";
		message: string;
		placeholder?: string;
		options?: { id: string; label: string }[];
	};
	answer?: (value: string) => void;
	abort: () => void;
}

/** A finished flow is dropped this long after the browser last read it. */
const OAUTH_FLOW_RETENTION_MS = 60_000;

/** A question belongs to its session, even if it is raised between turns. */
interface PendingUserInput extends Record<string, unknown> {
	type: "user_input_request";
	request_id: number;
	session_id: string;
	header: string;
	question: string;
	mode: "single" | "multiple" | "text";
	options: Array<{ label: string; description?: string }>;
	questions?: AskBrokerQuestion[];
	custom?: boolean;
}

/** The browser's answer to one login prompt, or "" for a blank field. */
function loginAnswer(value: unknown): string {
	if (value === undefined || value === null) return "";
	return typeof value === "string" ? value : String(value);
}

/** Locate the built webui assets: source checkout first, then installed dist. */
function getWebuiDistDir(): string {
	const packageDir = getPackageDir();
	const sourceDist = normalize(join(packageDir, "..", "webui", "dist"));
	if (existsSync(sourceDist)) return sourceDist;
	const installedDist = join(packageDir, "dist", "webui");
	if (existsSync(installedDist)) return installedDist;
	return installedDist;
}

function textOfContent(content: string | Array<{ type: string; text?: string }>): string {
	if (typeof content === "string") return content;
	return content
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("");
}

/** The browser wire shape of a subagent snapshot; see `WebuiSubagentJob`. */
function subagentJobOf(job: SubagentViewEntry): WebuiSubagentJob {
	return {
		id: job.id,
		status: job.status,
		elapsed: job.elapsed,
		scope: job.scope,
		detail: job.detail,
		report: job.report,
		...(job.prompt !== undefined ? { prompt: job.prompt } : {}),
		...(job.model !== undefined ? { model: job.model } : {}),
		...(job.toolUses !== undefined ? { toolUses: job.toolUses } : {}),
		...(job.tokens !== undefined ? { tokens: job.tokens } : {}),
		...(job.recentActivities !== undefined ? { recentActivities: job.recentActivities } : {}),
	};
}

/** Subscribing replays the current snapshot synchronously. */
function readSubagentJobs(session: AgentSession): readonly SubagentViewEntry[] {
	let jobs: readonly SubagentViewEntry[] = [];
	session.moduleRegistry
		.getUIContext()
		.channel(SUBAGENT_VIEW_CHANNEL)
		.subscribe((content) => {
			jobs = content?.jobs ?? [];
		})();
	return jobs;
}

/** `subagent-complete` custom messages are the reports a job actually delivered. */
function subagentMessageOf(message: AgentMessage): WebuiSessionMessage | null {
	if (message.role !== "custom") return null;
	const custom = message as Extract<AgentMessage, { role: "custom" }>;
	if (custom.customType !== "subagent-complete") return null;
	const details = (custom.details ?? {}) as { jobId?: unknown; status?: unknown; scope?: unknown };
	const content = textOfContent(custom.content);
	return {
		role: "subagent",
		content,
		...(typeof details.jobId === "string"
			? {
					subagent: {
						id: details.jobId,
						status: typeof details.status === "string" ? details.status : "unknown",
						elapsed: "",
						scope: typeof details.scope === "string" ? details.scope : "subagent",
						detail: "",
						report: content,
					},
				}
			: {}),
		created_at: custom.timestamp,
	};
}

/** Map an AgentMessage to the webui session-message wire shape. */
function toWebuiMessage(message: AgentMessage): WebuiSessionMessage | null {
	if (message.role === "user") {
		const user = message as Extract<Message, { role: "user" }>;
		const images = Array.isArray(user.content)
			? user.content
					.filter((part): part is ImageContent => part.type === "image")
					.map((part) => ({ media_type: part.mimeType, data: part.data }))
			: undefined;
		return {
			role: "user",
			content: textOfContent(user.content),
			...(images?.length ? { images } : {}),
			created_at: user.timestamp,
		};
	}
	if (message.role === "assistant") {
		const assistant = message as Extract<Message, { role: "assistant" }>;
		const toolCalls = assistant.content
			.filter((part) => part.type === "toolCall")
			.map((part) => {
				const call = part as Extract<Message, { role: "assistant" }>["content"][number] & {
					id: string;
					name: string;
					arguments: unknown;
				};
				return {
					id: call.id,
					name: call.name,
					arguments: JSON.stringify(call.arguments),
					display: `${call.name} ${JSON.stringify(call.arguments).slice(0, 200)}`,
				};
			});
		// The live stream sends thinking as `reasoning` events; the transcript keeps
		// it as `thinking` content blocks. Carry both across so a reloaded reply
		// still shows its process group instead of only the final text.
		const reasoning = assistant.content
			.filter((part) => part.type === "thinking")
			.map((part) => (part as { thinking: string }).thinking)
			.filter((text) => typeof text === "string" && text.length > 0);
		return {
			role: "assistant",
			content: assistant.content
				.filter((part) => part.type === "text")
				.map((part) => (part as { text: string }).text)
				.join(""),
			...(reasoning.length ? { reasoning } : {}),
			// A conversation can span several models; each reply names the one that
			// produced it, so the transcript and the model list agree.
			...(assistant.provider && assistant.model ? { provider: `${assistant.provider}/${assistant.model}` } : {}),
			...(toolCalls.length ? { tool_calls: toolCalls } : {}),
			...(assistant.usage ? { usage: turnUsageOf(assistant.usage) } : {}),
		};
	}
	if (message.role === "custom") {
		return subagentMessageOf(message);
	}
	if (message.role === "toolResult") {
		const result = message as ToolResultMessage;
		const summary = textOfContent(result.content);
		return {
			role: "tool",
			content: summary,
			tool_result: {
				call_id: result.toolCallId,
				success: !result.isError,
				summary,
				line_count: summary.split("\n").length,
			},
		};
	}
	return null;
}

/**
 * The todo plan recorded in a session log: the last plan-shaped `todo` result
 * on the recorded branch, projected through any context edit that replaced it.
 *
 * A session file is a tree; `parseSessionEntries` returns every line, branches
 * and abandoned loops included, so walking them in file order would report a
 * plan the agent never had. The branch is instead rebuilt from `parentId` links
 * (last entry is the leaf, as in `SessionManager.buildSessionPath`), and the
 * plan is then found by matching `toolCallId` because the results do not record
 * the tool name.
 *
 * Every `todo` result carries the whole list (`planSnapshotOf`), so the newest
 * one is the current plan: an empty list means the model cleared its plan and
 * the card has to go with it. Only a result that never described a plan at all
 * (no `details`, or a shape `planSnapshotOf` refuses) is walked past, which is
 * how a log written before the field existed still yields the plan it recorded.
 *
 * `context_edit` entries replace a message's content in the model's context but
 * leave the tool details alone, so a todo result the user edited away is still
 * in the log; those are skipped like abandoned branches.
 */
export function planFromSessionEntries(entries: FileEntry[]): PlanItem[] | undefined {
	const byId = new Map<string, SessionEntry>();
	for (const entry of entries) {
		if (entry.type !== "session") byId.set(entry.id, entry);
	}
	const branch = sessionBranchEntries(entries);

	// An edit replaces the content the model sees, not the details, so every
	// edited todo result is off the table regardless of how many edits hit it.
	const editedCalls = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "context_edit") continue;
		const result = toolResultOf(byId.get(entry.targetId));
		if (result) editedCalls.add(result.toolCallId);
	}

	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const result = toolResultOf(branch[index]);
		if (!result || editedCalls.has(result.toolCallId)) continue;
		const plan = planSnapshotOf("todo", result.details).plan;
		if (plan) return plan;
	}
	return undefined;
}

/** The tool result a message entry carries, or undefined for other entries. */
function toolResultOf(entry: SessionEntry | undefined): { toolCallId: string; details?: unknown } | undefined {
	if (!entry) return undefined;
	if (entry.type !== "message" || entry.message.role !== "toolResult") return undefined;
	const result = entry.message as ToolResultMessage;
	return { toolCallId: result.toolCallId, details: result.details };
}

/** Catalog and estimator inputs for a session that has no open runtime. */
interface SessionContextSource {
	getModel(provider: string, modelId: string): Model<string> | undefined;
	settingsManager: Pick<SettingsManager, "getCompactionSettings">;
	messageTypes: MessageTypeCodecMap;
}

/** Read a session file for GET session detail: messages, settings, plan and usage. */
export function readSessionMessages(content: string, context?: SessionContextSource): SessionDetailContent {
	const entries = parseSessionEntries(content);
	const messages: WebuiSessionMessage[] = [];
	let thinkingLevel: string | undefined;
	for (const entry of entries) {
		if (entry.type === "message") {
			const mapped = toWebuiMessage(entry.message);
			if (mapped) messages.push(mapped);
		} else if (entry.type === "custom_message" && entry.display) {
			const mapped = subagentMessageOf(
				createCustomMessage(entry.customType, entry.content, entry.display, entry.details, entry.timestamp),
			);
			if (mapped) messages.push(mapped);
		} else if (entry.type === "thinking_level_change") {
			thinkingLevel = entry.thinkingLevel;
		}
	}
	// The messages come from the whole file (the UI reads a conversation, not a
	// branch), but the totals must not, so they are summed over the branch alone.
	const branch = sessionBranchEntries(entries);
	const stats = sessionStatsFromEntries(entries, branch);
	if (stats && context) {
		// Use the canonical projection, not billed totals or every transcript line.
		// Reading history must not start modules or replace another tab's runtime.
		const projection = buildSessionProjection(branch);
		const recorded = projection.model;
		const model = recorded ? context.getModel(recorded.provider, recorded.modelId) : undefined;
		if (model && model.contextWindow > 0) {
			const { tokens } = estimateProjectedContextTokens(projection, branch, context.messageTypes);
			stats.context_usage = contextBreakdownOf(
				{ tokens, contextWindow: model.contextWindow, percent: (tokens / model.contextWindow) * 100 },
				projection.messages,
				context.settingsManager.getCompactionSettings(model),
				context.messageTypes,
			);
		}
	}
	return {
		messages,
		thinking_level: thinkingLevel,
		plan: planFromSessionEntries(entries),
		...(stats ? { stats } : {}),
		...(!stats && entries.some((entry) => entry.type === "compaction" || entry.type === "branch_summary")
			? { stats_unavailable: "compacted" }
			: {}),
	};
}

/**
 * Map an `AssistantMessage` usage block to the wire shape of one reply.
 */
function turnUsageOf(usage: Usage): WebuiTurnUsage {
	return {
		input: usage.input,
		output: usage.output,
		cache_read: usage.cacheRead,
		cache_write: usage.cacheWrite,
		cost: usage.cost.total,
		// What the request sent, which is what the window holds: fresh input plus
		// the part a cache served or was written for.
		context: usage.input + usage.cacheRead + usage.cacheWrite,
	};
}

/**
 * The transcript branch as the session manager walks it: every line is a node,
 * the last one is the leaf, and `parentId` links rebuild root-to-leaf.
 *
 * A session file is a tree (a fork or a retry appends a sibling), so walking the
 * file in order would mix branches that were never one conversation. Same shape
 * as `SessionManager.buildSessionPath`, which parses each line on its own and so
 * cannot be reused here.
 */
export function sessionBranchEntries(entries: FileEntry[]): SessionEntry[] {
	const byId = new Map<string, SessionEntry>();
	for (const entry of entries) {
		if (entry.type !== "session") byId.set(entry.id, entry);
	}
	const branch: SessionEntry[] = [];
	const seen = new Set<string>();
	const leaf = entries[entries.length - 1];
	let current = leaf ? byId.get(leaf.id) : undefined;
	while (current && !seen.has(current.id)) {
		seen.add(current.id);
		branch.push(current);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	branch.reverse();
	return branch;
}

/**
 * Session usage summed over the branch, the way `AgentSession.getSessionStats`
 * sums what it holds in memory: message usage plus the `usage` entries the agent
 * writes for work that is not a message (a title, a summary).
 *
 * `undefined` means the file cannot answer. A compaction or branch summary on
 * the branch packs the conversation it replaced into one entry that carries the
 * summarized span's usage too, while the summarized messages stay in the file as
 * that entry's ancestors, so a sum charges that span twice. The live session
 * knows which entries it no longer counts; a restored transcript does not.
 */
export function sessionStatsFromEntries(
	entries: FileEntry[],
	branch: SessionEntry[] = sessionBranchEntries(entries),
): WebuiSessionStats | undefined {
	const totals: WebuiSessionStats = { input: 0, output: 0, cache_read: 0, cache_write: 0, cost: 0 };
	const add = (usage: Usage | undefined): void => {
		// Fixtures and hand-edited transcripts carry messages without usage; a
		// missing charge is not a zero charge, so skip it instead of crashing.
		if (!usage) return;
		totals.input += usage.input;
		totals.output += usage.output;
		totals.cache_read += usage.cacheRead;
		totals.cache_write += usage.cacheWrite;
		totals.cost += usage.cost.total;
	};
	for (const entry of branch) {
		if (entry.type === "usage") {
			add(entry.usage);
			continue;
		}
		if (entry.type === "compaction" || entry.type === "branch_summary") return undefined;
		if (entry.type !== "message") continue;
		if (entry.message.role === "toolResult") {
			if (entry.message.usage) add(entry.message.usage);
			continue;
		}
		if (entry.message.role === "assistant") add(entry.message.usage);
	}
	if (totals.input + totals.output + totals.cache_read + totals.cache_write === 0) return undefined;
	return totals;
}

/** Chinese label for a system prompt section; unknown names keep their key. */
function sectionLabel(name: string): string {
	const labels: Record<string, string> = {
		preamble: "系统提示词",
		rules: "工作区规则",
		tools: "工具",
		docs: "文档",
		project_context: "记忆",
		skills: "技能",
		cwd: "工作目录",
		addendum: "附加说明",
		guidelines: "行为准则",
	};
	return labels[name] ?? name;
}

/** Distinguish neighboring sections without turning the bar into a rainbow. */
function sectionColor(name: string): string {
	const colors = ["#a78bfa", "#fbbf24", "#38bdf8", "#34d399", "#fb7185", "#f472b6"];
	let hash = 0;
	for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	return colors[hash % colors.length];
}

/** Assemble the same context bands and numbers the TUI `/context` dialog prints. */
export function contextUsageOf(session: AgentSession): WebuiSessionStats["context_usage"] {
	const usage = session.getContextUsage();
	const model = session.model;
	if (!usage || !model || !usage.contextWindow || !session.sessionManager) return undefined;

	return contextBreakdownOf(
		usage,
		session.sessionManager.buildSessionProjection().messages,
		session.settingsManager.getCompactionSettings(model),
		session.messageTypes,
	);
}

/** Shared context rows for live sessions and read-only historical projections. */
function contextBreakdownOf(
	usage: ContextUsage,
	messages: AgentMessage[],
	compaction: { enabled: boolean; reserveTokens: number },
	messageTypes: MessageTypeCodecMap,
): WebuiSessionStats["context_usage"] {
	const segments: WebuiContextSegment[] = [];
	const push = (key: string, label: string, count: number, color: string) => {
		if (count > 0) segments.push({ key, label, tokens: count, color });
	};

	// The system message in the projection carries the tagged sections the model
	// actually sees; count each by its name so rules, memory and skills stay
	// separate rows, as they do in the TUI dialog.
	const system = getCurrentSystemMessage(messages);
	if (system?.sections) {
		for (const [name, value] of Object.entries(system.sections)) {
			if (value) push(`section:${name}`, sectionLabel(name), countTextTokens(value), sectionColor(name));
		}
	}

	let tools = 0;
	let conversation = 0;
	for (const message of messages) {
		const count = estimateTokens(message, messageTypes);
		if (
			message.role === "toolResult" ||
			(message.role === "assistant" && message.content.some((block) => block.type === "toolCall"))
		) {
			tools += count;
		} else {
			conversation += count;
		}
	}
	push("tools", "工具", tools, "#fbbf24");
	push("conversation", "对话", conversation, "#22d3ee");

	let providerInput = 0;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const replyUsage = getAssistantUsage(messages[index]);
		if (!replyUsage) continue;
		providerInput = replyUsage.input + replyUsage.cacheRead + replyUsage.cacheWrite;
		break;
	}

	// When the projection and the settled usage disagree, the provider's larger
	// figure is prompt overhead the replay cannot attribute; keep it visible.
	const visible = segments.reduce((sum, s) => sum + s.tokens, 0);
	if (providerInput > visible) push("other", "其他上下文", providerInput - visible, "#a78bfa");

	const used = usage.tokens ?? providerInput;
	const reserve = Math.max(0, Math.min(compaction.reserveTokens, Math.max(0, used - visible)));
	push("reserve", "输出预留", reserve, "#6b7280");
	if (usage.contextWindow > used) push("free", "剩余空间", usage.contextWindow - used, "#6b7280");

	return {
		tokens: usage.tokens,
		context_window: usage.contextWindow,
		percent: usage.percent,
		breakdown: segments,
		message_count: messages.length,
		compact_threshold: compaction.enabled ? Math.max(0, usage.contextWindow - compaction.reserveTokens) : 0,
		provider_input: providerInput,
	};
}

/** Session billed totals plus the live context estimate for the active session. */
function sessionStatsOf(session: AgentSession): WebuiSessionStats | undefined {
	const totals = createUsageTotals();
	for (const entry of session.sessionManager.getEntries()) {
		const usage = getSessionEntryUsage(entry);
		if (usage) addUsageToTotals(totals, usage);
	}
	const contextUsage = contextUsageOf(session);
	if (totals.input + totals.output + totals.cacheRead + totals.cacheWrite === 0 && !contextUsage) return undefined;
	return {
		input: totals.input,
		output: totals.output,
		cache_read: totals.cacheRead,
		cache_write: totals.cacheWrite,
		cost: totals.cost,
		...(contextUsage ? { context_usage: contextUsage } : {}),
	};
}

function sessionMeta(info: SessionMetadata): WebuiSessionMeta & { project_hash: string } {
	return {
		id: info.id,
		name: info.name ?? info.firstMessage.slice(0, 60) ?? "",
		working_dir: info.cwd,
		created_at: info.created.getTime(),
		updated_at: info.modified.getTime(),
		message_count: info.messageCount,
		project_hash: projectHash(info.cwd || ""),
	};
}

/**
 * Thinking level for one model, or undefined when it was never set. The active
 * model answers from the live session level: the model sheet changes it through
 * `setThinkingLevel`, which writes the transcript, not the per-model setting,
 * so reading the setting would report the previous choice.
 */
export function reasoningEffortOf(
	model: { provider: string; id: string },
	sessionModel: { provider: string; id: string } | undefined,
	sessionLevel: string,
	storedLevel: (provider: string, modelId: string) => string | undefined,
): string | undefined {
	if (sessionModel && sessionModel.provider === model.provider && sessionModel.id === model.id) return sessionLevel;
	return storedLevel(model.provider, model.id);
}

/**
 * Re-apply the thinking level stored for the session's model, if it has one.
 *
 * A model switch (`setModel`, `/chat`, session restore) resolves its level from
 * the per-model setting, the global default, or the session's current level, in
 * that order, and only the first keeps a level the user picked for *this* model.
 * A picker row like `faux/beta · 低` therefore came back as the global default
 * (`off` when unset) the moment the turn switched models, so the reasoning
 * effort the sheet had just written was gone before the request was built.
 *
 * Clamped by `setThinkingLevel`, so a level the model no longer supports falls
 * back to the nearest one it does support instead of failing the turn.
 */
async function restoreStoredThinkingLevel(session: AgentSession): Promise<void> {
	const model = session.model;
	if (!model) return;
	const stored = session.settingsManager.getModelThinkingLevel(model.provider, model.id);
	if (stored && stored !== session.thinkingLevel) session.setThinkingLevel(stored);
}

/**
 * Run the webui: serve static assets plus the API bridge on a loopback port.
 * Resolves only on server error or shutdown.
 */
export async function runWebuiMode(runtime: AgentSessionRuntime, options: WebuiModeOptions): Promise<void> {
	const host = options.host ?? "127.0.0.1";
	const port = options.port;
	const token = randomBytes(24).toString("hex");
	const tokenIssuedAt = Date.now();
	let projectChange = Promise.resolve();
	type DirectoryChange = Awaited<ReturnType<typeof changeProjectDirectory>>;
	const directoryChanges = new Map<string, { path: string; result: Promise<DirectoryChange>; done: boolean }>();
	const tokenValid = () => tokenWithinTtl(Date.now(), tokenIssuedAt, options.tokenTtlMs);
	// Headless ask_user_question checks this before parking on the broker: in
	// print/RPC there is no server to answer the card.
	extraBridge.webuiServerActive = true;
	const distDir = getWebuiDistDir();
	const distExists = existsSync(join(distDir, "index.html"));

	// Each HTTP turn locks only the session it runs on.
	const runningTurns = new Map<string, TurnHolder>();
	// Retain the latest settled turn between polls and after idle eviction.
	const settledTurnRevisions = new Map<string, number>();
	const turnWaiters = new Map<() => void, string | null>();
	function notifyTurnChange(sessionId?: string): void {
		for (const [wake, watching] of turnWaiters) {
			if (sessionId === undefined || watching === sessionId) wake();
		}
	}

	// Extensions run headless in webui mode: no UI context, but a mode marker so
	// the extra module routes permission prompts through the bridge below.
	// Modules are rebound on every session replacement, and the webui's own
	// replacements (`replaceSessionCwd`, a `/chat` naming another `working_dir`)
	// run outside a module hook. Binding here is what keeps the mode marker alive
	// across a `/cd`; it is the same call switching sessions makes, so it cannot
	// start the runtime twice.
	const bindSession = async (target: AgentSessionRuntime): Promise<void> => {
		const session = target.session;
		const sessionId = session.sessionId;
		// Listen before modules can start runs and before SSE reads the settled revision.
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "agent_settled") return;
			settledTurnRevisions.set(sessionId, (settledTurnRevisions.get(sessionId) ?? 0) + 1);
			// HTTP turns wake polls when they release their lock.
			if (!runningTurns.has(sessionId)) notifyTurnChange(sessionId);
		});
		// Ask-lite can be loaded without the extra extension's shutdown hook.
		target.setBeforeSessionInvalidate(() => {
			unsubscribe();
			if (extraBridge.available) extraBridge.clearSessionPrompts(sessionId);
		});
		try {
			await session.bindModules({ mode: "webui" });
		} catch (error) {
			unsubscribe();
			throw error;
		}
	};
	await bindSession(runtime);
	const trustStore = new ProjectTrustStore(runtime.services.agentDir);
	function resolveWorkspaceTrust(
		cwd: string,
		mcpEnabled: boolean,
		modulesResult?: LoadModulesResult,
	): Promise<boolean> {
		const { agentDir, settingsManager } = runtime.services;
		return resolveProjectTrusted({
			cwd,
			agentDir,
			trustStore,
			mcpEnabled,
			trustOverride: options.projectTrustOverride,
			defaultProjectTrust: settingsManager.getDefaultProjectTrust(),
			modulesResult,
			projectTrustContext: createProjectTrustContext({ cwd, mode: "webui", settingsManager, hasUI: false }),
		});
	}

	// The hop opens cwd-bound services without replacing the launch runtime. In
	// the same workspace share its settings, so model/effort picks from the web
	// settings routes reach pooled sessions as well as the launch session.
	const servicesHop: CreateAgentSessionRuntimeFactory = async (next) => {
		const cwd = next.sessionManager.getCwd();
		const current = runtime.services;
		const sameWorkspace = cwd === current.cwd;
		const settingsManager = sameWorkspace
			? current.settingsManager
			: SettingsManager.create(cwd, next.agentDir, { projectTrusted: false });
		const mcpEnabled = isMcpModuleConfigured(current.resourceLoaderOptions, settingsManager.getGlobalSettings());
		const resolveTrustOnLoad =
			!sameWorkspace &&
			options.projectTrustOverride === undefined &&
			hasTrustRequiringProjectResources(cwd, next.agentDir, mcpEnabled);
		if (!sameWorkspace && !resolveTrustOnLoad) {
			settingsManager.setProjectTrusted(await resolveWorkspaceTrust(cwd, mcpEnabled));
		}
		const services = await createAgentSessionServices({
			cwd,
			agentDir: next.agentDir,
			modelRuntime: current.modelRuntime,
			settingsManager,
			extensionFlagValues: current.extensionFlagValues,
			resourceLoaderOptions: current.resourceLoaderOptions,
			resourceLoaderReloadOptions: resolveTrustOnLoad
				? { resolveProjectTrust: ({ modulesResult }) => resolveWorkspaceTrust(cwd, mcpEnabled, modulesResult) }
				: undefined,
		});
		const created = await createAgentSessionFromServices({
			services,
			sessionManager: next.sessionManager,
			sessionStartEvent: next.sessionStartEvent,
		});
		return { ...created, services, diagnostics: services.diagnostics };
	};
	runtime.setServicesHop(servicesHop);
	runtime.setRebindSession(() => bindSession(runtime));

	/** Open one runtime per browser session, without taking over the launch runtime. */
	async function openSessionRuntime(
		sessionManager: SessionManager,
		reason: "new" | "resume",
	): Promise<AgentSessionRuntime> {
		const id = sessionManager.getSessionId();
		let existing = sessionRuntimes.get(id);
		while (existing?.closing) {
			await existing.closing;
			existing = sessionRuntimes.get(id);
		}
		if (existing) {
			existing.lastActivity = performance.now();
			return existing.pending;
		}
		const cwd = sessionManager.getCwd();
		const pending = (async () => {
			const created = await servicesHop({
				cwd,
				agentDir: runtime.services.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason },
			});
			const opened = new AgentSessionRuntime(created.session, created.services, servicesHop, created.diagnostics);
			opened.setServicesHop(servicesHop);
			opened.setRebindSession(() => bindSession(opened));
			await bindSession(opened);
			return opened;
		})();
		// Cache the promise before awaiting it so two tabs cannot open two writers.
		const entry: SessionRuntimeEntry = {
			cwd,
			workspaceHash: projectHash(cwd),
			pending,
			lastActivity: performance.now(),
			keepAlive: false,
		};
		sessionRuntimes.set(id, entry);
		try {
			const opened = await pending;
			entry.opened = opened;
			opened.session.subscribe((event) => {
				entry.lastActivity = performance.now();
				// The shell-job registry, including completed jobs, belongs to this runtime.
				if (event.type === "tool_execution_start" && event.toolName === "bash_bg") entry.keepAlive = true;
			});
			return opened;
		} catch (error) {
			sessionRuntimes.delete(id);
			throw error;
		}
	}

	const server = createServer((req, res) => {
		void handleRequest(req, res).catch((error) => {
			if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: (error as Error).message }));
		});
	});

	// Terminal transport. A WebSocket keeps one shell alive across commands; the
	// connection carries a single masked frame holding the session key, then
	// newline-delimited JSON both ways.
	server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
		const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
		if (url.pathname !== "/terminal") {
			socket.destroy();
			return;
		}
		const reject = (status: number, message: string) => {
			socket.write(`HTTP/1.1 ${status} ${message}\r\nconnection: close\r\n\r\n`);
			socket.destroy();
		};
		// Expiry gates every credential form below, not just the Authorization
		// header; browsers normally present the token as a query parameter.
		if (!tokenValid()) {
			reject(401, "Unauthorized");
			return;
		}
		// Browsers cannot set headers on a WebSocket, so the token may also arrive
		// as the `token` query parameter (the SPA keeps it in session storage) or
		// as a subprotocol entry.
		const offered =
			req.headers.authorization && bearerTokenMatches(token, req.headers.authorization)
				? true
				: url.searchParams.get("token") === token ||
					(req.headers["sec-websocket-protocol"] ?? "")
						.split(",")
						.map((entry) => entry.trim())
						.includes(token);
		if (!offered) {
			reject(401, "Unauthorized");
			return;
		}
		const key = req.headers["sec-websocket-key"];
		if (typeof key !== "string" || req.headers["sec-websocket-version"] !== "13") {
			reject(400, "Bad Request");
			return;
		}
		const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
		socket.write(
			"HTTP/1.1 101 Switching Protocols\r\n" +
				"upgrade: websocket\r\n" +
				"connection: Upgrade\r\n" +
				`sec-websocket-accept: ${accept}\r\n\r\n`,
		);
		// The HTTP parser paused the socket before emitting `upgrade`; resume it
		// so frames start flowing into the terminal reader.
		socket.resume();

		// The terminal is live before the first frame arrives: the client sends a
		// `{ session }` frame only to pick the working directory, and dropping
		// nothing is easier than handing buffered bytes between readers.
		const terminal = new WebSocketTextReader(socket);
		void (async () => {
			const first = await terminal.next();
			let sessionKey = "";
			try {
				sessionKey = (JSON.parse(first) as { session?: string }).session ?? "";
			} catch {
				/* an empty handshake still opens the terminal */
			}
			const cwd = (sessionKey && (await sessionFiles.find(sessionKey))?.cwd) || runtime.cwd;
			if (!socket.destroyed) runTerminalSocket(socket, cwd, terminal);
		})();
	});

	// A stop during model setup waits for that setup to relinquish the lock.
	const cancelledTurnClaims = new WeakSet<TurnHolder>();
	// The turn objects behind the holders above, so a tab reopening a session can
	// attach a read-only stream to a turn it did not start. Removed at settle.
	const runningTurnObjects = new Map<string, WebuiTurn>();
	// A draft needs an id for the first /chat, but creating it must neither start
	// a runtime nor put an empty transcript in history. Both maps use the session
	// id, so a newly opened runtime is reachable before its first write.
	const sessionDrafts = new Map<string, SessionManager>();
	const sessionFiles = new SessionFileIndex();
	const sessionRuntimes = new Map<string, SessionRuntimeEntry>();
	// Prompts parked behind a running turn (`/chat` with `queue: true`). Only the
	// producer that cannot retry later asks for this; see ChatRequestBody.queue.
	const chatQueue: Array<{ sessionId: string; body: ChatRequestBody }> = [];
	const idleTimeoutMs = options.sessionIdleTimeoutMs ?? SESSION_IDLE_TIMEOUT_MS;
	const idleSweep = setInterval(
		() => {
			const cutoff = performance.now() - idleTimeoutMs;
			for (const [id, entry] of sessionRuntimes) {
				if (!entry.opened || entry.closing || entry.keepAlive || entry.lastActivity > cutoff) continue;
				const { session, services } = entry.opened;
				if (runningTurns.has(id) || !session.isIdle || session.isBashRunning || session.hasPendingBashMessages)
					continue;
				if (session.pendingMessageCount > 0) continue;
				if (session.moduleRegistry.hasActiveOperation() || chatQueue.some((queued) => queued.sessionId === id))
					continue;
				if (
					!session.sessionFile ||
					!session.sessionManager.usesDefaultSessionDir() ||
					!existsSync(session.sessionFile)
				)
					continue;
				// An extension loaded from disk can own background work outside the agent loop.
				if (services.resourceLoader.getModules().modules.some((module) => module.sourceInfo.source !== "builtin"))
					continue;
				const cards = pendingCards(id);
				if (cards.user_input || cards.permission) continue;
				const hasSubagents = readSubagentJobs(session).some((job) =>
					["queued", "blocked", "running"].includes(job.status),
				);
				if (hasSubagents) continue;
				// Keep the entry discoverable during shutdown so a new writer waits for it.
				entry.closing = entry.opened
					.dispose()
					.catch((error: unknown) => {
						console.error(`Failed to close idle WebUI session ${id}:`, error);
					})
					.finally(() => {
						if (sessionRuntimes.get(id) === entry) sessionRuntimes.delete(id);
					});
			}
		},
		Math.min(idleTimeoutMs, 60_000),
	);
	idleSweep.unref();
	server.once("close", () => clearInterval(idleSweep));
	// Browser-driven OAuth login flows (see /extra/oauth/*).
	const oauthFlows = new Map<string, OAuthFlowState>();

	/**
	 * The browser's view of one broker prompt, in the card's wire shape.
	 *
	 * `type` is the SSE event name: the same object rides `/chat/active` (where the
	 * field is inert) and a running turn's stream, so the two cannot disagree about
	 * what a question looks like.
	 */
	function userInputEvent(sessionId: string, requestId: number, questions: AskBrokerQuestion[]): PendingUserInput {
		const first = questions[0];
		return {
			type: "user_input_request",
			request_id: requestId,
			session_id: sessionId,
			header: first?.header ?? "",
			question: first?.question ?? "",
			mode: first?.mode ?? "text",
			options: first?.options ?? [],
			custom: first?.custom ?? true,
			...(questions.length > 1 ? { questions } : {}),
		};
	}

	/** Where a session's files live, for a change preview: the session's own cwd. */
	function cwdForSession(sessionId: string): string {
		if (runtime.session.sessionId === sessionId) return sessionCwdOf(runtime);
		const opened = sessionRuntimes.get(sessionId)?.opened;
		return opened ? sessionCwdOf(opened) : runtime.cwd;
	}

	/**
	 * Each pending card's change preview, computed once.
	 *
	 * `pendingCards` runs on every `/chat/active` poll, and a browser with a card
	 * on screen re-polls once a second until it is answered. Recomputing the
	 * preview there would `readFileSync` and diff the target file on every poll of
	 * every open tab while the call waits on the gate. A card's diff cannot change
	 * while it is up - the gate holds the write and the arguments are fixed - so
	 * it is computed when the prompt is emitted and dropped when the card settles.
	 */
	const cardChanges = new Map<string, ReturnType<typeof captureFileChange>>();

	function cardChange(sessionId: string, requestId: number, info: PermissionCallInfo) {
		const key = `${sessionId}\u0000${requestId}`;
		if (cardChanges.has(key)) return cardChanges.get(key);
		const change = captureFileChange(info.toolName, info.args, cwdForSession(sessionId));
		cardChanges.set(key, change);
		return change;
	}

	function permissionEvent(sessionId: string, requestId: number, info: PermissionCallInfo, explaining = false) {
		// An `edit`/`write` call shows the change it would make before the user
		// approves it: the raw arguments of a replacement list or a whole file body
		// are not something anyone can approve with confidence. Absent when the call
		// changes no single file, or its arguments no longer match the file.
		const change = isBuildComponentEnabled("plugin") ? cardChange(sessionId, requestId, info)?.preview : undefined;
		return {
			type: "permission_request",
			session_id: sessionId,
			request_id: requestId,
			tool_name: info.toolName,
			reason: info.summary,
			call_id: info.callId,
			arguments: info.args,
			...(change ? { change } : {}),
			explainable: true,
			explaining,
		};
	}

	function pendingCards(sessionId: string) {
		const prompts = extraBridge.available ? extraBridge.findSessionPrompts(sessionId) : undefined;
		const ask = prompts?.asks.pending;
		const permission = prompts?.permissions.pending;
		return {
			...(ask ? { user_input: userInputEvent(sessionId, ask.requestId, ask.questions) } : {}),
			...(permission
				? { permission: permissionEvent(sessionId, permission.requestId, permission.info, permission.explaining) }
				: {}),
		};
	}

	if (extraBridge.available) {
		const unsubscribe = extraBridge.subscribeSessionPrompts(({ sessionId, kind, event }) => {
			const turn = runningTurnObjects.get(sessionId);
			const identity = { session_id: sessionId, request_id: event.requestId };
			if (kind === "ask") {
				turn?.emitPrompt(
					event.type === "prompt"
						? userInputEvent(sessionId, event.requestId, event.questions)
						: { type: "user_input_resolved", ...identity },
				);
			} else {
				// The card is gone (answered, dismissed, cancelled): so is its preview.
				if (event.type === "resolved") cardChanges.delete(`${sessionId}\u0000${event.requestId}`);
				turn?.emitPrompt(
					event.type === "prompt"
						? permissionEvent(sessionId, event.requestId, event.info)
						: { type: event.type === "explain" ? "permission_explained" : "permission_resolved", ...identity },
				);
			}
			notifyTurnChange(sessionId);
		});
		server.once("close", unsubscribe);
	}

	function json(res: ServerResponse, status: number, body: unknown): void {
		res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
		res.end(JSON.stringify(body));
	}

	async function changeProjectDirectory(requested: string) {
		const target = requested ? resolveWorkspacePath(requested, runtime.cwd) : "";
		let status = 200;
		let message = "";
		if (!target || !(await isDirectory(target))) {
			status = 400;
			message =
				requested && !target ? `outside the workspace: ${requested}` : `not a directory: ${requested || "(empty)"}`;
		} else if (runningTurns.has(runtime.session.sessionId)) {
			status = 409;
			message = "a turn is running; stop it before switching directories";
		} else {
			try {
				await replaceSessionCwd(runtime, target);
			} catch (error) {
				status = 400;
				message = (error as Error).message;
			}
		}
		const cwd = sessionCwdOf(runtime);
		return { status, body: { success: status === 200, message, current_dir: cwd, project_hash: projectHash(cwd) } };
	}

	function authorized(req: IncomingMessage): boolean {
		return tokenValid() && bearerTokenMatches(token, req.headers.authorization);
	}

	async function serveStatic(res: ServerResponse, pathname: string): Promise<void> {
		if (!distExists) {
			res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
			res.end("webui assets are not built. Run `pnpm --filter @nanopi/webui run build` first.");
			return;
		}
		let rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
		let file = normalize(join(distDir, rel));
		if (!file.startsWith(distDir)) {
			res.writeHead(403);
			res.end();
			return;
		}
		if (!existsSync(file)) {
			// SPA fallback
			rel = "index.html";
			file = join(distDir, rel);
		}
		try {
			const data = await readFile(file);
			res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
			res.end(data);
		} catch {
			res.writeHead(404);
			res.end();
		}
	}

	/**
	 * Opt-in scratch shell for the sidebar terminal: one process per socket, plus
	 * a `read`/`write` path so WebKit browsers see output before the whole
	 * command exits. Nothing here reaches the agent transcript; the shell runs in
	 * the session's working directory with the process environment.
	 */
	function runTerminalSocket(ws: Socket, cwd: string, reader: WebSocketTextReader): void {
		let buffer = "";

		const write = (message: Record<string, unknown>) => {
			if (ws.destroyed) return;
			ws.write(encodeWebSocketText(JSON.stringify(message)));
		};

		let state: TerminalState;
		try {
			state = { cwd, session: startTerminal(cwd), running: undefined };
		} catch (error) {
			write({ type: "error", error: (error as Error).message });
			ws.end();
			return;
		}
		write({ type: "start", cwd: state.cwd, shell: state.session.shell });

		// Frames carry one JSON message each. A stray newline inside a frame is
		// tolerated so a client that batches messages still works.
		const handleFrame = (text: string) => {
			buffer += text;
			for (;;) {
				const index = buffer.indexOf("\n");
				const line = index < 0 ? buffer.trim() : buffer.slice(0, index).trim();
				buffer = index < 0 ? "" : buffer.slice(index + 1);
				if (!line) {
					if (index < 0) return;
					continue;
				}
				let message: TerminalMessage;
				try {
					message = JSON.parse(line) as TerminalMessage;
				} catch {
					if (index < 0) return;
					continue;
				}
				if (message.type === "cd") {
					const target = resolveWorkspacePath(message.path, state.cwd);
					if (target && !state.running) {
						// The executable was resolved when the socket opened.
						state.session.cwd = target;
						state.cwd = target;
						write({ type: "start", cwd: target, shell: state.session.shell });
					}
					continue;
				}
				if (message.type === "cancel") {
					state.session.cancel();
					continue;
				}
				if (message.type === "exec") {
					if (state.running) {
						write({
							type: "exit",
							id: message.id,
							code: null,
							error: "a command is already running",
						});
						continue;
					}
					state.running = message.id;
					void state.session
						.exec(message.command)
						.then((result) => {
							write({ type: "output", data: result.output });
							write({ type: "exit", id: message.id, code: result.code });
						})
						.catch((error: Error) => {
							write({ type: "exit", id: message.id, code: null, error: error.message });
						})
						.finally(() => {
							state.running = undefined;
						});
				}
			}
		};

		void (async () => {
			for (;;) {
				const frame = await reader.next();
				// The close frame decodes to NUL; anything else is protocol text.
				if (frame.startsWith("\u0000")) return;
				handleFrame(frame);
			}
		})();

		const dispose = () => {
			state.session.kill();
		};
		ws.on("close", dispose);
		ws.on("error", dispose);
	}

	async function listAllSessions(): Promise<(WebuiSessionMeta & { project_hash: string })[]> {
		const infos = await SessionManager.listAllMetadata();
		return infos.map(sessionMeta);
	}

	/** Fetch display fields only for the matched transcript. */
	async function findSessionMetadata(id: string): Promise<SessionMetadata | undefined> {
		const located = await sessionFiles.find(id);
		if (!located) return undefined;
		const info = await SessionManager.readMetadata(located.path);
		return info?.id === located.id ? info : undefined;
	}

	function currentSession(): AgentSession {
		return runtime.session;
	}

	/**
	 * Start one `/chat` turn on `target`. The run is independent of any HTTP
	 * response: a turn nobody is attached to (a job reporting in, a queued prompt)
	 * still runs, and a browser that reconnects picks it up from the next round on.
	 * `attach` is what turns the run into an SSE stream; it can be called once per
	 * request.
	 *
	 * The turn owns the session lock (`runningTurns`) from here until it settles, so
	 * a second `/chat` on the same session is refused while a turn on another
	 * session runs normally.
	 */
	function beginTurn(target: AgentSessionRuntime, body: ChatRequestBody, holder: TurnHolder): WebuiTurn {
		const session = target.session;
		const startedAt = Date.now();
		const state = {
			ended: false,
			// Set once the turn is over, so a request closing afterwards (the normal
			// end of a stream) does not abort the run like a real disconnect does.
			finished: false,
		};
		const subscribers = new Set<(event: SseEvent) => void>();
		const emit = (event: SseEvent) => {
			for (const send of subscribers) send(event);
		};
		const stats = { toolCalls: 0, rounds: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
		// A subagent job outlives the tool call that spawned it, and its report is a
		// custom message that starts its own run. Both need a place in the browser:
		// the widget channel is the only producer of that state, so subscribe to it
		// here and forward snapshots as `subagent` events on this session's stream.
		let currentSubagents = new Map<string, WebuiSubagentJob>();
		let subagentSnapshotSent = false;
		const sendSubagents = () => {
			emit({ type: "subagents", jobs: [...currentSubagents.values()] });
		};
		// The final assistant message decides the turn outcome; keep its stop
		// reason and provider error so `done` carries them.
		let lastStopReason: string | undefined;
		let lastErrorMessage: string | undefined;
		let lastErrorCode: number | undefined;
		let endTurn: () => void = () => undefined;
		const cleared = new Promise<void>((resolve) => {
			endTurn = resolve;
		});

		const onEvent = (event: AgentSessionEvent) => {
			switch (event.type) {
				case "turn_start":
					stats.rounds++;
					break;
				case "message_update": {
					const streamEvent = event.assistantMessageEvent as AssistantMessageEvent;
					if (streamEvent.type === "text_delta") {
						emit({ type: "text", content: streamEvent.delta });
					} else if (streamEvent.type === "thinking_delta") {
						emit({ type: "reasoning", content: streamEvent.delta });
					}
					break;
				}
				case "message_end": {
					const message = event.message;
					if (message.role === "assistant") {
						const assistant = message as Extract<Message, { role: "assistant" }>;
						const usage = assistant.usage;
						if (usage) {
							stats.promptTokens += usage.input;
							stats.completionTokens += usage.output;
							stats.cachedTokens += usage.cacheRead;
						}
						// A failed model response keeps its stream open in the
						// session; surface the provider error right away so the UI
						// never sits on "thinking" while the runtime retries.
						lastStopReason = assistant.stopReason;
						if (assistant.stopReason === "error") {
							const detail = describeProviderError(assistant.errorMessage);
							lastErrorMessage = detail.message;
							lastErrorCode = detail.code;
							emit({ type: "error", message: detail.message, code: detail.code, retrying: true });
						} else {
							lastErrorMessage = undefined;
							lastErrorCode = undefined;
						}
					}
					const report = subagentMessageOf(message);
					if (report) emit({ type: "subagent_report", message: report });
					break;
				}
				case "tool_execution_start":
					emit({
						type: "tool_start",
						id: event.toolCallId,
						name: event.toolName,
						arguments: event.args,
					});
					break;
				case "tool_execution_update": {
					const partial = event.partialResult as { content?: unknown } | undefined;
					const output =
						partial && Array.isArray(partial.content)
							? partial.content
									.filter((part) => (part as { type?: string }).type === "text")
									.map((part) => (part as { text?: string }).text ?? "")
									.join("")
							: "";
					emit({ type: "tool_output", id: event.toolCallId, output });
					emit({ type: "tool_progress", id: event.toolCallId, progress: "" });
					break;
				}
				case "tool_execution_end": {
					stats.toolCalls++;
					const output =
						typeof event.result?.content === "object" && Array.isArray(event.result?.content)
							? (event.result.content as Array<{ type: string; text?: string }>)
									.filter((part) => part.type === "text")
									.map((part) => part.text ?? "")
									.join("\n")
							: ((event.result?.content as unknown as string) ?? "");
					emit({
						type: "tool_result",
						id: event.toolCallId,
						name: event.toolName,
						output: String(output),
						success: !event.isError,
						duration_ms: event.durationMs ?? 0,
						...planSnapshotOf(event.toolName, event.result?.details),
					});
					break;
				}
				case "compaction_start":
					emit({ type: "warning", message: "compacting context…" });
					break;
				case "auto_retry_start":
					emit({
						type: "retry",
						attempt: event.attempt,
						max_attempts: event.maxAttempts,
						delay_ms: event.delayMs,
						message: describeProviderError(event.errorMessage).message,
					});
					break;
				case "auto_retry_end":
					if (!event.success) {
						const detail = describeProviderError(event.finalError);
						emit({ type: "error", message: detail.message, code: detail.code, retrying: false });
					}
					break;
				case "agent_settled": {
					if (state.ended) return;
					state.ended = true;
					const revision = settledTurnRevisions.get(session.sessionId);
					sendSubagents();
					if (event.aborted) {
						emit({ type: "stopped", settled_turn_revision: revision });
					} else {
						emit({
							type: "done",
							tokens: null,
							tool_calls: null,
							session_id: session.sessionId,
							settled_turn_revision: revision,
							stop_reason: lastStopReason ?? undefined,
							message: lastErrorMessage ?? undefined,
							code: lastErrorCode ?? undefined,
							stats: {
								duration_ms: Date.now() - startedAt,
								rounds: stats.rounds,
								tool_calls: stats.toolCalls,
								prompt_tokens: stats.promptTokens,
								completion_tokens: stats.completionTokens,
								cached_tokens: stats.cachedTokens,
							},
						});
					}
					break;
				}
				default:
					break;
			}
		};

		const eventUnsubscribe = session.subscribe(onEvent);
		// A webui module has a UI context (for permission prompts), so the subagent
		// widget channel is live. Only report jobs that belong to this session; the
		// module registry is shared per runtime, which owns one session at a time.
		const unsubscribeSubagents = session.moduleRegistry
			.getUIContext()
			.channel(SUBAGENT_VIEW_CHANNEL)
			.subscribe((content) => {
				if (!content) {
					currentSubagents = new Map();
				} else {
					currentSubagents = new Map(content.jobs.map((job) => [job.id, subagentJobOf(job)]));
				}
				if (subagentSnapshotSent) sendSubagents();
			});
		const detachAll = () => {
			eventUnsubscribe();
			unsubscribeSubagents();
		};
		const finish = () => {
			if (state.finished) return;
			state.finished = true;
			// The turn cost in `done` is not the next request's context size. Send the
			// owning runtime's settled totals before closing; no transcript read is needed.
			if (state.ended && subscribers.size > 0) {
				try {
					emit({ type: "session_usage", stats: sessionStatsOf(session) });
				} catch {
					// Unavailable stats must not prevent the turn from releasing its lock.
				}
			}
			detachAll();
			const released = releaseTurn(holder);
			endTurn();
			if (released) void releaseQueuedTurn(holder.session_id);
		};

		const images: ImageContent[] | undefined = body.images?.map((image) => ({
			type: "image",
			data: image.data,
			mimeType: image.media_type,
		}));

		void session
			.prompt(body.message ?? "", {
				...(images?.length ? { images } : {}),
				source: "webui",
			})
			.catch((error: Error) => {
				emit({ type: "error", message: error.message });
			})
			.finally(() => {
				// agent_settled may fire before or after prompt() resolves; cover both.
				finish();
			});

		const attachEvents = (send: (event: SseEvent) => void): (() => void) => {
			subscribers.add(send);
			return () => subscribers.delete(send);
		};

		const turn: WebuiTurn = {
			sessionId: session.sessionId,
			turnId: holder.turn_id,
			emitPrompt: emit,
			attach(req, res) {
				// The SSE head is written with the first event: a queued turn may wait,
				// and an open response with no body reads as a hang to the browser.
				let opened = false;
				const send = (event: SseEvent) => {
					if (res.writableEnded) return;
					if (!opened) {
						opened = true;
						res.writeHead(200, {
							"content-type": "text/event-stream; charset=utf-8",
							"cache-control": "no-cache",
							connection: "keep-alive",
						});
					}
					res.write(`data: ${JSON.stringify(event)}\n\n`);
				};
				const model = session.model ?? ({ provider: "", id: "" } as Model<any>);
				send({
					type: "runtime_info",
					provider: modelKey(model).replace(/^\//, ""),
					model: model.id,
				});
				send({ type: "session_assigned", session_id: session.sessionId });
				for (const card of Object.values(pendingCards(session.sessionId))) send(card);
				send({ type: "subagents", jobs: [...currentSubagents.values()] });
				subagentSnapshotSent = true;
				const unsubscribe = attachEvents(send);
				void cleared.then(() => {
					unsubscribe();
					if (!res.writableEnded) res.end();
				});
				// Only a client that leaves mid-turn aborts the run, and only for a turn
				// this request started: a background turn belongs to whoever started it.
				req.on("close", () => {
					if (state.finished) {
						unsubscribe();
						return;
					}
					void session.abort().finally(() => {
						finish();
						unsubscribe();
						if (!res.writableEnded) res.end();
					});
				});
			},
			follow(req, res) {
				// A second tab reopening a running session has no stream of its own: it
				// reads the transcript once and then follows this turn's events. Unlike
				// `attach`, closing this response never aborts the run - the tab that
				// started the turn owns it.
				let opened = false;
				const send = (event: SseEvent) => {
					if (res.writableEnded) return;
					if (!opened) {
						opened = true;
						res.writeHead(200, {
							"content-type": "text/event-stream; charset=utf-8",
							"cache-control": "no-cache",
							connection: "keep-alive",
						});
					}
					res.write(`data: ${JSON.stringify(event)}\n\n`);
				};
				const model = session.model ?? ({ provider: "", id: "" } as Model<any>);
				send({ type: "runtime_info", provider: modelKey(model).replace(/^\//, ""), model: model.id });
				send({ type: "session_assigned", session_id: session.sessionId });
				for (const card of Object.values(pendingCards(session.sessionId))) send(card);
				send({ type: "subagents", jobs: [...currentSubagents.values()] });
				subagentSnapshotSent = true;
				const unsubscribe = attachEvents(send);
				const finishFollow = () => {
					unsubscribe();
					if (!res.writableEnded) res.end();
				};
				void cleared.then(finishFollow);
				req.on("close", finishFollow);
			},
			runDetached() {
				// Kept for callers that hand a turn to no reader. `finish()` already
				// releases the queue for every turn, attached or not.
			},
		};
		return turn;
	}

	/**
	 * Start the next queued prompt, if any. A queued prompt waits for the turn on
	 * *its* session, not for any turn anywhere: prompts parked behind session A must
	 * not be held up by a turn that is running in session B.
	 *
	 * The queued prompt has nobody attached: its reporter already got its answer, and
	 * the turn it starts writes into the transcript, which is where the user reads it.
	 */
	async function releaseQueuedTurn(sessionId?: string): Promise<void> {
		const index = chatQueue.findIndex(
			(entry) => (sessionId === undefined || entry.sessionId === sessionId) && !runningTurns.has(entry.sessionId),
		);
		if (index === -1) return;
		const [next] = chatQueue.splice(index, 1);
		if (!next) return;
		const holder = claimTurn(next.sessionId, next.body);
		try {
			await startTurnFor(holder, next.body);
		} catch {
			// startTurnFor already released the claimed turn.
		}
		// A later queued prompt stays in chatQueue until this turn settles, so it
		// cannot start a second run on the same session while this one is loading.
		await releaseQueuedTurn(holder.session_id);
	}

	/** Resolve the launch session, a reserved first turn, or a saved session. */
	async function runtimeFor(id: string): Promise<AgentSessionRuntime | undefined> {
		if (id === runtime.session.sessionId) return runtime;
		const existing = await cachedRuntimeFor(id);
		if (existing) return existing;
		const draft = sessionDrafts.get(id);
		if (draft) {
			const opened = await openSessionRuntime(draft, "new");
			sessionDrafts.delete(id);
			return opened;
		}
		const info = await sessionFiles.find(id);
		if (!info) return undefined;
		if (info.id === runtime.session.sessionId) return runtime;
		return (await cachedRuntimeFor(info.id)) ?? openSessionRuntime(SessionManager.open(info.path), "resume");
	}

	async function cachedRuntimeFor(id: string): Promise<AgentSessionRuntime | undefined> {
		let entry = sessionRuntimes.get(id);
		while (entry?.closing) {
			await entry.closing;
			entry = sessionRuntimes.get(id);
		}
		if (!entry) return undefined;
		entry.lastActivity = performance.now();
		return entry.pending;
	}

	/**
	 * Apply the per-request model and run mode to the runtime the turn will use.
	 * Split out of the request handler so a queued prompt gets the same treatment
	 * when it finally starts.
	 */
	async function applyTurnSettings(target: AgentSessionRuntime, body: ChatRequestBody): Promise<void> {
		// Apply the requested model before the turn. Model ids may contain
		// slashes, so match the composite key against the catalog instead of
		// splitting the string. Switching persists to the shared default so
		// the CLI and webui agree (single source of truth).
		if (body.provider) {
			const model = (await modelCatalog()).find((candidate) => modelKey(candidate) === body.provider);
			if (model) {
				await target.session.setModel(model, { persist: true });
				// `setModel` only applies the per-model level when this provider has
				// one stored; otherwise it falls back to the global default and
				// overwrites the level this model's sheet wrote earlier (with "off"
				// when there is no default). The picker the user just closed asked
				// for a model *and* a level, so the stored level wins here.
				await restoreStoredThinkingLevel(target.session);
			}
		}
		// Apply the requested mode before the turn, next to the model switch: the
		// mode decides the tool set the turn runs with. An invalid value is
		// ignored rather than failing the turn, which already has a user prompt in it.
		if (body.approval_mode) extraBridge.setMode(body.approval_mode);
	}

	/**
	 * Every model the catalog knows, for matching the `provider` a `/chat` names.
	 *
	 * This is the shared `modelRuntime` behind every runtime, but which models
	 * count as *active* depends on the session, so the lookup walks the process's
	 * own list plus its current model the same way `/models` does.
	 */
	async function modelCatalog(): Promise<Model<any>[]> {
		const models: Model<any>[] = [];
		mergeModelLists(models, runtime.services.modelRuntime.getAvailableSnapshot());
		mergeModelLists(models, runtime.services.modelRuntime.getModels());
		const current = runtime.session.model;
		if (current) mergeModelLists(models, [current]);
		return models;
	}

	/** Start a turn on an already-resolved runtime and session id. */
	function startTurnOn(target: AgentSessionRuntime, holder: TurnHolder, body: ChatRequestBody): WebuiTurn {
		const entry = sessionRuntimes.get(holder.session_id);
		// Slash commands may keep their own in-memory state (for example /btw).
		if (entry && body.message?.startsWith("/")) entry.keepAlive = true;
		const turn = beginTurn(target, body, holder);
		runningTurnObjects.set(holder.session_id, turn);
		return turn;
	}

	/**
	 * Claim the lock before the first await. A queued prompt has to load its runtime
	 * and apply its model settings; a new `/chat` arriving in that gap must see the
	 * turn as busy and queue behind it instead of starting and stealing the lock.
	 */
	function claimTurn(key: string, body: ChatRequestBody): TurnHolder {
		const holder: TurnHolder = {
			turn_id: body.request_id ?? randomBytes(8).toString("hex"),
			session_id: key,
			started_at: Date.now(),
		};
		runningTurns.set(key, holder);
		notifyTurnChange();
		return holder;
	}

	function releaseTurn(holder: TurnHolder): boolean {
		const key = holder.session_id;
		if (runningTurns.get(key) !== holder) return false;
		runningTurns.delete(key);
		runningTurnObjects.delete(key);
		notifyTurnChange();
		return true;
	}

	/** Run a queued prompt on the session it was queued for, under the lock taken by the producer. */
	async function startTurnFor(holder: TurnHolder, body: ChatRequestBody): Promise<void> {
		let started = false;
		try {
			const target = await runtimeFor(holder.session_id);
			if (!target || cancelledTurnClaims.has(holder)) return;
			const canonicalId = target.session.sessionId;
			if (canonicalId !== holder.session_id) {
				if (runningTurns.has(canonicalId)) {
					chatQueue.push({ sessionId: canonicalId, body });
					return;
				}
				runningTurns.delete(holder.session_id);
				holder.session_id = canonicalId;
				runningTurns.set(canonicalId, holder);
				notifyTurnChange();
			}
			await applyTurnSettings(target, body);
			if (cancelledTurnClaims.has(holder)) return;
			startTurnOn(target, holder, body);
			started = true;
		} finally {
			if (!started) releaseTurn(holder);
		}
	}

	/** Stop lookup must not depend on the first user message having flushed to disk. */
	async function runtimeForRunningTurn(sessionId: string): Promise<AgentSessionRuntime | undefined> {
		if (sessionId === runtime.session.sessionId) return runtime;
		return sessionRuntimes.get(sessionId)?.pending.catch(() => undefined);
	}

	async function stopTurn(holder: TurnHolder): Promise<boolean> {
		const id = holder.session_id;
		if (runningTurns.get(id) !== holder) return false;
		if (!runningTurnObjects.has(id)) {
			cancelledTurnClaims.add(holder);
			return true;
		}
		const target = await runtimeForRunningTurn(id);
		if (!target || runningTurns.get(id) !== holder) return false;
		await target.session.abort();
		if (releaseTurn(holder)) void releaseQueuedTurn(id);
		return true;
	}

	/** Whether two session ids name the same session, allowing the short id a tab keeps. */
	function sameSessionId(known: string, wanted: string): boolean {
		return known === wanted || known.startsWith(wanted);
	}

	async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		if (!chunks.length) return {};
		try {
			return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
		} catch {
			return {};
		}
	}

	async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
		const path = url.pathname;

		// Health and static assets are unauthenticated; the SPA shows its own auth
		// notice when API calls get 401.
		if (path === "/health") {
			json(res, 200, { ok: true, version: APP_VERSION });
			return;
		}
		if (
			!/^\/(api|chat|sessions|projects|project|config|models|skills|fs|cd|command|completions|ide|approval_mode|mode|mcp|providers|provider-accounts|extra)\b/.test(
				path,
			)
		) {
			if (req.method === "GET" || req.method === "HEAD") {
				await serveStatic(res, path);
				return;
			}
		}

		if (!authorized(req)) {
			json(res, 401, { error: "unauthorized", code: "unauthorized" });
			return;
		}

		try {
			await handleApi(req, res, url, path);
		} catch (error) {
			json(res, 500, { error: (error as Error).message });
		}
	}

	async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL, path: string): Promise<void> {
		const session = currentSession();
		const services = runtime.services;

		/**
		 * Providers known to authenticate, from stored credentials, the
		 * environment, or a models.json key. A provider missing here (a models.json
		 * entry with no key, say) keeps its models in the catalog but cannot run
		 * them, which is what `available: false` reports.
		 */
		function authenticatedProviders(): ReadonlySet<string> {
			return new Set(services.modelRuntime.getAvailableSnapshot().map((model) => model.provider));
		}

		/**
		 * Chat models to expose in the picker: the availability snapshot, the
		 * active session model, and the configured catalog, narrowed to the CLI's
		 * allowlist.
		 *
		 * Catalog rows whose provider failed the auth check are dropped. A built-in
		 * provider ships its whole packaged snapshot (alibaba-cn alone is dozens of
		 * ids) and listing it greyed out turns a picker into a browse of models the
		 * user cannot run; `available: false` still reaches the client for the rows
		 * that survive, so the wire format is unchanged. A provider without a
		 * declared auth method can still resolve a credential, so it keeps its rows
		 * once the availability snapshot reports one.
		 */
		async function chatModels(refresh = false): Promise<Model<any>[]> {
			const authenticated = authenticatedProviders();
			const models: Model<any>[] = [];
			if (refresh) {
				try {
					mergeModelLists(models, await services.modelRuntime.getAvailable());
				} catch {
					// Availability pass failed; the snapshot and catalog still serve.
				}
			}
			mergeModelLists(models, services.modelRuntime.getAvailableSnapshot());
			mergeModelLists(models, [session.model]);
			mergeModelLists(models, dropUnauthenticated(services.modelRuntime.getModels(), authenticated));
			return modelsWithinAllowlist(models, services.settingsManager.getEnabledModels(), session.model);
		}

		/** The catalog `chatModels` starts from, before the settings allowlist narrows it. */
		async function catalogModels(): Promise<Model<any>[]> {
			const models: Model<any>[] = [];
			mergeModelLists(models, services.modelRuntime.getAvailableSnapshot());
			mergeModelLists(models, [session.model]);
			mergeModelLists(models, services.modelRuntime.getModels());
			return models;
		}

		/**
		 * The model object the picker keys on. A catalog refresh replaces model
		 * objects, so the active model's entry can lose its `compat`/thinking
		 * map; the session's own object stays authoritative.
		 */
		function resolveModel(models: Model<any>[], key: string): Model<any> | undefined {
			const current = session.model;
			if (current && key === modelKey(current)) return current;
			return models.find((candidate) => modelKey(candidate) === key);
		}

		// --- Models ---
		if (path === "/models" && req.method === "GET") {
			const models = await chatModels(true);
			const defaultKey = defaultModelKey();
			json(res, 200, modelInfos(models, defaultKey));
			return;
		}
		// Reasoning effort for one model. The model sheet writes here; the value
		// is stored as the per-model setting so a switch away and back keeps the
		// choice, and applied to the session when that model is the active one.
		if (path === "/models/reasoning-effort" && req.method === "POST") {
			const body = await readBody(req);
			const key = typeof body.provider === "string" ? body.provider : "";
			// The catalog, not the allowlisted picker list: a model hidden by
			// `enabledModels` still keeps its level for when it comes back.
			const model = resolveModel(await chatModels(), key) ?? resolveModel(await catalogModels(), key);
			if (!model) {
				json(res, 404, { error: `unknown model ${key}` });
				return;
			}
			const requested = typeof body.reasoning_effort === "string" ? body.reasoning_effort : "";
			const levels = getSupportedThinkingLevels(model);
			const isCurrent = session.model?.provider === model.provider && session.model?.id === model.id;
			const settings = session.settingsManager;
			if (settings.getProjectSettings().modelThinkingLevels?.[key] !== undefined) {
				json(res, 409, { error: "This workspace sets the reasoning level in .nanopi/settings.json." });
				return;
			}
			if (body.clear_reasoning_effort === true) {
				settings.removeModelThinkingLevel(model.provider, model.id);
				if (isCurrent) session.setThinkingLevel(settings.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL);
				json(res, 200, { provider: key, reasoning_effort: isCurrent ? session.thinkingLevel : null });
				return;
			}
			const level = levels.find((candidate) => candidate === requested);
			if (level === undefined) {
				json(res, 400, { error: "This model does not support the requested reasoning level." });
				return;
			}
			settings.setModelThinkingLevel(model.provider, model.id, level);
			if (isCurrent) session.setThinkingLevel(level);
			json(res, 200, { provider: key, reasoning_effort: level });
			return;
		}

		/**
		 * Thinking level the next turn will use for `model`: the stored per-model
		 * setting, else the session level already meant for it. A switch keeps the
		 * target model's last stored level (`restoreStoredThinkingLevel` on
		 * `/chat`), so the sheet never reads back the global default it did not
		 * pick.
		 */
		function effortFor(model: Model<any>): string | undefined {
			const stored = session.settingsManager.getModelThinkingLevel(model.provider, model.id);
			if (stored) return stored;
			return reasoningEffortOf(model, session.model, session.thinkingLevel, () => undefined);
		}

		/**
		 * Wire shape for one model. `effort_levels` lists the supported non-off levels, and
		 * `reasoning_effort` is whatever the next turn will send: the live
		 * session level for the active model, the stored setting for the rest, and
		 * null when nothing was picked yet. `available` marks the models the CLI
		 * would also list; the rest are catalog rows without credentials.
		 */
		function modelInfos(models: Model<any>[], defaultKey: string): WebuiModelInfo[] {
			const current = session.model;
			const authenticated = authenticatedProviders();
			const custom = new Set(services.modelRuntime.getConfigProviderIds());
			return models.map((model) => {
				const key = modelKey(model);
				const supported = getSupportedThinkingLevels(model);
				const levels = supported.filter((level) => level !== "off");
				const effective = effortFor(model);
				const active = current?.provider === model.provider && current?.id === model.id;
				return {
					provider: key,
					model: model.id,
					provider_type: model.provider,
					is_default: defaultKey ? key === defaultKey : current ? active : false,
					supports_image: model.input.includes("image"),
					effort_applicable: levels.length > 0,
					reasoning_effort: effective ?? (levels.length > 0 ? null : "off"),
					reasoning_effort_override: session.settingsManager.getModelThinkingLevel(model.provider, model.id),
					effort_allows_off: supported.includes("off"),
					effort_levels: levels,
					available: active || authenticated.has(model.provider),
					is_custom: custom.has(model.provider),
					context_window: model.contextWindow > 0 ? model.contextWindow : undefined,
				};
			});
		}

		/** Settings-configured default model key ("provider/id"), the single source of truth shared with the CLI. */
		function defaultModelKey(): string {
			const provider = runtime.services.settingsManager.getDefaultProvider();
			const modelId = runtime.services.settingsManager.getDefaultModel();
			if (!provider) return "";
			return modelId ? `${provider}/${modelId}` : provider;
		}

		// Browser-login cards for the settings page; listOAuthProviderInfos owns
		// the OpenAI group rule and the credential-state lookup.
		const oauthProviderInfos = () => listOAuthProviderInfos(services.modelRuntime);

		/** The /config payload: model defaults plus the provider-account catalog. */
		async function configPayload(): Promise<Record<string, unknown>> {
			const current = session.model;
			return {
				path: "",
				default_provider: defaultModelKey() || (current ? modelKey(current) : ""),
				providers: [],
				provider_accounts: await listAccounts(providerAccountsPath()),
				provider_presets: PROVIDER_PRESETS,
				provider_protocols: PROVIDER_PROTOCOLS,
				oauth_providers: await oauthProviderInfos(),
				// The `/models` allowlist the CLI applies. The settings page marks
				// the rows outside it instead of implying they reach the picker.
				enabled_models: services.settingsManager.getEnabledModels() ?? [],
			};
		}

		/** String field from a JSON body. */
		function str(value: unknown): string | undefined {
			return typeof value === "string" ? value : undefined;
		}

		/** Model bodies from a JSON body (NewModelInput[]). */
		function modelInputs(value: unknown): Array<Record<string, unknown>> {
			return Array.isArray(value) && value.every((item) => typeof item === "object" && item !== null)
				? (value as Array<Record<string, unknown>>)
				: [];
		}

		async function refreshModels(): Promise<void> {
			await services.modelRuntime.refresh({ allowNetwork: false });
		}

		// --- Config ---
		if (path === "/config" && req.method === "GET") {
			json(res, 200, await configPayload());
			return;
		}
		if (path === "/config/reload" && req.method === "POST") {
			json(res, 200, {});
			return;
		}

		// --- Project state ---
		// The session's cwd, not the process's: they differ after `/cd` or after a
		// `/chat` that named a `working_dir`, and the SPA keys its session list off
		// this hash.
		if (path === "/project" && req.method === "GET") {
			await projectChange;
			json(res, 200, {
				working_dir: sessionCwdOf(runtime),
				project_hash: projectHash(sessionCwdOf(runtime)),
			});
			return;
		}
		if (path === "/projects" && req.method === "GET") {
			const sessions = await listAllSessions();
			const byHash = new Map<string, { working_dir: string; sessions: typeof sessions }>();
			for (const item of sessions) {
				const bucket = byHash.get(item.project_hash) ?? { working_dir: item.working_dir, sessions: [] };
				bucket.sessions.push(item);
				byHash.set(item.project_hash, bucket);
			}
			const projects = Array.from(byHash.entries()).map(([hash, bucket]) => ({
				hash,
				name: basename(bucket.working_dir) || bucket.working_dir,
				working_dir: bucket.working_dir,
				session_count: bucket.sessions.length,
				created_at: Math.min(...bucket.sessions.map((s) => s.created_at)),
				last_updated: Math.max(...bucket.sessions.map((s) => s.updated_at)),
			}));
			json(res, 200, projects);
			return;
		}

		// --- Sessions ---
		if (path === "/sessions" && req.method === "GET") {
			json(res, 200, await listAllSessions());
			return;
		}
		if (path === "/sessions" && req.method === "POST") {
			await projectChange;
			const cwd = sessionCwdOf(runtime);
			const current = session.sessionManager;
			const draft = current.isPersisted()
				? SessionManager.create(cwd, current.getCustomSessionDir())
				: SessionManager.inMemory(cwd);
			const id = draft.getSessionId();
			if (sessionDrafts.size >= MAX_SESSION_DRAFTS) {
				const oldest = sessionDrafts.keys().next().value;
				if (oldest !== undefined) sessionDrafts.delete(oldest);
			}
			sessionDrafts.set(id, draft);
			json(res, 200, { id, name: "", working_dir: cwd, project_hash: projectHash(cwd), created_at: Date.now() });
			return;
		}
		if (path === "/sessions/search" && req.method === "GET") {
			const q = (url.searchParams.get("q") ?? "").toLowerCase();
			const all = await listAllSessions();
			json(
				res,
				200,
				all.filter((item) => item.name.toLowerCase().includes(q) || item.id.toLowerCase().includes(q)),
			);
			return;
		}
		if (path.startsWith("/sessions/resolve/") && req.method === "GET") {
			const id = decodeURIComponent(path.slice("/sessions/resolve/".length));
			const found = await findSessionMetadata(id);
			json(res, 200, found ? sessionMeta(found) : null);
			return;
		}

		// --- Per-project session routes ---
		const projectMatch = /^\/projects\/([^/]+)\/sessions(?:\/([^/]+)(?:\/(rename))?)?$/.exec(path);
		if (projectMatch) {
			const [, hash, sessionId, action] = projectMatch;
			if (!sessionId && req.method === "GET") {
				const all = await listAllSessions();
				json(
					res,
					200,
					all.filter((item) => item.project_hash === hash),
				);
				return;
			}
			if (sessionId && !action && req.method === "GET") {
				const info = await findSessionMetadata(sessionId);
				if (!info) {
					json(res, 404, { error: "session not found" });
					return;
				}
				// A turn settling during the file read stays eligible for the next refresh.
				const settledTurnRevision = settledTurnRevisions.get(info.id);
				const content = await readFile(info.path, "utf8");
				const liveSession =
					runtime.session.sessionId === info.id ? runtime.session : (await cachedRuntimeFor(info.id))?.session;
				const detail = readSessionMessages(
					content,
					liveSession
						? undefined
						: {
								getModel: (provider, modelId) => services.modelRuntime.getModel(provider, modelId),
								settingsManager: SettingsManager.create(info.cwd, services.agentDir),
								messageTypes: session.messageTypes,
							},
				);
				const { messages, thinking_level, plan } = detail;
				// The transcript records the thinking level per session; resuming this
				// session (the open one included) restores it, so the picker reports
				// the level the next turn will actually use.
				const level = liveSession?.thinkingLevel ?? thinking_level;
				// The open session knows what it actually billed, the summarized branches
				// included; a transcript that cannot answer reports why instead.
				const stats = liveSession ? sessionStatsOf(liveSession) : detail.stats;
				json(res, 200, {
					id: info.id,
					name: info.name ?? "",
					working_dir: info.cwd,
					created_at: info.created.getTime(),
					updated_at: info.modified.getTime(),
					message_count: info.messageCount,
					...(settledTurnRevision === undefined ? {} : { settled_turn_revision: settledTurnRevision }),
					thinking_level: level,
					messages,
					...(stats ? { stats } : {}),
					...(!stats && detail.stats_unavailable ? { stats_unavailable: detail.stats_unavailable } : {}),
					// The plan lives in tool details the messages above drop, so a
					// reloaded session would otherwise show no plan until the next todo
					// call; the transcript is the only record of it.
					...(plan ? { plan } : {}),
				});
				return;
			}
			if (sessionId && action === "rename" && req.method === "PATCH") {
				const body = await readBody(req);
				const name = typeof body.name === "string" ? body.name : "";
				const current = runtime.session;
				if (current.sessionId === sessionId && projectHash(current.sessionManager.getCwd()) === hash) {
					current.setSessionName(name);
				} else {
					const info = await sessionFiles.find(sessionId);
					if (!info || projectHash(info.cwd) !== hash) {
						json(res, 404, { error: "session not found in this project" });
						return;
					}
					// Append on the live writer when there is one; a second manager
					// would append from a different leaf while that turn persists.
					const opened = info.id === runtime.session.sessionId ? runtime : await cachedRuntimeFor(info.id);
					if (opened) opened.session.setSessionName(name);
					else SessionManager.open(info.path).appendSessionInfo(name);
				}
				json(res, 200, {});
				return;
			}
			if (sessionId && !action && req.method === "DELETE") {
				const info = await sessionFiles.find(sessionId);
				if (!info) {
					json(res, 404, { error: "session not found" });
					return;
				}
				// Only the session being deleted has to be idle. Its turn runs on its own
				// runtime, so another tab's turn elsewhere neither blocks the delete nor
				// gets deleted underneath itself.
				if (runningTurns.has(info.id)) {
					json(res, 409, { error: "a turn is running in this session; stop it before deleting" });
					return;
				}
				if (info.id === runtime.session.sessionId) {
					await runtime.newSession();
				} else {
					const opened = await cachedRuntimeFor(info.id);
					await opened?.dispose();
				}
				await rm(info.path, { force: true });
				sessionRuntimes.delete(info.id);
				settledTurnRevisions.delete(info.id);
				json(res, 200, {});
				return;
			}
		}

		// --- Chat (default transport) ---
		if (path === "/chat" && req.method === "POST") {
			const body = await readBody(req);
			const chatBody: ChatRequestBody = {
				message: typeof body.message === "string" ? body.message : "",
				approval_mode: typeof body.approval_mode === "string" ? body.approval_mode : undefined,
				session_id: typeof body.session_id === "string" ? body.session_id : undefined,
				request_id: typeof body.request_id === "string" ? body.request_id : undefined,
				provider: typeof body.provider === "string" ? body.provider : undefined,
				images: undefined,
			};
			if (Array.isArray(body.images)) {
				chatBody.images = body.images as { media_type: string; data: string }[];
			}
			// Explicit ids address their own runtimes. Only a send without an id
			// uses the launch session and can move its working directory.
			let target = runtime;
			if (chatBody.session_id) {
				const opened = await runtimeFor(chatBody.session_id);
				if (!opened) {
					json(res, 404, { error: `session ${chatBody.session_id} not found` });
					return;
				}
				target = opened;
			} else if (typeof body.working_dir === "string" && body.working_dir) {
				const wanted = resolveWorkspacePath(body.working_dir, runtime.cwd);
				if (wanted && wanted !== sessionCwdOf(runtime) && (await isDirectory(wanted))) {
					try {
						await replaceSessionCwd(runtime, wanted);
					} catch {
						// Keep serving the current directory.
					}
				}
			}
			const targetId = target.session.sessionId;
			// The lock is per session: another tab on another session is not busy here.
			if (runningTurns.has(targetId)) {
				// A producer that cannot ask again later (a background job reporting in)
				// queues instead of taking a 409: the turn it lands in is real work whose
				// only reader is the transcript, and dropping it loses the report. The
				// prompt is written to the transcript when its turn starts, not when it
				// is queued, so answer now with what the queue accepted.
				if (body.queue === true) {
					chatQueue.push({ sessionId: targetId, body: chatBody });
					json(res, 200, { queued: true, position: chatQueue.length });
					return;
				}
				// The 409 names the turn that holds this session, so the UI can say which
				// tab is running it (and offer to stop that one) instead of "busy".
				json(res, 409, {
					error: "a turn is already running in this session",
					code: "busy",
					holder: runningTurns.get(targetId),
				});
				return;
			}
			const holder = claimTurn(targetId, chatBody);
			let started = false;
			try {
				await applyTurnSettings(target, chatBody);
				if (res.destroyed) return;
				if (cancelledTurnClaims.has(holder)) {
					json(res, 409, { error: "turn was stopped before it started", code: "stopped" });
					return;
				}
				// Reject unsupported attachments before the turn reaches the provider.
				const turnModel = target.session.model;
				if (chatBody.images?.length && turnModel && !turnModel.input.includes("image")) {
					json(res, 400, {
						error: `${turnModel.id} does not accept images; switch to a vision model and resend`,
						code: "model_without_image",
					});
					return;
				}
				const turn = startTurnOn(target, holder, chatBody);
				started = true;
				turn.attach(req, res);
			} finally {
				if (!started && releaseTurn(holder)) void releaseQueuedTurn(targetId);
			}
			return;
		}
		// Follow a turn another tab started, without owning it. A tab reopened
		// mid-turn loads the transcript once from disk and then rides this stream,
		// so it shows the running answer live instead of a stopped snapshot. Closing
		// this response never aborts the turn: the tab that started it still owns it.
		if (path === "/chat/attach" && req.method === "GET") {
			const wanted = url.searchParams.get("session_id") ?? "";
			let match: WebuiTurn | undefined;
			if (wanted) {
				for (const [sessionId, turn] of runningTurnObjects) {
					if (sameSessionId(sessionId, wanted)) {
						match = turn;
						break;
					}
				}
			}
			if (!match) {
				json(res, 404, { error: "no running turn in this session" });
				return;
			}
			match.follow(req, res);
			return;
		}
		// Stop one turn. `session_id` picks the session (without it the process's own
		// session answers) and `request_id` narrows that to the turn the browser
		// started, so two tabs on one session never stop each other's work either. A
		// stop that matches nothing answers 200 with `stopped: false` rather than
		// failing: the client's own abort already detached its stream, and a 404
		// there would only surface as a silent error.
		if (path === "/chat/stop" && req.method === "POST") {
			const body = await readBody(req);
			const wantedSession = typeof body.session_id === "string" ? body.session_id : undefined;
			const wantedTurn = typeof body.request_id === "string" ? body.request_id : undefined;
			const stopped: string[] = [];
			for (const [sessionId, holder] of [...runningTurns]) {
				if (wantedSession && !sameSessionId(sessionId, wantedSession)) continue;
				if (wantedTurn && holder.turn_id !== wantedTurn) continue;
				if (await stopTurn(holder)) stopped.push(holder.turn_id);
			}
			json(res, 200, { stopped: stopped.length > 0, turns: stopped });
			return;
		}
		// Stop every turn in every session. Backs `/stop-all`; only sessions that are
		// really running are touched, so this never wakes an idle runtime.
		if (path === "/chat/stop-all" && req.method === "POST") {
			const stopped: string[] = [];
			for (const holder of [...runningTurns.values()]) {
				if (await stopTurn(holder)) stopped.push(holder.turn_id);
			}
			json(res, 200, { stopped: stopped.length > 0, turns: stopped });
			return;
		}
		// Sessions with a turn in flight, with the ids a client needs to tell its own
		// turn from another tab's.
		if (path === "/chat/active" && req.method === "GET") {
			// `wait_s` turns the poll into a long poll: the reply is sent when a turn
			// starts or settles, capped by the timeout. The browser cannot see a turn
			// it did not start (a job reporting in, a prompt queued behind the running
			// one) any other way, and a client that sends no `wait_s` keeps the
			// one-shot behaviour.
			//
			// Include the requested session's latest settled turn and scoped cards.
			// Read subagent jobs from the open runtime without extending its idle lifetime.
			const sessionId = url.searchParams.get("session_id");
			const snapshot = () => {
				const cards = sessionId ? pendingCards(sessionId) : {};
				const entry = sessionId ? sessionRuntimes.get(sessionId) : undefined;
				const revision = sessionId ? settledTurnRevisions.get(sessionId) : undefined;
				const launchSession = runtime.session;
				const owner =
					sessionId === launchSession.sessionId
						? launchSession
						: entry?.closing
							? undefined
							: entry?.opened?.session;
				const jobs = owner ? readSubagentJobs(owner) : [];
				return [
					...runningTurns.values(),
					...(cards.user_input ? [{ user_input: cards.user_input }] : []),
					...(cards.permission ? [{ permission: cards.permission }] : []),
					...(revision === undefined ? [] : [{ session_id: sessionId, settled_turn_revision: revision }]),
					...(owner && jobs.length > 0
						? [{ session_id: owner.sessionId, subagents: jobs.map(subagentJobOf) }]
						: []),
				];
			};
			const waitSeconds = Math.min(Math.max(Number(url.searchParams.get("wait_s") ?? "0"), 0), 30);
			const current = snapshot();
			// A poll that missed the creation event should still see a blocked card immediately.
			if (
				!Number.isFinite(waitSeconds) ||
				waitSeconds === 0 ||
				current.some((entry) => "user_input" in entry || "permission" in entry)
			) {
				json(res, 200, current);
				return;
			}
			await new Promise<void>((resolve) => {
				const done = () => {
					turnWaiters.delete(done);
					clearTimeout(timer);
					res.off("close", done);
					resolve();
				};
				const timer = setTimeout(done, waitSeconds * 1000);
				turnWaiters.set(done, sessionId);
				res.on("close", done);
			});
			if (res.destroyed || res.writableEnded) return;
			json(res, 200, snapshot());
			return;
		}
		if (path === "/chat/permission" && req.method === "POST") {
			if (!extraBridge.available) {
				json(res, 200, { success: false, error: "permissions are not included in this build" });
				return;
			}
			const body = await readBody(req);
			const sessionId = typeof body.session_id === "string" ? body.session_id : undefined;
			const requestId = typeof body.request_id === "number" ? body.request_id : undefined;
			if (!sessionId || requestId === undefined) {
				json(res, 200, { success: false, error: "session_id and request_id are required" });
				return;
			}
			const { decision, content } = body;
			if (content !== undefined && (typeof content !== "string" || content.length > extraBridge.maxAcceptedChars)) {
				json(res, 400, { success: false, error: "invalid permission decision or revised text" });
				return;
			}
			const pending = extraBridge.findSessionPrompts(sessionId)?.permissions.pending;
			const snapshot = pending?.requestId === requestId ? cardChange(sessionId, requestId, pending.info) : undefined;
			const file =
				snapshot && decision !== "explain" && decision !== "deny"
					? { path: snapshot.absolutePath, version: snapshot.version }
					: undefined;
			if (pending?.requestId === requestId && decision !== "deny" && content !== undefined && !file) {
				json(res, 409, { success: false, error: "there is no file snapshot for this correction" });
				return;
			}
			const answered = extraBridge.answerPermission(
				sessionId,
				requestId,
				decision,
				decision === "deny" ? undefined : content,
				file,
			);
			const entry = sessionRuntimes.get(sessionId);
			if (answered && entry && (body.decision === "allow_session" || body.decision === "ai_decide")) {
				entry.keepAlive = true;
			}
			json(
				res,
				200,
				answered
					? { success: true, ...(decision === "deny" && content !== undefined ? { draft: content } : {}) }
					: {
							success: false,
							code: pending?.requestId === requestId ? "REJECTED_ANSWER" : "STALE_PERMISSION",
							error: "permission answer did not take effect",
						},
			);
			return;
		}
		// A client can stage text by call id while the file's permission card is pending.
		if (path === "/chat/permission/content" && req.method === "POST") {
			if (!isBuildComponentEnabled("plugin")) {
				json(res, 404, { error: "editor plugin support is not included in this build" });
				return;
			}
			if (!extraBridge.available) {
				json(res, 404, { error: "permissions are not included in this build" });
				return;
			}
			const body = await readBody(req);
			const sessionId = typeof body.session_id === "string" ? body.session_id : undefined;
			const callId = typeof body.call_id === "string" ? body.call_id : undefined;
			if (
				!sessionId ||
				!callId ||
				typeof body.content !== "string" ||
				body.content.length > extraBridge.maxAcceptedChars
			) {
				json(res, 400, { error: "session_id, call_id and content are required" });
				return;
			}
			const pending = extraBridge.findSessionPrompts(sessionId)?.permissions.pending;
			const stored =
				pending?.info.callId === callId &&
				cardChange(sessionId, pending.requestId, pending.info) &&
				extraBridge.acceptContent(sessionId, callId, body.content);
			json(res, stored ? 200 : 404, stored ? { success: true } : { error: "no matching file approval is pending" });
			return;
		}
		// Both surfaces use the snapshot captured when the card appeared. HEAD checks whether it can still be answered.
		if (path === "/chat/permission/change" && (req.method === "GET" || req.method === "HEAD")) {
			if (!isBuildComponentEnabled("plugin")) {
				json(res, 404, { error: "editor plugin support is not included in this build" });
				return;
			}
			if (!extraBridge.available) {
				json(res, 404, { error: "permissions are not included in this build" });
				return;
			}
			// Advertise snapshot approvals on both live and settled card responses.
			res.setHeader("X-NanoPi-Snapshot-Approval", "1");
			const sessionId = url.searchParams.get("session_id");
			const requestId = Number(url.searchParams.get("request_id"));
			const pending = sessionId ? extraBridge.findSessionPrompts(sessionId)?.permissions.pending : undefined;
			if (!sessionId || !pending || pending.requestId !== requestId) {
				json(res, 404, { error: "no matching permission request is pending" });
				return;
			}
			const change = cardChange(sessionId, requestId, pending.info)?.sides;
			if (!change) {
				json(res, 404, { error: "this call has no change to show" });
				return;
			}
			if (req.method === "HEAD") {
				res.writeHead(204).end();
				return;
			}
			json(res, 200, { ...change, call_id: pending.info.callId });
			return;
		}
		if (path === "/chat/user-input" && req.method === "POST") {
			if (!extraBridge.available) {
				json(res, 200, { accepted: false, error: "structured input is not included in this build" });
				return;
			}
			const body = await readBody(req);
			const sessionId = typeof body.session_id === "string" ? body.session_id : undefined;
			const requestId = typeof body.request_id === "number" ? body.request_id : undefined;
			if (!sessionId || requestId === undefined) {
				json(res, 200, { accepted: false, error: "session_id and request_id are required" });
				return;
			}
			const resolution = Array.isArray(body.responses)
				? { type: "batch" as const, answers: body.responses as AskBrokerAnswer[] }
				: {
						type: "single" as const,
						answer: {
							declined: body.declined === true,
							selected: Array.isArray(body.selected) ? (body.selected as string[]) : [],
							text: typeof body.text === "string" ? body.text : null,
						},
					};
			const accepted = extraBridge.findSessionPrompts(sessionId)?.asks.answer(requestId, resolution);
			json(res, 200, accepted ? { accepted: true } : { accepted: false, error: "no matching question is pending" });
			return;
		}

		// --- Approval mode: bridged onto the extra module's run modes ---
		if (path === "/approval_mode" && (req.method === "GET" || req.method === "POST")) {
			if (!extraBridge.available) {
				json(res, 404, { error: "run modes are not included in this build" });
				return;
			}
			if (req.method === "POST") {
				const body = await readBody(req);
				const result = extraBridge.setMode(body.mode);
				if (!result.ok) {
					json(res, 400, { error: result.error });
					return;
				}
			}
			const { mode, revision } = extraBridge.engine.snapshot();
			json(res, 200, { ok: true, mode, revision });
			return;
		}

		/**
		 * Live run-mode stream. The engine is process-wide and a mode also changes
		 * from inside a turn (the model leaving plan mode, a /mode command typed into
		 * the composer), so a client that only reads /approval_mode once would show a
		 * stale highlight. The first event carries the current mode, so one request
		 * both seeds and follows it.
		 */
		if (path === "/mode/stream" && req.method === "GET") {
			if (!extraBridge.available) {
				json(res, 404, { error: "run modes are not included in this build" });
				return;
			}
			res.writeHead(200, {
				"content-type": "text/event-stream; charset=utf-8",
				"cache-control": "no-cache",
				connection: "keep-alive",
			});
			const send = ({ mode, reason, revision }: ReturnType<typeof extraBridge.engine.snapshot>) => {
				if (res.writableEnded) return;
				res.write(`data: ${JSON.stringify({ mode, reason, revision })}\n\n`);
			};
			send(extraBridge.engine.snapshot());
			const unsubscribe = extraBridge.engine.subscribe(send);
			req.on("close", () => {
				unsubscribe();
				if (!res.writableEnded) res.end();
			});
			return;
		}

		// --- Extra module bridge: modes, settings, subsystems, OAuth ---
		if (path.startsWith("/extra/") && !extraBridge.available) {
			json(res, 404, { error: "the extra module is not included in this build" });
			return;
		}
		if (path === "/extra/state" && req.method === "GET") {
			json(res, 200, extraBridge.state());
			return;
		}
		if (path === "/extra/mode" && req.method === "POST") {
			const body = await readBody(req);
			const result = extraBridge.setMode(body.mode);
			if (!result.ok) {
				json(res, 400, { error: result.error });
				return;
			}
			json(res, 200, { mode: result.mode });
			return;
		}
		if (path === "/extra/settings" && req.method === "GET") {
			const resolved = extraBridge.settings();
			json(res, 200, { settings: resolved.settings, subsystems: extraBridge.subsystemStatus() });
			return;
		}
		if (path === "/extra/settings" && req.method === "PUT") {
			const body = await readBody(req);
			if (body.defaultMode !== undefined) {
				const result = extraBridge.setDefaultMode(body.defaultMode);
				if (!result.ok) {
					json(res, 400, { error: result.error });
					return;
				}
			}
			let subsystems = extraBridge.subsystemStatus();
			if (body.subsystems && typeof body.subsystems === "object") {
				for (const [key, value] of Object.entries(body.subsystems)) {
					if (typeof value === "boolean") {
						subsystems = extraBridge.setSubsystem(key as never, value);
					}
				}
			}
			json(res, 200, { settings: extraBridge.settings().settings, subsystems });
			return;
		}
		// --- OAuth login (browser-driven) ---
		// A login is a sequence of notify() events the browser renders and prompt()
		// calls it answers, so the flow keeps the outstanding prompt on the flow
		// state and /extra/oauth/prompt releases it. Providers differ in how much
		// they ask for: xAI and Kimi only report a device code, OpenAI and Anthropic
		// ask which login method to use and then either finish on the local
		// callback or wait for a pasted code.
		if (path === "/extra/oauth/providers" && req.method === "GET") {
			json(res, 200, { providers: await oauthProviderInfos() });
			return;
		}
		if (path === "/extra/oauth/login" && req.method === "POST") {
			const body = await readBody(req);
			const providerId = typeof body.provider === "string" ? body.provider : "";
			const known = services.modelRuntime.getProviders().find((candidate) => candidate.id === providerId);
			if (!known?.auth.oauth) {
				json(res, 400, { error: `no OAuth flow for provider "${providerId}"` });
				return;
			}
			// One login per provider: two clicks would start a second callback server on
			// the same port, and the first one wins the browser's redirect.
			for (const pending of oauthFlows.values()) {
				if (pending.provider === providerId && pending.status === "pending") {
					json(res, 200, { flow_id: pending.id, reused: true });
					return;
				}
			}
			const controller = new AbortController();
			const flow: OAuthFlowState = {
				id: randomBytes(8).toString("hex"),
				provider: providerId,
				name: known.auth.oauth.name,
				status: "pending",
				url: undefined,
				info: undefined,
				error: undefined,
				abort: () => controller.abort(new Error("login cancelled")),
			};
			oauthFlows.set(flow.id, flow);
			const settle = (patch: Partial<OAuthFlowState>) => {
				Object.assign(flow, patch);
				flow.answer = undefined;
				flow.prompt = undefined;
				if (flow.status === "pending") return;
				const timer = setTimeout(() => oauthFlows.delete(flow.id), OAUTH_FLOW_RETENTION_MS);
				timer.unref?.();
			};
			void services.modelRuntime
				.login(
					providerId,
					"oauth",
					{
						signal: controller.signal,
						prompt: (prompt) =>
							new Promise<string>((resolve, reject) => {
								if (prompt.signal?.aborted) {
									reject(new Error("login prompt cancelled"));
									return;
								}
								const promptId = randomBytes(8).toString("hex");
								flow.prompt = {
									id: promptId,
									type: prompt.type,
									message: prompt.message,
									...("placeholder" in prompt && prompt.placeholder
										? { placeholder: prompt.placeholder }
										: {}),
									...("options" in prompt
										? { options: prompt.options.map((option) => ({ id: option.id, label: option.label })) }
										: {}),
								};
								// A provider that races the prompt against its own callback aborts the
								// prompt when the browser wins; the flow keeps running.
								const onPromptAbort = () => {
									if (flow.prompt?.id === promptId) {
										flow.answer = undefined;
										flow.prompt = undefined;
									}
									reject(new Error("login prompt cancelled"));
								};
								prompt.signal?.addEventListener("abort", onPromptAbort, { once: true });
								flow.answer = (value) => {
									prompt.signal?.removeEventListener("abort", onPromptAbort);
									flow.answer = undefined;
									flow.prompt = undefined;
									resolve(value);
								};
							}),
						notify: (event) => {
							if (event.type === "auth_url") {
								flow.url = event.url;
								if (event.instructions) flow.info = event.instructions;
							}
							if (event.type === "device_code") {
								flow.deviceCode = { userCode: event.userCode, verificationUri: event.verificationUri };
								flow.url = event.verificationUri;
							}
							if (event.type === "info") {
								flow.info = event.message;
								if (event.links?.[0]) flow.url = event.links[0].url;
							}
							if (event.type === "progress") flow.info = event.message;
						},
					},
					{ getDeviceId: () => services.settingsManager.getOrCreateDeviceId() },
				)
				.then(() => settle({ status: "done", info: undefined }))
				.catch((error: unknown) => {
					if (controller.signal.aborted) {
						settle({ status: "error", error: "login cancelled" });
						return;
					}
					settle({ status: "error", error: error instanceof Error ? error.message : String(error) });
				});
			json(res, 200, { flow_id: flow.id });
			return;
		}
		if (path === "/extra/oauth/prompt" && req.method === "POST") {
			const body = await readBody(req);
			const flow = oauthFlows.get(typeof body.flow === "string" ? body.flow : "");
			if (!flow) {
				json(res, 404, { error: "unknown login flow" });
				return;
			}
			if (body.cancel === true) {
				flow.abort();
				json(res, 200, { accepted: true });
				return;
			}
			const answer = flow.answer;
			if (!answer || !flow.prompt || body.prompt_id !== flow.prompt.id) {
				json(res, 200, { accepted: false, error: "the login is no longer waiting for this answer" });
				return;
			}
			answer(loginAnswer(body.value));
			json(res, 200, { accepted: true });
			return;
		}
		if (path === "/extra/oauth/cancel" && req.method === "POST") {
			const body = await readBody(req);
			const flow = oauthFlows.get(typeof body.flow === "string" ? body.flow : "");
			if (!flow) {
				json(res, 404, { error: "unknown login flow" });
				return;
			}
			flow.abort();
			json(res, 200, { cancelled: true });
			return;
		}
		if (path === "/extra/oauth/status" && req.method === "GET") {
			const flowId = url.searchParams.get("flow") ?? "";
			const flow = oauthFlows.get(flowId);
			if (!flow) {
				json(res, 404, { error: "unknown login flow" });
				return;
			}
			// Without a wait the page would poll once a second through a device-code
			// approval that can take a minute, so the flow parks the poll instead.
			const waitSeconds = Math.min(Math.max(Number(url.searchParams.get("wait_s") ?? "0"), 0), 25);
			if (waitSeconds > 0 && flow.status === "pending") {
				await new Promise<void>((resolve) => setTimeout(resolve, waitSeconds * 1000));
			}
			if (res.writableEnded) return;
			json(res, 200, {
				status: flow.status,
				provider: flow.provider,
				name: flow.name,
				url: flow.url,
				device_code: flow.deviceCode,
				info: flow.info,
				error: flow.error,
				prompt: flow.prompt,
			});
			return;
		}
		if (path === "/extra/oauth/logout" && req.method === "POST") {
			const body = await readBody(req);
			const providerId = typeof body.provider === "string" ? body.provider : "";
			if (!services.modelRuntime.getProviders().some((candidate) => candidate.id === providerId)) {
				json(res, 404, { error: `unknown provider "${providerId}"` });
				return;
			}
			for (const flow of oauthFlows.values()) {
				if (flow.provider === providerId) flow.abort();
			}
			await services.modelRuntime.logout(providerId);
			// The provider keeps its request auth until something rebuilds it; the settings
			// page would otherwise still show the models of the account just removed.
			await services.modelRuntime.resyncCredential(providerId);
			json(res, 200, { logged_out: true });
			return;
		}

		// --- Skills ---
		if (path === "/skills" && req.method === "GET") {
			const { skills } = services.resourceLoader.getSkills();
			json(
				res,
				200,
				skills.map((skill) => ({ name: skill.name, description: skill.description })),
			);
			return;
		}

		// --- Filesystem browsing ---
		// Every /fs endpoint takes a path from the browser, so all of them resolve
		// through the workspace check: /fs/list and /fs/mkdir used to take the raw
		// string, which made the pair a read-anywhere / create-anywhere API.
		if (path === "/fs/list" && req.method === "GET") {
			const requested = url.searchParams.get("path") ?? "";
			const target = requested ? resolveWorkspacePath(requested, runtime.cwd) : runtime.cwd;
			if (!target) {
				json(res, 403, { error: `outside the workspace: ${requested}` });
				return;
			}
			const entries = await readdir(target, { withFileTypes: true });
			const dirs = entries
				.filter((e) => e.isDirectory())
				.map((e) => e.name)
				.sort();
			const files = entries
				.filter((e) => e.isFile())
				.map((e) => e.name)
				.sort();
			json(res, 200, { path: target, dirs, files });
			return;
		}
		if (path === "/fs/mkdir" && req.method === "POST") {
			const body = await readBody(req);
			const requested = typeof body.path === "string" ? body.path : "";
			const target = requested ? resolveWorkspacePath(requested, runtime.cwd) : undefined;
			if (!target) {
				json(res, requested ? 403 : 400, {
					error: requested ? `outside the workspace: ${requested}` : "path is required",
				});
				return;
			}
			await mkdir(target, { recursive: true });
			json(res, 200, { path: target });
			return;
		}
		// The host cannot focus an external editor, so the viewer reads files over
		// HTTP instead: the same bytes an editor would show, plus whether they are
		// binary (the viewer shows a notice) and the size cap that keeps the API
		// from buffering large assets.
		if (path === "/fs/read" && req.method === "GET") {
			const requested = url.searchParams.get("path") ?? "";
			const target = requested ? resolveWorkspacePath(requested, runtime.cwd) : "";
			if (!target) {
				json(res, requested ? 403 : 400, {
					error: requested ? `outside the workspace: ${requested}` : "path is required",
				});
				return;
			}
			let info: Awaited<ReturnType<typeof stat>>;
			try {
				info = await stat(target);
			} catch {
				json(res, 404, { error: `not found: ${requested}` });
				return;
			}
			if (!info.isFile()) {
				json(res, 400, { error: `not a file: ${requested}` });
				return;
			}
			if (info.size > MAX_VIEWABLE_FILE_BYTES) {
				json(res, 200, {
					path: target,
					size: info.size,
					binary: true,
					content: "",
					truncated: true,
				});
				return;
			}
			const buffer = await readFile(target);
			let content: string | undefined;
			const hasNull = buffer.includes(0);
			if (!hasNull) {
				try {
					content = decodeFileForEdit(buffer, requested);
				} catch {
					// Keep unsupported encodings out of the text editor.
				}
			}
			json(res, 200, {
				path: target,
				size: buffer.length,
				binary: content === undefined,
				unsupported_encoding: !hasNull && content === undefined,
				content: content ?? "",
				version: content === undefined ? undefined : fileVersion(buffer),
				truncated: false,
			});
			return;
		}
		if (path === "/fs/write" && req.method === "POST") {
			const body = await readBody(req);
			const requested = typeof body.path === "string" ? body.path : "";
			const target = requested ? resolveWorkspacePath(requested, runtime.cwd) : "";
			const content = typeof body.content === "string" ? body.content : undefined;
			if (!target) {
				json(res, requested ? 403 : 400, {
					error: requested ? `outside the workspace: ${requested}` : "path is required",
				});
				return;
			}
			if (content === undefined) {
				json(res, 400, { error: "content is required" });
				return;
			}
			const expected = body.expected_version;
			if (expected !== undefined && typeof expected !== "string") {
				json(res, 400, { error: "expected_version must be a file version" });
				return;
			}
			const bytes = Buffer.from(content, "utf8");
			try {
				await withFileMutationQueue(target, () =>
					expected === undefined
						? writeFile(target, bytes)
						: saveVersionedFile(target, bytes, expected, MAX_VIEWABLE_FILE_BYTES),
				);
			} catch (error) {
				if (!(error instanceof VersionedSaveConflict)) throw error;
				json(res, 409, { error: error.message });
				return;
			}
			json(res, 200, {
				path: target,
				size: bytes.length,
				version: fileVersion(bytes),
				truncated: bytes.length > MAX_VIEWABLE_FILE_BYTES,
			});
			return;
		}
		// Keep the endpoint for older clients: report success so the caller falls
		// back to its inline viewer instead of showing a hard failure.
		if (path === "/fs/open" && req.method === "POST") {
			json(res, 200, { opened: false, reason: "the host cannot focus an external editor" });
			return;
		}

		// --- Working directory ---
		// Switching means opening sessions rooted elsewhere: the runtime's own cwd is
		// fixed for the process. The switch is real from here on — the runtime's
		// sessions, `/project`, the default-directory terminal, and the `working_dir`
		// the SPA echoes on `/chat` all report `target`, not the launch directory. A
		// request that cannot be honoured says so instead of answering with the old
		// directory and no error (#595).
		if (path === "/cd" && req.method === "POST") {
			const body = await readBody(req);
			const requested = typeof body.path === "string" ? body.path.trim() : "";
			const id = str(body.request_id);
			const existing = id ? directoryChanges.get(id) : undefined;
			if (existing && existing.path !== requested) {
				json(res, 409, { error: "Directory change request ID is already in use." });
				return;
			}
			let result = existing?.result;
			if (!result) {
				if (id && directoryChanges.size >= 128) {
					const finished = [...directoryChanges].find(([, entry]) => entry.done);
					if (!finished) {
						json(res, 503, { error: "Too many directory changes are pending." });
						return;
					}
					directoryChanges.delete(finished[0]);
				}
				result = projectChange.then(() => changeProjectDirectory(requested));
				projectChange = result.then(
					() => {},
					() => {},
				);
				if (id) {
					const entry = { path: requested, result, done: false };
					directoryChanges.set(id, entry);
					void projectChange.then(() => {
						entry.done = true;
					});
				}
			}
			const response = await result;
			if (!res.destroyed) json(res, response.status, response.body);
			return;
		}

		// --- MCP ---
		if (path === "/mcp/status" && req.method === "GET") {
			const hash = url.searchParams.get("project_hash");
			let scoped = runtime;
			if (hash && hash !== projectHash(sessionCwdOf(runtime))) {
				let openingCwd: string | undefined;
				for (const { workspaceHash, cwd, opened, closing } of sessionRuntimes.values()) {
					if (workspaceHash !== hash || closing) continue;
					if (opened && projectHash(sessionCwdOf(opened)) === hash) {
						scoped = opened;
						break;
					}
					if (!opened) openingCwd ??= cwd;
				}
				if (scoped === runtime) {
					const cwd =
						openingCwd ??
						(await listAllSessions()).find((item) => item.project_hash === hash && item.working_dir)?.working_dir;
					if (!cwd) {
						json(res, 404, { error: "workspace not found" });
						return;
					}
					const { agentDir, resourceLoaderOptions } = services;
					const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
					const mcpConfigured = isMcpModuleConfigured(resourceLoaderOptions, settingsManager.getGlobalSettings());
					const trusted = await resolveWorkspaceTrust(cwd, mcpConfigured);
					settingsManager.setProjectTrusted(trusted);
					const enabled = isMcpModuleConfigured(resourceLoaderOptions, settingsManager.getSettings());
					json(res, 200, mcpStatusPayload(cwd, agentDir, trusted, enabled));
					return;
				}
			}
			const { agentDir, resourceLoader, settingsManager } = scoped.services;
			const loaded = resourceLoader.getModules().modules.some((module) => module.name === "mcp-lite");
			json(res, 200, mcpStatusPayload(sessionCwdOf(scoped), agentDir, settingsManager.isProjectTrusted(), loaded));
			return;
		}
		if (path === "/completions" && req.method === "POST") {
			// Editor inline completion. A failure is an empty suggestion plus an
			// `error` string: an editor asking on every keystroke cannot show a
			// dialog for each one, and the extension logs the reason instead.
			if (/^(1|true|yes)$/i.test(process.env.NANOPI_OFFLINE ?? "")) {
				json(res, 200, { text: "", error: "Inline completion is disabled in offline mode." });
				return;
			}
			const body = await readBody(req);
			const prefix = str(body.prefix) ?? "";
			const suffix = str(body.suffix) ?? "";
			const maxTokens = typeof body.max_tokens === "number" ? body.max_tokens : undefined;
			// Kiro's completions route wants the file name and language; the generic
			// FIM endpoints ignore both.
			const filename = str(body.filename);
			const language = str(body.language);
			const controller = new AbortController();
			const abort = () => controller.abort();
			if (res.destroyed) return;
			res.once("close", abort);
			try {
				const result = await completeInline(
					{ prefix, suffix, filename, language, maxTokens, signal: controller.signal },
					{
						modelRuntime: services.modelRuntime,
						settings: services.settingsManager.getCompletionSettings(),
						preferredProvider: session.model?.provider,
					},
				);
				if (!res.destroyed) json(res, 200, { text: result.text, source: result.source });
			} catch (error) {
				if (!res.destroyed) json(res, 200, { text: "", error: (error as Error).message });
			} finally {
				res.off("close", abort);
			}
			return;
		}
		if (path === "/command" && req.method === "POST") {
			json(res, 200, { kind: "error", message: "slash commands are not available in the webui yet" });
			return;
		}
		if (path === "/providers/discover-models" && req.method === "POST") {
			const body = await readBody(req);
			const accountId = str(body.provider_id);
			// A vendor with per-site keys is probed by its hosts, so the form does not
			// have to know which site issued the key. Asking for `preset` overrides a
			// base URL the user typed: an explicit host and "find my site" disagree.
			const site = PROVIDER_PRESETS.find((preset) => preset.id === str(body.preset))?.site_endpoints;
			try {
				const saved = accountId ? await readAccountDiscovery(providerAccountsPath(), accountId) : undefined;
				const listing = await discoverModels({
					type: str(body.type) ?? saved?.type ?? "openai",
					base_url: str(body.base_url) ?? saved?.baseUrl,
					api_key: str(body.api_key),
					savedAuth: saved,
					site,
				});
				json(res, 200, listing);
			} catch (error) {
				if (error instanceof ProviderAccountError) {
					json(res, error.status, { error: error.message });
					return;
				}
				throw error;
			}
			return;
		}

		// --- Provider accounts: one models.json entry each ---
		const accountsPath = providerAccountsPath();
		const routeParts = path.split("/").filter(Boolean).map(decodeURIComponent);
		if (routeParts[0] === "provider-accounts") {
			try {
				if (routeParts.length === 1 && req.method === "POST") {
					const body = await readBody(req);
					const provider = str(body.provider);
					if (!provider) {
						json(res, 400, { error: "provider is required" });
						return;
					}
					const result = await createAccount(accountsPath, {
						id: str(body.id),
						provider,
						display_name: str(body.display_name),
						base_url: str(body.base_url),
						api_key: str(body.api_key),
						models: modelInputs(body.models).map((model) => ({
							model: String(model.model ?? ""),
							display_name: str(model.display_name),
							context_window: typeof model.context_window === "number" ? model.context_window : undefined,
							max_tokens: typeof model.max_tokens === "number" ? model.max_tokens : undefined,
							supports_vision: model.supports_vision === true,
							reasoning_effort: str(model.reasoning_effort),
						})),
					});
					await refreshModels();
					json(res, 200, {
						account: result.account,
						models: result.models,
						config: await configPayload(),
					});
					return;
				}
				const accountId = routeParts[1];
				if (routeParts.length === 2 && req.method === "PATCH") {
					const body = await readBody(req);
					await editAccount(accountsPath, accountId, {
						display_name: str(body.display_name),
						base_url: str(body.base_url),
						api_key: str(body.api_key),
					});
					await refreshModels();
					json(res, 200, { config: await configPayload() });
					return;
				}
				if (routeParts.length === 2 && req.method === "DELETE") {
					await deleteAccount(accountsPath, accountId);
					await refreshModels();
					json(res, 200, { config: await configPayload() });
					return;
				}
				if (routeParts.length === 3 && routeParts[2] === "models" && req.method === "POST") {
					const body = await readBody(req);
					const created = await addAccountModels(
						accountsPath,
						accountId,
						modelInputs(body.models).map((model) => ({
							model: String(model.model ?? ""),
							display_name: str(model.display_name),
							context_window: typeof model.context_window === "number" ? model.context_window : undefined,
							max_tokens: typeof model.max_tokens === "number" ? model.max_tokens : undefined,
							supports_vision: model.supports_vision === true,
							reasoning_effort: str(model.reasoning_effort),
						})),
					);
					await refreshModels();
					json(res, 200, { created, config: await configPayload() });
					return;
				}
				if (routeParts.length === 4 && routeParts[2] === "models") {
					const modelId = routeParts[3];
					if (req.method === "PATCH") {
						const body = await readBody(req);
						await editAccountModel(accountsPath, accountId, modelId, {
							display_name: str(body.display_name),
							context_window: typeof body.context_window === "number" ? body.context_window : undefined,
							max_tokens: typeof body.max_tokens === "number" ? body.max_tokens : undefined,
							clear_max_tokens: body.clear_max_tokens === true,
							supports_vision: typeof body.supports_vision === "boolean" ? body.supports_vision : undefined,
							clear_supports_vision: body.clear_supports_vision === true,
							reasoning_effort: str(body.reasoning_effort),
							clear_reasoning_effort: body.clear_reasoning_effort === true,
						});
						await refreshModels();
						json(res, 200, { config: await configPayload() });
						return;
					}
					if (req.method === "DELETE") {
						await deleteAccountModel(accountsPath, accountId, modelId);
						await refreshModels();
						json(res, 200, { config: await configPayload() });
						return;
					}
				}
			} catch (error) {
				if (error instanceof ProviderAccountError) {
					json(res, error.status, { error: error.message });
					return;
				}
				throw error;
			}
		}

		json(res, 404, { error: `no such endpoint: ${req.method} ${path}` });
	}

	// Warm the catalog the way the CLI does at startup, so the first page load
	// sees the same model list `nanopi --list-models` prints. Interactive mode
	// runs this only its own way; the webui has no catalog refresh otherwise,
	// and the frontend asks for /models as soon as it mounts.
	if (!process.env.NANOPI_OFFLINE) {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 15_000);
		void runtime.services.modelRuntime
			.refresh({ signal: controller.signal })
			.catch(() => {})
			.finally(() => clearTimeout(timeout));
	}

	await new Promise<void>((_resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.removeListener("error", reject);
			const bound = server.address();
			const actualPort = typeof bound === "object" && bound ? bound.port : port;
			const url = `http://${host}:${actualPort}`;
			// One write: the URL is the only way into a token-protected server, and
			// separate lines can interleave with a host that redirects stdout.
			const lines = [`nanopi webui listening on ${url}`];
			if (!distExists) {
				lines.push("webui assets are missing; run `pnpm --filter @nanopi/webui run build` and restart.");
			}
			lines.push(`Open: ${url}/?token=${token}`);
			if (options.tokenTtlMs !== undefined) {
				lines.push(`Token expires at ${new Date(tokenIssuedAt + options.tokenTtlMs).toISOString()}.`);
				scheduleTokenExpiryLog(tokenIssuedAt + options.tokenTtlMs, () => {
					console.log("nanopi webui token expired; restart `nanopi webui` for a new URL.");
				});
			}
			lines.push("Press Ctrl+C to stop.");
			console.log(lines.join("\n"));
		});
		// Keep running until the process is killed.
	});
}
