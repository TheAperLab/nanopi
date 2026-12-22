// HTTP client for nanopi's local webui daemon. This is a trimmed port of the
// previous Preact webui API client (MIT) so the Next.js UI keeps the same wire
// contract.

const SESSION_KEY = "nanopi.webuiToken";

function readToken(): string {
	try {
		const params = new URLSearchParams(location.search);
		const fromUrl = params.get("token");
		if (fromUrl) {
			try {
				sessionStorage.setItem(SESSION_KEY, fromUrl);
			} catch {
				/* storage unavailable */
			}
			try {
				params.delete("token");
				const query = params.toString();
				window.history.replaceState(
					null,
					"",
					location.pathname + (query ? `?${query}` : "") + location.hash,
				);
			} catch {
				/* no history API */
			}
			return fromUrl;
		}
		return sessionStorage.getItem(SESSION_KEY) ?? "";
	} catch {
		return "";
	}
}

const token = typeof window === "undefined" ? "" : readToken();

export function getToken(): string {
	return token;
}

function authHeaders(): Record<string, string> {
	const headers: Record<string, string> = { "X-nanopi-Client": "webui" };
	if (token) headers.Authorization = `Bearer ${token}`;
	return headers;
}

export class ApiError extends Error {
	readonly status: number;
	readonly code?: string;

	constructor(message: string, status: number, code?: string) {
		super(message);
		this.name = "ApiError";
		this.status = status;
		this.code = code;
	}
}

async function readJson<T>(response: Response): Promise<T> {
	if (!response.ok) throw await failure(response);
	return response.json() as Promise<T>;
}

export async function failure(response: Response): Promise<ApiError> {
	const status = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
	const text = await response.text().catch(() => "");
	let message = "";
	let code: string | undefined;
	try {
		const body: unknown = JSON.parse(text);
		if (typeof body === "string") {
			message = body;
		} else if (body && typeof body === "object") {
			const error = body as { error?: unknown; code?: unknown };
			if (typeof error.error === "string") message = error.error;
			if (typeof error.code === "string") code = error.code;
		}
	} catch {
		if (text && !/^\s*</.test(text)) message = text.trim().slice(0, 500);
	}
	return new ApiError(message || `${status} ${response.url}`, response.status, code);
}

export interface ImageData {
	media_type: string;
	data: string;
}

export interface ModelInfo {
	provider: string;
	model: string;
	provider_type: string;
	is_default: boolean;
	effort_applicable: boolean;
	reasoning_effort: string | null;
	effort_levels: string[];
	/** The model accepts image input; a turn carrying an image is refused without it. */
	supports_image: boolean;
	/** False for a catalog model whose provider has no credential, so it cannot run. */
	available: boolean;
	/** The model comes from a models.json provider, not from a subscription login or the packaged catalog. */
	is_custom: boolean;
	/** Prompt budget for the context meter, when the catalog knows it. */
	context_window?: number;
}

export async function getModels(): Promise<ModelInfo[]> {
	const response = await fetch("/models", { headers: authHeaders() });
	const body = await readJson<unknown>(response);
	if (!Array.isArray(body)) throw new Error("list models returned an invalid payload");
	return body as ModelInfo[];
}

/** One provider whose only setup is a browser login (a subscription provider). */
export interface OAuthProviderInfo {
	id: string;
	name: string;
	/** The provider's own wording for its sign-in button, e.g. "Sign in with ChatGPT". */
	login_label?: string;
	/** A credential is stored on disk, so the provider already works. */
	logged_in: boolean;
}

/** A login step the provider is waiting on the browser to answer. */
export interface OAuthPromptInfo {
	id: string;
	type: "text" | "secret" | "manual_code" | "select";
	message: string;
	placeholder?: string;
	options?: { id: string; label: string }[];
}

export interface OAuthFlowStatus {
	status: "pending" | "done" | "error";
	provider: string;
	name: string;
	/** The authorization URL, or the device-code verification page. */
	url?: string;
	device_code?: { userCode: string; verificationUri: string };
	/** Instructions or progress text the provider sent along the way. */
	info?: string;
	error?: string;
	prompt?: OAuthPromptInfo;
}

function postJson<T>(path: string, body: unknown): Promise<T> {
	return fetch(path, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify(body),
	}).then((response) => readJson<T>(response));
}

/** Start (or rejoin) the browser login for one provider. */
export function startOAuthLogin(provider: string): Promise<{ flow_id: string }> {
	return postJson<{ flow_id: string }>("/extra/oauth/login", { provider });
}

/**
 * Current state of one login flow. `waitSeconds` parks the request until the flow
 * moves or the wait expires, so the page does not poll a device-code approval
 * every second.
 */
export async function getOAuthStatus(flow: string, waitSeconds = 0): Promise<OAuthFlowStatus> {
	const response = await fetch(
		`/extra/oauth/status?flow=${encodeURIComponent(flow)}&wait_s=${waitSeconds}`,
		{ headers: authHeaders() },
	);
	return readJson<OAuthFlowStatus>(response);
}

/** Answer the prompt the flow is waiting on; `value` is the option id for a select. */
export async function answerOAuthPrompt(flow: string, promptId: string, value: string): Promise<void> {
	const result = await postJson<{ accepted: boolean; error?: string }>("/extra/oauth/prompt", {
		flow,
		prompt_id: promptId,
		value,
	});
	if (!result.accepted) throw new Error(result.error ?? "the login did not accept the answer");
}

/** Cancel the flow, including the callback server or device poll behind it. */
export async function cancelOAuthLogin(flow: string): Promise<{ cancelled: boolean }> {
	return postJson<{ cancelled: boolean }>("/extra/oauth/cancel", { flow });
}

export async function logoutOAuthProvider(provider: string): Promise<{ logged_out: boolean }> {
	return postJson<{ logged_out: boolean }>("/extra/oauth/logout", { provider });
}

export interface ProjectInfo {
	hash: string;
	name: string;
	working_dir: string;
	description?: string;
	session_count: number;
	created_at: number;
	last_updated: number;
}

export async function getProjects(): Promise<ProjectInfo[]> {
	const response = await fetch("/projects", { headers: authHeaders() });
	if (!response.ok) throw new Error(`list projects failed: ${response.status}`);
	const body: unknown = await response.json();
	if (!Array.isArray(body)) throw new Error("list projects returned an invalid payload");
	return body as ProjectInfo[];
}

export interface ProjectState {
	working_dir: string;
	previous_dir?: string;
	recent_dirs?: string[];
	name?: string;
	project_hash?: string;
}

export async function getProject(): Promise<ProjectState> {
	const response = await fetch("/project", { headers: authHeaders() });
	return readJson<ProjectState>(response);
}

export interface SessionMeta {
	id: string;
	name: string;
	working_dir: string;
	created_at: number;
	updated_at: number;
	message_count: number;
	file_size?: number;
}

export interface SessionMetaWithProject extends SessionMeta {
	project_hash: string;
}

export interface ToolCallInfo {
	id: string;
	name: string;
	arguments: string;
	display: string;
}

export interface ToolResultInfo {
	call_id: string;
	success: boolean;
	summary: string;
	line_count: number;
}

/** What one assistant reply was billed for; the bubble's meta row shows it. */
export interface TurnUsage {
	input: number;
	output: number;
	cache_read: number;
	cache_write: number;
	cost: number;
	/** Prompt the request carried, i.e. what the context window held. */
	context: number;
}

/** One segment of the context meter; colors and labels come from the daemon. */
export interface ContextSegment {
	key: string;
	label: string;
	tokens: number;
	color: string;
}

/** Session usage summed over the transcript the same way the live session does. */
export interface SessionStats {
	input: number;
	output: number;
	cache_read: number;
	cache_write: number;
	cost: number;
	/** Live model context estimate; absent when restored from a compacted transcript. */
	context_usage?: {
		tokens: number | null;
		context_window: number;
		percent: number | null;
		breakdown?: ContextSegment[];
		message_count?: number;
		compact_threshold?: number;
		provider_input?: number;
	};
}

/** One subagent job, as forwarded from the daemon's widget channel. */
export interface SubagentJob {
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

export function isActiveSubagent(job: SubagentJob): boolean {
	return job.status === "running" || job.status === "queued";
}

export interface SessionMessage {
	role: "system" | "user" | "assistant" | "tool" | "subagent";
	content: string;
	/** `provider/model` that produced an assistant reply. */
	provider?: string;
	synthetic?: boolean;
	internal_origin?: string;
	internalOrigin?: string;
	tool_calls?: ToolCallInfo[];
	tool_result?: ToolResultInfo;
	/** Thinking blocks of a restored assistant reply, in emission order. */
	reasoning?: string[];
	artifacts?: unknown;
	images?: ImageData[];
	/** Usage of an assistant reply; absent for every other role. */
	usage?: TurnUsage;
	/** Job snapshot attached to a `subagent` row. */
	subagent?: SubagentJob;
	created_at?: number;
}

export interface SessionDetail {
	id: string;
	name: string;
	working_dir: string;
	created_at: number;
	updated_at: number;
	message_count: number;
	/** Latest settled turn when the server began reading the transcript. */
	settled_turn_revision?: number;
	/** Thinking level recorded in the transcript; resumes with the session. */
	thinking_level?: string;
	messages: SessionMessage[];
	/**
	 * Plan of the last `todo` result in the transcript. Absent for a session
	 * that never built one; present but empty after a `clear`.
	 */
	plan?: PlanItem[];
	/** Session usage as the live session counts it; absent when nothing was billed. */
	stats?: SessionStats;
	/**
	 * Why a transcript that billed tokens still reports no totals: one branch was
	 * compacted, and the read path cannot tell which messages the summary already
	 * covered, so it withholds the sum instead of charging that span twice.
	 */
	stats_unavailable?: "compacted";
}

export async function listSessions(): Promise<SessionMetaWithProject[]> {
	const response = await fetch("/sessions", { headers: authHeaders() });
	return readJson<SessionMetaWithProject[]>(response);
}

export async function listProjectSessions(projectHash: string): Promise<SessionMetaWithProject[]> {
	const response = await fetch(`/projects/${encodeURIComponent(projectHash)}/sessions`, {
		headers: authHeaders(),
	});
	if (!response.ok) throw new Error(`list project sessions failed: ${response.status}`);
	const list = (await response.json()) as SessionMeta[];
	return list.map((meta) => ({ ...meta, project_hash: projectHash }));
}

export async function renameSession(
	projectHash: string,
	sessionId: string,
	name: string,
): Promise<void> {
	const response = await fetch(
		`/projects/${encodeURIComponent(projectHash)}/sessions/${encodeURIComponent(sessionId)}/rename`,
		{
			method: "PATCH",
			headers: { "Content-Type": "application/json", ...authHeaders() },
			body: JSON.stringify({ name }),
		},
	);
	if (!response.ok) throw await failure(response);
}

export async function deleteSession(projectHash: string, sessionId: string): Promise<void> {
	const response = await fetch(
		`/projects/${encodeURIComponent(projectHash)}/sessions/${encodeURIComponent(sessionId)}`,
		{ method: "DELETE", headers: authHeaders() },
	);
	if (!response.ok) throw await failure(response);
}

export interface ChangeDirResult {
	success: boolean;
	message: string;
	current_dir: string;
	project_hash: string;
}

export async function changeDir(path: string, setDefault = false): Promise<ChangeDirResult> {
	const response = await fetch("/cd", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify({ path, set_default: setDefault }),
	});
	return readJson<ChangeDirResult>(response);
}

export async function getSession(projectHash: string, sessionId: string): Promise<SessionDetail> {
	const response = await fetch(
		`/projects/${encodeURIComponent(projectHash)}/sessions/${encodeURIComponent(sessionId)}`,
		{ headers: authHeaders() },
	);
	if (!response.ok) throw new Error(`get session failed: ${response.status}`);
	return response.json() as Promise<SessionDetail>;
}

export interface CreateSessionResponse {
	id: string;
	name: string;
	working_dir: string;
	project_hash: string;
	created_at: number;
}

export async function createSession(workingDir?: string, title?: string): Promise<CreateSessionResponse> {
	const body: Record<string, string> = {};
	if (workingDir) body.working_dir = workingDir;
	if (title) body.title = title;
	const response = await fetch("/sessions", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify(body),
	});
	if (!response.ok) throw new Error(`create session failed: ${response.status}`);
	return response.json() as Promise<CreateSessionResponse>;
}

export async function resolveSession(id: string): Promise<SessionMetaWithProject | null> {
	const response = await fetch(`/sessions/resolve/${encodeURIComponent(id)}`, {
		headers: authHeaders(),
	});
	if (response.status === 404) return null;
	if (!response.ok) throw await failure(response);
	return response.json() as Promise<SessionMetaWithProject>;
}

export type ApprovalMode = "plan" | "minimal" | "standard";

/** Current run mode of the daemon session (the engine the turns run on). */
export async function getApprovalMode(): Promise<ApprovalMode | null> {
	const response = await fetch("/approval_mode", { headers: authHeaders() });
	// A build without the extra module has no run modes; the settings page hides them.
	if (response.status === 404) return null;
	if (!response.ok) throw await failure(response);
	const body = (await response.json()) as { mode?: unknown };
	return isApprovalMode(body.mode) ? body.mode : null;
}

/**
 * Switch the run mode of the daemon session. This is the switch that takes
 * effect: the mode belongs to the process, so it applies to the next turn and to
 * resumes of existing sessions in this tab.
 */
export async function setApprovalMode(mode: ApprovalMode): Promise<ApprovalMode> {
	const response = await fetch("/approval_mode", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify({ mode }),
	});
	const body = await readJson<{ mode?: unknown; error?: string }>(response);
	if (!isApprovalMode(body.mode)) throw new Error(body.error ?? "the daemon returned no run mode");
	return body.mode;
}

function isApprovalMode(value: unknown): value is ApprovalMode {
	return value === "plan" || value === "minimal" || value === "standard";
}

export interface ApprovalModeEvent {
	mode: ApprovalMode;
	/** Why the mode changed ("webui", "session default", "plan approved", ...). */
	reason?: string;
}

/**
 * Follow the daemon run mode as it changes. The first event carries the current
 * mode, so this both seeds the highlight and keeps it honest when a turn leaves
 * plan mode on its own. Reconnects once if the daemon drops the stream.
 */
export function streamApprovalMode(
	onMode: (event: ApprovalModeEvent) => void,
	signal: AbortSignal,
): Promise<void> {
	return followModeStream(onMode, signal, true);
}

async function followModeStream(
	onMode: (event: ApprovalModeEvent) => void,
	signal: AbortSignal,
	retry: boolean,
): Promise<void> {
	const response = await fetch("/mode/stream", { headers: authHeaders(), signal });
	if (response.status === 404) return;
	if (!response.ok) throw await failure(response);
	const reader = response.body?.getReader();
	if (!reader) return;
	const decoder = new TextDecoder();
	let buffer = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		const parts = buffer.split("\n\n");
		buffer = parts.pop() ?? "";
		for (const part of parts) {
			const dataLine = part.split("\n").find((line) => line.startsWith("data:"));
			if (!dataLine) continue;
			try {
				const parsed = JSON.parse(dataLine.slice("data:".length).trim()) as {
					mode?: unknown;
					reason?: unknown;
				};
				if (!isApprovalMode(parsed.mode)) continue;
				onMode({
					mode: parsed.mode,
					...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
				});
			} catch {
				/* keepalive or partial line */
			}
		}
	}
	if (retry && !signal.aborted) return followModeStream(onMode, signal, false);
}

export interface TurnStats {
	duration_ms: number;
	rounds: number;
	tool_calls: number;
	prompt_tokens: number;
	completion_tokens: number;
	cached_tokens: number;
}

export interface UserInputQuestion {
	header: string;
	question: string;
	mode: "single" | "multiple" | "text";
	options: { label: string; description?: string }[];
	custom?: boolean;
}

export interface UserInputResponseBody {
	declined: boolean;
	selected: string[];
	text: string | null;
}

interface CardIdentity {
	session_id: string;
	request_id: number;
}

export interface UserInputRequestEvent extends CardIdentity {
	type: "user_input_request";
	header: string;
	question: string;
	mode: "single" | "multiple" | "text";
	options: { label: string; description?: string }[];
	questions?: UserInputQuestion[];
	custom?: boolean;
}

export interface ReasoningEffortResponse {
	provider: string;
	reasoning_effort: string;
}

export async function setReasoningEffort(
	provider: string,
	effort: string | null,
): Promise<ReasoningEffortResponse> {
	const response = await fetch("/models/reasoning-effort", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify({ provider, reasoning_effort: effort }),
	});
	return readJson<ReasoningEffortResponse>(response);
}

/** One step of the session plan the `todo` tool maintains. */
export interface PlanItem {
	id: number;
	text: string;
	status: "pending" | "in_progress" | "completed" | "cancelled";
	/** Verification steps must finish, so they never count as cancelled. */
	isVerification?: boolean;
}

/**
 * The change an `edit`/`write` call would make, computed by the daemon without
 * writing. The card renders the patch so the user approves a change, not a
 * replacement argument.
 */
export interface ChangePreview {
	path: string;
	patch: string;
	additions: number;
	deletions: number;
	/** The call creates the file. */
	created: boolean;
	/** The patch was cut at the daemon's cap; the rest is not shown. */
	truncated: boolean;
}

export interface PermissionRequestEvent extends CardIdentity {
	type: "permission_request";
	tool_name: string;
	reason: string;
	call_id: string;
	arguments: unknown;
	allow_all_bash?: boolean;
	explainable?: boolean;
	explaining?: boolean;
	/** Present for `edit`/`write` calls the daemon could preview. */
	change?: ChangePreview;
}

export type SSEEvent =
	| { type: "runtime_info"; provider: string; model: string }
	| { type: "session_assigned"; session_id: string }
	| { type: "text"; content: string }
	| { type: "reasoning"; content: string }
	/** Live snapshot of every subagent job in this session. */
	| { type: "subagents"; jobs: SubagentJob[] }
	/** A job's final report, carried as a transcript row. */
	| { type: "subagent_report"; message: SessionMessage }
	| { type: "tool_start"; id: string; name: string; arguments: unknown }
	| { type: "tool_output"; id: string; output: string }
	| { type: "tool_progress"; id: string; progress: string }
	| {
			type: "tool_result";
			id: string;
			name: string;
			output: string;
			success: boolean;
			duration_ms: number;
			/** Current plan, sent with every `todo` result; absent for other tools. */
			plan?: PlanItem[];
	  }
	| { type: "tokens"; prompt: number; completion: number; total: number }
	| PermissionRequestEvent
	| (CardIdentity & { type: "permission_explained" | "permission_resolved" | "user_input_resolved" })
	| UserInputRequestEvent
	| {
			type: "done";
			tokens: unknown;
			tool_calls: unknown;
			session_id: string;
			settled_turn_revision?: number;
			stats?: TurnStats;
			stop_reason?: string;
			message?: string;
			code?: number;
	  }
	| { type: "stopped"; settled_turn_revision?: number }
	/** Live session totals once the turn has settled, separate from per-turn cost. */
	| { type: "session_usage"; stats?: SessionStats }
	| { type: "error"; message: string; code?: number; retrying?: boolean }
	| { type: "retry"; attempt: number; max_attempts: number; delay_ms: number; message: string }
	| { type: "warning"; message: string }
	| { type: "persistence_warning"; message: string }
	| { type: "rate_limited"; message?: string }
	| { type: "artifact_start"; id: string; artifact_type: string; language?: string | null; title?: string | null }
	| { type: "artifact_content"; id: string; content: string }
	| { type: "artifact_end"; id: string }
	| { type: "command_output"; text: string };

export interface StreamChatBody {
	message: string;
	session_id?: string;
	request_id?: string;
	working_dir?: string;
	provider?: string;
	images?: ImageData[];
	approval_mode?: ApprovalMode;
}

/** One turn the daemon is running, in some session. */
export interface ActiveTurn {
	session_id: string;
	turn_id: string;
	started_at: number;
}

/** Running turns and the requested session's settlement revision, cards, and subagent jobs. */
export type ChatActiveEntry =
	| ActiveTurn
	| { user_input: UserInputRequestEvent }
	| { permission: PermissionRequestEvent }
	| { session_id: string; settled_turn_revision: number }
	| { session_id: string; subagents: SubagentJob[] };

export function activeTurns(entries: ChatActiveEntry[]): ActiveTurn[] {
	return entries.filter((entry): entry is ActiveTurn => "turn_id" in entry);
}

export function pendingUserInput(entries: ChatActiveEntry[], sessionId: string | null): UserInputRequestEvent | undefined {
	for (const entry of entries) {
		if ("user_input" in entry && entry.user_input.session_id === sessionId) return entry.user_input;
	}
}

export function pendingPermission(entries: ChatActiveEntry[], sessionId: string | null): PermissionRequestEvent | undefined {
	for (const entry of entries) {
		if ("permission" in entry && entry.permission.session_id === sessionId) return entry.permission;
	}
}

export function sessionSubagents(entries: ChatActiveEntry[], sessionId: string | null): SubagentJob[] | undefined {
	for (const entry of entries) {
		if ("subagents" in entry && entry.session_id === sessionId) return entry.subagents;
	}
}

/** Read a snapshot, or wait for a turn or card to change. Omit the session to read only turns. */
export async function getChatActive({
	waitSeconds = 0,
	signal,
	sessionId,
}: { waitSeconds?: number; signal?: AbortSignal; sessionId?: string } = {}): Promise<ChatActiveEntry[]> {
	const query = new URLSearchParams();
	if (waitSeconds > 0) query.set("wait_s", String(Math.round(waitSeconds)));
	if (sessionId) query.set("session_id", sessionId);
	const search = query.toString();
	const response = await fetch(`/chat/active${search ? `?${search}` : ""}`, { headers: authHeaders(), signal });
	if (!response.ok) throw await failure(response);
	const body = (await response.json()) as unknown;
	if (!Array.isArray(body)) return [];
	return body.filter((item): item is ChatActiveEntry => {
		if (typeof item !== "object" || item === null) return false;
		if ("subagents" in item || "settled_turn_revision" in item) {
			if (sessionId === undefined || !("session_id" in item) || item.session_id !== sessionId) return false;
			return "subagents" in item
				? Array.isArray(item.subagents)
				: typeof item.settled_turn_revision === "number" && Number.isSafeInteger(item.settled_turn_revision) && item.settled_turn_revision > 0;
		}
		if ("user_input" in item || "permission" in item) {
			const request = ("user_input" in item ? item.user_input : item.permission) as CardIdentity | null;
			return (
				typeof request === "object" && request !== null && typeof request.request_id === "number" &&
				typeof request.session_id === "string" && request.session_id === sessionId
			);
		}
		return typeof (item as ActiveTurn).session_id === "string" && typeof (item as ActiveTurn).turn_id === "string";
	});
}

/**
 * Stop one turn.
 *
 * `sessionId` names the session and `requestId` the turn, so the daemon stops the
 * turn this tab started rather than whatever session happens to be open. Without
 * `requestId` it stops the whole session, which is what `/stop-all` is for.
 */
export async function stopChat(sessionId: string, requestId?: string): Promise<void> {
	const response = await fetch("/chat/stop", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify(requestId ? { session_id: sessionId, request_id: requestId } : { session_id: sessionId }),
	});
	if (!response.ok) throw new Error(`stop chat failed: ${response.status}`);
}

/** Stop every running turn, in every session (`/stop-all`). */
export async function stopAllChat(): Promise<{ stopped: boolean; turns: string[] }> {
	const response = await fetch("/chat/stop-all", {
		method: "POST",
		headers: authHeaders(),
	});
	if (!response.ok) throw new Error(`stop all chats failed: ${response.status}`);
	return (await response.json()) as { stopped: boolean; turns: string[] };
}

/**
 * Read a nanopi SSE stream: split on blank lines, decode each `data:` payload.
 * Both `/chat` and `/chat/attach` use it, so a tab following a run another tab
 * started sees exactly the events the owner sees.
 */
async function readSse(
	response: Response,
	onEvent: (event: SSEEvent) => void,
	signal?: AbortSignal,
): Promise<boolean> {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("chat response has no body");
	const decoder = new TextDecoder();
	let buffer = "";
	let terminal = false;

	const emit = (event: SSEEvent) => {
		if (event.type === "done" || event.type === "stopped" || event.type === "error") terminal = true;
		onEvent(event);
	};
	const flush = (part: string) => {
		const dataLine = part.split("\n").find((line) => line.startsWith("data:"));
		if (!dataLine) return;
		const json = dataLine.slice("data:".length).trim();
		if (!json) return;
		try {
			emit(JSON.parse(json) as SSEEvent);
		} catch {
			/* keepalive or partial line */
		}
	};

	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		const parts = buffer.split("\n\n");
		buffer = parts.pop() ?? "";
		for (const part of parts) flush(part);
	}
	if (buffer.trim()) flush(buffer);

	if (signal?.aborted) {
		const error = new Error("chat stream aborted");
		error.name = "AbortError";
		throw error;
	}
	return terminal;
}

export async function streamChat(
	body: StreamChatBody,
	onEvent: (event: SSEEvent) => void,
	signal?: AbortSignal,
): Promise<void> {
	const response = await fetch("/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify(body),
		signal,
	});
	if (!response.ok) throw await failure(response);
	if (!(await readSse(response, onEvent, signal))) throw new Error("chat stream ended before a terminal event");
}

/**
 * Follow the turn already running in a session, as a tab reopened mid-turn does.
 * The event shape is the same as `/chat`, but this stream never owns the turn:
 * closing it leaves the run going. A 404 means the turn settled between the
 * caller listing it and opening the stream, so the caller just reloads.
 */
export async function attachChat(
	sessionId: string,
	onEvent: (event: SSEEvent) => void,
	signal?: AbortSignal,
): Promise<boolean> {
	const query = new URLSearchParams({ session_id: sessionId });
	const response = await fetch(`/chat/attach?${query}`, {
		headers: authHeaders(),
		signal,
	});
	if (response.status === 404) return false;
	if (!response.ok) throw await failure(response);
	await readSse(response, onEvent, signal);
	return true;
}

export async function respondPermission(
	sessionId: string,
	requestId: number,
	decision: "allow" | "deny" | "allow_session" | "allow_once" | "ai_decide" | "explain",
): Promise<void> {
	const response = await fetch("/chat/permission", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify({ session_id: sessionId, request_id: requestId, decision }),
	});
	const body = await readJson<{ success: boolean; error?: string }>(response);
	if (!body.success) throw new Error(body.error ?? "chat runtime did not accept the permission answer");
}

export type UserInputResponse =
	| UserInputResponseBody
	| { responses: UserInputResponseBody[] };

export type UserInputAnswer =
	| ({ request_id: number } & UserInputResponseBody)
	| { request_id: number; responses: UserInputResponseBody[] };

export async function postChatUserInput(
	sessionId: string,
	answer: UserInputAnswer,
): Promise<{ accepted: boolean }> {
	const response = await fetch("/chat/user-input", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify({ session_id: sessionId, ...answer }),
	});
	if (!response.ok) throw new Error(`answer user input failed: ${response.status}`);
	const result = (await response.json()) as { accepted: boolean; error?: string };
	if (!result.accepted) throw new Error(result.error ?? "chat runtime did not accept the answer");
	return result;
}

export interface McpServerInfo {
	name: string;
	status: string;
	tool_count?: number;
	error?: string;
	transport?: string;
	source?: string;
}

export interface McpStatusInfo {
	/** True when the workspace loaded or is configured to load mcp-lite. */
	available: boolean;
	unavailable_reason?: "not_built" | "not_loaded";
	servers: McpServerInfo[];
	trusted?: boolean;
	blocked?: string[];
}

export async function getMcpStatus(projectHash?: string): Promise<McpStatusInfo> {
	const query = projectHash ? `?${new URLSearchParams({ project_hash: projectHash })}` : "";
	const response = await fetch(`/mcp/status${query}`, { headers: authHeaders() });
	return readJson<McpStatusInfo>(response);
}

export interface SkillInfo {
	name: string;
	description: string;
}

export async function getSkills(): Promise<SkillInfo[]> {
	const response = await fetch("/skills", { headers: authHeaders() });
	return readJson<SkillInfo[]>(response);
}

export interface FsListResult {
	path: string;
	dirs: string[];
	files?: string[];
}

export async function listDir(path: string): Promise<FsListResult> {
	const response = await fetch(`/fs/list?path=${encodeURIComponent(path)}`, {
		headers: authHeaders(),
	});
	return readJson<FsListResult>(response);
}

export interface FileContent {
	path: string;
	size: number;
	binary: boolean;
	content: string;
	version?: string;
	truncated: boolean;
}

export async function readFile(path: string): Promise<FileContent> {
	const response = await fetch(`/fs/read?path=${encodeURIComponent(path)}`, {
		headers: authHeaders(),
	});
	return readJson<FileContent>(response);
}

/** Current git branch for a directory, or "" outside a repository. */
export async function readBranch(path: string): Promise<string> {
	try {
		const content = await readFile(`${path}/.git/HEAD`);
		const line = content.content.trim();
		const prefix = "ref: refs/heads/";
		return line.startsWith(prefix) ? line.slice(prefix.length) : line.slice(0, 7);
	} catch {
		return "";
	}
}

export async function writeFile(
	path: string,
	content: string,
	expectedVersion: string,
	saveMode?: "in_place",
): Promise<{ path: string; size: number; version: string; truncated: boolean }> {
	const response = await fetch("/fs/write", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify({ path, content, expected_version: expectedVersion, save_mode: saveMode }),
	});
	return readJson(response);
}

export interface ProviderInfo {
	name: string;
	type: string;
	provider: string;
	model: string;
	base_url?: string;
	has_api_key?: boolean;
	is_default?: boolean;
}

export interface ProviderAccountInfo {
	id: string;
	provider: string;
	display_name?: string;
	/** Listing protocol (`openai` / `anthropic`): which path and header `/providers/discover-models` probes. */
	type: string;
	base_url?: string;
	has_api_key: boolean;
	model_ids: string[];
	legacy: boolean;
	managed: boolean;
	label?: string;
	preset_name?: string;
	custom?: boolean;
	discoverable?: boolean;
	probeable?: boolean;
	/** Present when the account's preset issues keys per site (China vs international). */
	site_endpoints?: { vendor: string; site?: string; global?: string };
}

export interface ProviderPresetInfo {
	id: string;
	display_name: string;
	/** Listing protocol, as on `ProviderAccountInfo`. The api id models.json gets stays on the server. */
	type: string;
	default_base_url?: string;
	requires_api_key: boolean;
	discoverable?: boolean;
	/** Set when the vendor issues keys per site, so listing picks the endpoint. */
	site_endpoints?: { vendor: string; site?: string; global?: string };
}

export interface ConfigInfo {
	path: string;
	default_provider: string;
	default_workdir?: string;
	providers: ProviderInfo[];
	provider_accounts?: ProviderAccountInfo[];
	provider_presets?: ProviderPresetInfo[];
	provider_protocols?: ProviderPresetInfo[];
	reasoning_effort_levels?: string[];
	/** Patterns from the CLI's `enabledModels` setting; empty means every model is offered. */
	enabled_models?: string[];
	/** Providers set up through a browser login rather than an API key. */
	oauth_providers?: OAuthProviderInfo[];
}

export async function getConfig(): Promise<ConfigInfo> {
	const response = await fetch("/config", { headers: authHeaders() });
	return readJson<ConfigInfo>(response);
}

export interface NewModelBody {
	model: string;
	display_name?: string;
	context_window?: number;
	max_tokens?: number;
	supports_vision?: boolean;
	reasoning_effort?: string;
}

export interface CreateAccountBody {
	id?: string;
	provider: string;
	display_name?: string;
	base_url?: string;
	api_key?: string;
	models: NewModelBody[];
}

export interface AccountMutationResult {
	account?: string;
	models?: string[];
	config: ConfigInfo;
}

export async function createAccount(body: CreateAccountBody): Promise<AccountMutationResult> {
	const response = await fetch("/provider-accounts", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify(body),
	});
	return readJson<AccountMutationResult>(response);
}

export async function editAccount(
	id: string,
	body: { display_name?: string; base_url?: string; api_key?: string },
): Promise<{ config: ConfigInfo }> {
	const response = await fetch(`/provider-accounts/${encodeURIComponent(id)}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify(body),
	});
	return readJson<{ config: ConfigInfo }>(response);
}

export async function deleteAccount(id: string): Promise<{ config: ConfigInfo }> {
	const response = await fetch(`/provider-accounts/${encodeURIComponent(id)}`, {
		method: "DELETE",
		headers: authHeaders(),
	});
	return readJson<{ config: ConfigInfo }>(response);
}

export async function addAccountModels(
	id: string,
	models: NewModelBody[],
): Promise<{ created: string[]; config: ConfigInfo }> {
	const response = await fetch(`/provider-accounts/${encodeURIComponent(id)}/models`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify({ models }),
	});
	return readJson<{ created: string[]; config: ConfigInfo }>(response);
}

export async function editAccountModel(
	id: string,
	modelId: string,
	body: { reasoning_effort?: string; clear_reasoning_effort?: boolean },
): Promise<{ config: ConfigInfo }> {
	const response = await fetch(
		`/provider-accounts/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}`,
		{
			method: "PATCH",
			headers: { "Content-Type": "application/json", ...authHeaders() },
			body: JSON.stringify(body),
		},
	);
	return readJson<{ config: ConfigInfo }>(response);
}

export async function deleteAccountModel(id: string, modelId: string): Promise<{ config: ConfigInfo }> {
	const response = await fetch(
		`/provider-accounts/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}`,
		{ method: "DELETE", headers: authHeaders() },
	);
	return readJson<{ config: ConfigInfo }>(response);
}

export interface DiscoveredModelInfo {
	id: string;
	name?: string;
	context_window?: number;
	max_tokens?: number;
}

export interface DiscoveredModelsResult {
	models: DiscoveredModelInfo[];
	/** The endpoint that answered, when the server probed a vendor's hosts. */
	base_url?: string;
	/** Which host answered: `cn` for the domestic site, `global` for the international one. */
	site?: "cn" | "global";
}

export async function discoverProviderModels(body: {
	type: string;
	base_url?: string;
	api_key?: string;
	/** Existing account whose saved key and base URL stand in for blank fields. */
	provider_id?: string;
	/** A preset id whose site endpoints the server probes when it has any. */
	preset?: string;
}): Promise<DiscoveredModelsResult> {
	const response = await fetch("/providers/discover-models", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify(body),
	});
	return readJson<DiscoveredModelsResult>(response);
}
