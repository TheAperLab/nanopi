"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
	type ApprovalMode,
	type ChangePreview,
	type ChatActiveEntry,
	type ImageData,
	type PermissionRequestEvent,
	type PlanItem,
	type SessionMessage,
	type SessionStats,
	type SubagentJob,
	type SSEEvent,
	type TurnStats,
	type TurnUsage,
	type UserInputRequestEvent,
	type UserInputResponse,
	ApiError,
	activeTurns,
	attachChat,
	createSession,
	getChatActive,
	getSession,
	isActiveSubagent,
	pendingPermission,
	pendingUserInput,
	postChatUserInput,
	respondPermission,
	sessionSubagents,
	setApprovalMode as putApprovalMode,
	stopChat,
	streamApprovalMode,
	streamChat,
} from "@/lib/api";
import { randomId } from "@/lib/utils";
import { t } from "@/lib/i18n";

/**
 * How long one `/chat/active` long poll parks before answering "nothing yet".
 * The daemon answers early whenever a turn starts or settles, so this only sets
 * how often an idle tab repeats the request; 30s is also the daemon's cap.
 */
const BACKGROUND_WAIT_SECONDS = 30;
/** Pause before the next long poll, after the daemon answered or the request failed. */
const BACKGROUND_RETRY_MS = 1000;

/**
 * Answers a permission card can send.
 *
 * `allow_once` runs the call the card is about and nothing else; `deny` is
 * single-shot too. `allow_session` remembers the tool, and `ai_decide` hands this
 * kind of call to the model for the rest of the session.
 */
export type PermissionAnswer = "allow" | "deny" | "allow_session" | "allow_once" | "ai_decide";

/** Asking the model to describe the call: not an answer, it pauses the prompt. */
export type PermissionRequest = PermissionAnswer | "explain";

/** Why a restored transcript reports no usage totals; see `SessionDetail`. */
export type SessionStatsUnavailable = "compacted";

export interface TextBlock {
	kind: "text";
	text: string;
}

export interface ReasoningBlock {
	kind: "reasoning";
	text: string;
}

export interface SubagentBlock {
	kind: "subagent";
	job: SubagentJob;
}

export interface ToolBlock {
	kind: "tool";
	id: string;
	name: string;
	args: unknown;
	display: string;
	output: string;
	status: "running" | "done" | "error";
	durationMs?: number;
	progress?: string;
}

export type UiBlock = TextBlock | ReasoningBlock | ToolBlock | SubagentBlock;

export interface UiMessage {
	id: string;
	role: "user" | "assistant" | "system" | "subagent";
	blocks: UiBlock[];
	/** `provider/model` that produced an assistant reply, when the transcript knows it. */
	provider?: string;
	/** What an assistant reply was billed for, once its turn settled. */
	usage?: TurnUsage;
	images?: ImageData[];
	createdAt?: number;
}

/**
 * What the turn cost, as the bubble and the session readout show it.
 *
 * This is the stream's per-turn accounting (`done.stats`): the tokens the turn
 * streamed, the tool calls it made, and how long it ran. It is not the transcript
 * usage, which also counts the summarization and title calls a turn makes on the
 * side; the two agree on ordinary turns and the transcript wins after a reload.
 */
export interface TurnCost {
	durationMs: number;
	rounds: number;
	toolCalls: number;
	usage: TurnUsage;
}

/** A turn failure the UI can show verbatim, including the provider status. */
export interface TurnError {
	message: string;
	code?: number;
	retrying: boolean;
}

export interface PendingPermission {
	sessionId: string;
	requestId: number;
	toolName: string;
	reason: string;
	/** Raw arguments of the call the card is about, shown verbatim. */
	arguments: unknown;
	/** The change an `edit`/`write` call would make; the card shows this instead of the arguments. */
	change?: ChangePreview;
	allowAllBash?: boolean;
	/** The prompt can be paused for an explanation of the call before it is answered. */
	explainable?: boolean;
	/** An explanation was asked for; the card stays up until it is answered. */
	explaining?: boolean;
}

function permissionCard(event: PermissionRequestEvent): PendingPermission {
	return {
		sessionId: event.session_id,
		requestId: event.request_id,
		toolName: event.tool_name,
		reason: event.reason,
		arguments: event.arguments,
		change: event.change,
		allowAllBash: event.allow_all_bash,
		explainable: event.explainable,
		explaining: event.explaining === true,
	};
}

interface UseChatOptions {
	projectHash: string;
	workingDir: string;
	provider: string;
	onSessionsChanged: () => void;
	onTurnDone?: () => void;
	/** Thinking level recorded in a loaded transcript; the picker adopts it. */
	onThinkingLevel?: (level: string | undefined) => void;
}

function fromSessionMessages(messages: SessionMessage[]): UiMessage[] {
	const out: UiMessage[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			out.push({
				id: randomId(),
				role: "user",
				blocks: message.content ? [{ kind: "text", text: message.content }] : [],
				images: message.images,
				createdAt: message.created_at,
			});
			continue;
		}
		if (message.role === "assistant") {
			const blocks: UiBlock[] = [];
			for (const text of message.reasoning ?? []) blocks.push({ kind: "reasoning", text });
			if (message.content) blocks.push({ kind: "text", text: message.content });
			for (const call of message.tool_calls ?? []) {
				blocks.push({
					kind: "tool",
					id: call.id,
					name: call.name,
					args: call.arguments,
					display: call.display,
					output: "",
					status: "done",
				});
			}
			out.push({
				id: randomId(),
				role: "assistant",
				blocks,
				provider: message.provider,
				usage: message.usage,
				createdAt: message.created_at,
			});
			continue;
		}
		if (message.role === "subagent") {
			const job: SubagentJob = message.subagent ?? {
				id: randomId(),
				status: "completed",
				elapsed: "",
				scope: "subagent",
				detail: "",
				report: message.content,
			};
			out.push({
				id: randomId(),
				role: "subagent",
				blocks: [{ kind: "subagent", job: { ...job, report: message.content || job.report } }],
				createdAt: message.created_at,
			});
			continue;
		}
		if (message.role === "tool") {
			const block: ToolBlock = {
				kind: "tool",
				id: message.tool_result?.call_id ?? randomId(),
				name: "tool",
				args: "",
				display: "",
				output: message.content,
				status: message.tool_result?.success === false ? "error" : "done",
			};
			for (let index = out.length - 1; index >= 0; index -= 1) {
				const candidate = out[index];
				if (candidate.role !== "assistant") continue;
				const existing = candidate.blocks.find(
					(item): item is ToolBlock =>
						item.kind === "tool" && item.id === message.tool_result?.call_id,
				);
				if (existing) {
					existing.output = message.content;
					existing.status = message.tool_result?.success === false ? "error" : "done";
					break;
				}
			}
			continue;
		}
		if (message.content && !message.synthetic) {
			out.push({
				id: randomId(),
				role: "system",
				blocks: [{ kind: "text", text: message.content }],
				createdAt: message.created_at,
			});
		}
	}
	return out;
}

function updateLastAssistant(
	messages: UiMessage[],
	update: (blocks: UiBlock[]) => UiBlock[],
): UiMessage[] {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message.role !== "assistant") continue;
		const copy = [...messages];
		copy[index] = { ...message, blocks: update(message.blocks) };
		return copy;
	}
	return messages;
}

/** Attach the settled turn's cost to the reply it produced. */
function attachTurnCost(messages: UiMessage[], cost: TurnCost): UiMessage[] {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message.role !== "assistant") continue;
		const copy = [...messages];
		copy[index] = { ...message, usage: cost.usage };
		return copy;
	}
	return messages;
}

/** The stream's `done.stats` in the shape the bubble reads. */
function turnCostOf(stats: TurnStats): TurnCost {
	return {
		durationMs: stats.duration_ms,
		rounds: stats.rounds,
		toolCalls: stats.tool_calls,
		usage: {
			input: stats.prompt_tokens,
			output: stats.completion_tokens,
			cache_read: stats.cached_tokens,
			cache_write: 0,
			// The stream carries no per-call price; a reload from the transcript
			// fills it in from what the provider actually reported.
			cost: 0,
			context: stats.prompt_tokens + stats.cached_tokens,
		},
	};
}

function appendStreamBlock(
	blocks: UiBlock[],
	kind: "text" | "reasoning",
	text: string,
): UiBlock[] {
	const last = blocks[blocks.length - 1];
	if (last && last.kind === kind) {
		const copy = [...blocks];
		copy[copy.length - 1] = { ...last, text: last.text + text };
		return copy;
	}
	return [...blocks, { kind, text }];
}

function finishTool(
	blocks: UiBlock[],
	event: { id: string; name: string; output: string; success: boolean; duration_ms: number },
): UiBlock[] {
	const index = blocks.findIndex((block) => block.kind === "tool" && block.id === event.id);
	const block = index < 0
		? { kind: "tool" as const, id: event.id, name: event.name, args: "", display: "" }
		: (blocks[index] as ToolBlock);
	const copy = [...blocks];
	copy[index < 0 ? copy.length : index] = {
		...block,
		output: event.output,
		status: event.success ? "done" : "error",
		durationMs: event.duration_ms,
	};
	return copy;
}

/** Normalize a thrown transport/HTTP failure into the banner shape. */
function turnErrorFrom(cause: unknown): TurnError {
	const message = cause instanceof Error ? cause.message : String(cause);
	const code =
		typeof (cause as { status?: unknown })?.status === "number"
			? ((cause as { status: number }).status as number)
			: undefined;
	return { message, code, retrying: false };
}

export function useChat({
	projectHash,
	workingDir,
	provider,
	onSessionsChanged,
	onTurnDone,
	onThinkingLevel,
}: UseChatOptions) {
	const [sessionId, setSessionId] = useState<string | null>(null);
	const [messages, setMessages] = useState<UiMessage[]>([]);
	const [streaming, setStreaming] = useState(false);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<TurnError | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [permission, setPermission] = useState<PendingPermission | null>(null);
	const [userInput, setUserInput] = useState<UserInputRequestEvent | null>(null);
	const [plan, setPlan] = useState<PlanItem[]>([]);
	/** Live subagent jobs, mirrored from the daemon's widget snapshots. */
	const [subagents, setSubagents] = useState<SubagentJob[]>([]);
	const [approvalMode, setApprovalModeState] = useState<ApprovalMode>("standard");
	// Session usage as the transcript counts it; undefined until a reply exists.
	const [stats, setStats] = useState<SessionStats | undefined>(undefined);
	// Why a restored transcript cannot report totals (it compacted); the read path
	// knows the answer the open session does, so the readout says so instead.
	const [statsUnavailable, setStatsUnavailable] = useState<SessionStatsUnavailable | undefined>(undefined);
	// The settled turn's accounting, shown in the composer dock until the next send.
	const [lastCost, setLastCost] = useState<TurnCost | null>(null);

	const abortRef = useRef<AbortController | null>(null);
	// Stream of a turn this tab did not start (reopened mid-run). Detaching it
	// never stops the run: only the tab that started a turn owns its abort.
	const attachAbortRef = useRef<AbortController | null>(null);
	const requestIdRef = useRef<string | null>(null);
	const sessionIdRef = useRef<string | null>(null);
	const creatingSessionRef = useRef(false);
	const [creatingSession, setCreatingSession] = useState(false);
	const generationRef = useRef(0);
	const loadedTurnRevisionRef = useRef(0);
	const artifactRef = useRef<{ lang: string; buffer: string } | null>(null);
	const setCurrentSession = useCallback((id: string | null) => {
		sessionIdRef.current = id;
		setSessionId(id);
	}, []);

	const detachStream = useCallback(() => {
		creatingSessionRef.current = false;
		setCreatingSession(false);
		const alias = requestIdRef.current;
		const owner = sessionIdRef.current;
		abortRef.current?.abort();
		abortRef.current = null;
		attachAbortRef.current?.abort();
		attachAbortRef.current = null;
		requestIdRef.current = null;
		// Stop only the turn this hook started: the daemon matches the request id
		// (and the session that owns it), so leaving this session no longer aborts a
		// turn another tab is streaming there.
		if (alias) void stopChat(owner ?? "", alias).catch(() => {});
	}, []);

	const syncSessionActivity = useCallback((entries: ChatActiveEntry[], id: string | null) => {
		const asked = pendingUserInput(entries, id);
		const gated = pendingPermission(entries, id);
		const jobs = sessionSubagents(entries, id);
		setSubagents((current) => jobs ?? (current.length > 0 ? [] : current));
		setUserInput((current) =>
			asked && current?.request_id === asked.request_id ? current : (asked ?? null),
		);
		setPermission((current) => {
			if (!gated) return null;
			if (current?.requestId === gated.request_id && current.explaining === (gated.explaining === true)) return current;
			return permissionCard(gated);
		});
		return asked !== undefined || gated !== undefined || (jobs?.some(isActiveSubagent) ?? false);
	}, []);

	const loadSession = useCallback(
		async (id: string, followRunning = true) => {
			if (!projectHash) return;
			const generation = generationRef.current + 1;
			generationRef.current = generation;
			detachStream();
			setStreaming(false);
			if (followRunning) {
				setPermission(null);
				setUserInput(null);
				setError(null);
			}
			setPlan([]);
			if (sessionIdRef.current !== id) setSubagents([]);
			setLastCost(null);
			artifactRef.current = null;
			// A settlement refresh already has a transcript on screen.
			setLoading(followRunning);
			setCurrentSession(id);
			try {
				const [detail, entries] = await Promise.all([
					getSession(projectHash, id),
					followRunning ? getChatActive({ sessionId: id }) : [],
				]);
				if (generationRef.current !== generation) return;
				setCurrentSession(detail.id);
				// The watcher owns live activity while a background refresh reads history.
				if (followRunning) syncSessionActivity(entries, detail.id);
				loadedTurnRevisionRef.current = detail.settled_turn_revision ?? 0;
				setMessages(fromSessionMessages(detail.messages));
				setStats(detail.stats);
				setStatsUnavailable(detail.stats_unavailable);
				// The plan is a tool detail the transcript does not carry per message,
				// so the backend derives it from the log; without it a reloaded
				// session would stay plan-less until the next todo call.
				setPlan(detail.plan ?? []);
				// A transcript carries its own thinking level; show the one the
				// resumed session will actually use instead of the previous model's.
				onThinkingLevel?.(detail.thinking_level);
				const url = new URL(window.location.href);
				url.searchParams.set("session", detail.id);
				window.history.replaceState(null, "", url.toString());
				// History is ready. Following SSE is streaming, not loading; the
				// loading placeholder would cover both history and new deltas.
				setLoading(false);
				// A turn that outlived the tab is running on the daemon now. Stream it
				// into a fresh bubble instead of leaving a stopped-looking transcript.
				const running = followRunning
					? activeTurns(entries).find((item) => item.session_id === detail.id)
					: undefined;
				if (running) {
					const controller = new AbortController();
					attachAbortRef.current = controller;
					setMessages((current) => [
						...current,
						{ id: randomId(), role: "assistant", blocks: [], createdAt: Date.now() },
					]);
					setStreaming(true);
					try {
						await attachChat(detail.id, (event) => onSseEvent(event, generation), controller.signal);
					} catch {
						/* a dropped follow just reloads below */
					} finally {
						if (generationRef.current === generation) {
							attachAbortRef.current = null;
							setStreaming(false);
						}
					}
					// The stream ended (settled or dropped): reload the transcript it
					// wrote, so the final text, plan and usage all land.
					if (generationRef.current === generation) {
						// Reload the settled transcript, but never re-attach here: if the
						// user pressed Stop, the run is still going on its owner's tab.
						await loadSession(id, false);
					}
					return;
				}
			} catch (cause) {
				// The watcher retries background refreshes on the next activity poll.
				if (followRunning && generationRef.current === generation) {
					setError(turnErrorFrom(cause));
				}
			} finally {
				if (generationRef.current === generation) setLoading(false);
			}
		},
		[projectHash, setCurrentSession, detachStream, onThinkingLevel, syncSessionActivity],
	);

	const newSession = useCallback(() => {
		generationRef.current += 1;
		loadedTurnRevisionRef.current = 0;
		detachStream();
		setLoading(false);
		setStreaming(false);
		setPermission(null);
		setUserInput(null);
		setPlan([]);
		setSubagents([]);
		setError(null);
		setStats(undefined);
		setStatsUnavailable(undefined);
		setLastCost(null);
		artifactRef.current = null;
		setMessages([]);
		setCurrentSession(null);
		try {
			const url = new URL(window.location.href);
			url.searchParams.delete("session");
			window.history.replaceState(null, "", url.toString());
		} catch {
			/* ignore */
		}
	}, [setCurrentSession, detachStream]);

	const onSseEvent = (event: SSEEvent, generation: number): void => {
		if (generationRef.current !== generation) return;
		if (
			(event.type === "done" || event.type === "stopped") &&
			event.settled_turn_revision === loadedTurnRevisionRef.current + 1
		) {
			// A gap means the stream skipped an earlier turn from another tab.
			loadedTurnRevisionRef.current = event.settled_turn_revision;
		}
		switch (event.type) {
			case "session_assigned": {
				setCurrentSession(event.session_id);
				try {
					const url = new URL(window.location.href);
					url.searchParams.set("session", event.session_id);
					window.history.replaceState(null, "", url.toString());
				} catch {
					/* ignore */
				}
				break;
			}
			case "text":
				setMessages((current) =>
					updateLastAssistant(current, (blocks) =>
						appendStreamBlock(blocks, "text", event.content),
					),
				);
				break;
			case "reasoning":
				setMessages((current) =>
					updateLastAssistant(current, (blocks) =>
						appendStreamBlock(blocks, "reasoning", event.content),
					),
				);
				break;
			case "subagents":
				setSubagents(event.jobs);
				break;
			case "subagent_report": {
				const reported = event.message;
				const job: SubagentJob = reported.subagent ?? {
					id: randomId(),
					status: "completed",
					elapsed: "",
					scope: "subagent",
					detail: "",
					report: reported.content,
				};
				setMessages((current) => [
					...current,
					{
						id: randomId(),
						role: "subagent",
						blocks: [{ kind: "subagent", job: { ...job, report: reported.content || job.report } }],
					},
				]);
				break;
			}
			case "tool_start":
				setMessages((current) =>
					updateLastAssistant(current, (blocks) => [
						...blocks,
						{
							kind: "tool",
							id: event.id,
							name: event.name,
							args: event.arguments,
							display: "",
							output: "",
							status: "running",
						},
					]),
				);
				break;
			case "tool_output":
				setMessages((current) =>
					updateLastAssistant(current, (blocks) =>
						blocks.map((block) =>
							block.kind === "tool" && block.id === event.id && block.status === "running"
								? { ...block, output: event.output }
								: block,
						),
					),
				);
				break;
			case "tool_progress":
				setMessages((current) =>
					updateLastAssistant(current, (blocks) => {
						for (let index = blocks.length - 1; index >= 0; index -= 1) {
							const block = blocks[index];
							if (block.kind === "tool" && block.id === event.id) {
								const copy = [...blocks];
								copy[index] = { ...block, progress: event.progress };
								return copy;
							}
						}
						return blocks;
					}),
				);
				break;
			case "tool_result":
				// Plan snapshots ride on the todo tool's result; keep the
				// latest one instead of deriving it from the transcript.
				if (event.plan) setPlan(event.plan);
				setMessages((current) =>
					updateLastAssistant(current, (blocks) => finishTool(blocks, event)),
				);
				break;
			case "artifact_start":
				artifactRef.current = { lang: event.language ?? "", buffer: "" };
				break;
			case "artifact_content":
				if (artifactRef.current) artifactRef.current.buffer += event.content;
				break;
			case "artifact_end": {
				const artifact = artifactRef.current;
				artifactRef.current = null;
				if (!artifact) break;
				const fence = "```";
				const block = `\n\n${fence}${artifact.lang}\n${artifact.buffer}\n${fence}\n\n`;
				setMessages((current) =>
					updateLastAssistant(current, (blocks) =>
						appendStreamBlock(blocks, "text", block),
					),
				);
				break;
			}
			case "command_output":
				setMessages((current) =>
					updateLastAssistant(current, (blocks) =>
						appendStreamBlock(blocks, "text", `\n\n${event.text}\n\n`),
					),
				);
				break;
			case "permission_request":
				if (event.session_id === sessionIdRef.current) setPermission(permissionCard(event));
				break;
			case "permission_explained":
			case "permission_resolved":
				if (event.session_id === sessionIdRef.current) {
					setPermission((pending) => {
						if (pending?.requestId !== event.request_id) return pending;
						return event.type === "permission_resolved" ? null : { ...pending, explaining: true };
					});
				}
				break;
			case "user_input_request":
				if (event.session_id === sessionIdRef.current) setUserInput(event);
				break;
			case "user_input_resolved":
				if (event.session_id === sessionIdRef.current) {
					setUserInput((pending) => (pending?.request_id === event.request_id ? null : pending));
				}
				break;
			case "warning":
				setNotice(event.message);
				break;
			case "persistence_warning":
				setNotice(event.message);
				break;
			case "rate_limited":
				setNotice(event.message ?? t("请求过于频繁，请稍后再试"));
				break;
			case "error":
				// The backend forwards the provider status; show it as is.
				// `retrying` means the runtime may recover, which the
				// composer reflects instead of a stuck "thinking" state.
				setError({
					message: event.message,
					code: event.code,
					retrying: event.retrying === true,
				});
				break;
			case "retry":
				setNotice(
					`${t("重试中")} (${event.attempt}/${event.max_attempts}) · ${event.message}`,
				);
				break;
			case "session_usage":
				setStats(event.stats);
				setStatsUnavailable(undefined);
				break;
			case "stopped":
				setStreaming(false);
				break;
			case "done":
				if (event.stats) {
					const cost = turnCostOf(event.stats);
					setLastCost(cost);
					setMessages((current) => attachTurnCost(current, cost));
				}
				setStreaming(false);
				window.setTimeout(onSessionsChanged, 250);
				if (event.stop_reason === "error" && event.message) {
					setError({ message: event.message, code: event.code, retrying: false });
				}
				onTurnDone?.();
				break;
			default:
				break;
		}
	};

	/**
	 * Mirror the daemon run mode. The mode lives in the process, not in this tab,
	 * so the highlight follows the engine: the settings page switches it, and a
	 * turn can switch it too (plan mode ends with an approval prompt). The stream
	 * seeds from the current mode and keeps following from there.
	 */
	useEffect(() => {
		const controller = new AbortController();
		// The mode is a display detail: a dropped stream must not raise a banner.
		void streamApprovalMode((event) => setApprovalModeState(event.mode), controller.signal).catch(() => {});
		return () => controller.abort();
	}, []);

	/**
	 * Switch the run mode. The optimistic update keeps the button responsive, and
	 * the reply (or the stream) settles the state when the daemon disagrees.
	 */
	const setApprovalMode = useCallback((mode: ApprovalMode) => {
		setApprovalModeState(mode);
		void putApprovalMode(mode)
			.then((applied) => setApprovalModeState(applied))
			.catch((cause: unknown) => setError(turnErrorFrom(cause)));
	}, []);

	const canStartSend = useCallback(
		() => !loading && !streaming && !creatingSessionRef.current && !abortRef.current && !attachAbortRef.current,
		[loading, streaming],
	);

	const send = useCallback(
		async (text: string, images: ImageData[] = [], onAccepted?: () => void) => {
			const message = text.trim() ? text : "";
			if ((!message && images.length === 0) || !canStartSend()) return;
			const generation = generationRef.current + 1;
			generationRef.current = generation;
			setError(null);
			setNotice(null);
			// The previous turn's cost belongs to the previous turn; the next reply
			// brings its own.
			setLastCost(null);
			artifactRef.current = null;

			let targetSession = sessionIdRef.current;
			if (!targetSession) {
				creatingSessionRef.current = true;
				setCreatingSession(true);
				try {
					const created = await createSession(workingDir || undefined);
					if (generationRef.current !== generation) return;
					targetSession = created.id;
					setCurrentSession(created.id);
					const url = new URL(window.location.href);
					url.searchParams.set("session", created.id);
					window.history.replaceState(null, "", url.toString());
					onSessionsChanged();
				} catch (cause) {
					if (generationRef.current === generation) setError(turnErrorFrom(cause));
					return;
				} finally {
					if (generationRef.current === generation) {
						creatingSessionRef.current = false;
						setCreatingSession(false);
					}
				}
			}

			const now = Date.now();
			setMessages((previous) => [
				...previous,
				{
					id: randomId(),
					role: "user",
					blocks: message ? [{ kind: "text", text: message }] : [],
					images: images.length ? images : undefined,
					createdAt: now,
				},
				{ id: randomId(), role: "assistant", blocks: [], createdAt: now },
			]);
			setStreaming(true);

			const controller = new AbortController();
			abortRef.current = controller;
			const requestId = randomId();
			requestIdRef.current = requestId;
			let accepted = false;

			try {
				await streamChat(
					{
						message,
						session_id: targetSession ?? undefined,
						request_id: requestId,
						working_dir: workingDir || undefined,
						provider: provider || undefined,
						images: images.length ? images : undefined,
						approval_mode: approvalMode,
					},
					(event: SSEEvent) => {
						if (generationRef.current !== generation) return;
						if (!accepted && event.type === "session_assigned") {
							accepted = true;
							onAccepted?.();
						}
						onSseEvent(event, generation);
					},
					controller.signal,
				);
			} catch (cause) {
				const aborted = cause instanceof Error && cause.name === "AbortError";
				if (!aborted && generationRef.current === generation) {
					const message = cause instanceof Error ? cause.message : String(cause);
					// The lock is per session, so a 409 here means another tab is running
					// *this* session: the prompt was not sent. Say so, and drop the empty
					// exchange that the optimistic update added.
					if (cause instanceof ApiError && cause.status === 409) {
						if (cause.code !== "stopped") {
							setError({ ...turnErrorFrom(cause), message: t("该会话正在另一处运行，请等它结束或先停止") });
						}
						setMessages((current) => current.slice(0, -2));
					} else {
						setError(turnErrorFrom(cause));
						setMessages((current) => accepted
							? updateLastAssistant(current, (blocks) =>
								appendStreamBlock(blocks, "text", `\n\n${t("连接中断：")}${message}`),
							)
							: current.slice(0, -2));
					}
				}
			} finally {
				if (generationRef.current === generation) {
					setStreaming(false);
					if (abortRef.current === controller) abortRef.current = null;
					if (requestIdRef.current === requestId) requestIdRef.current = null;
				}
			}
		},
		[
			approvalMode,
			canStartSend,
			onSessionsChanged,
			onTurnDone,
			provider,
			setCurrentSession,
			workingDir,
		],
	);

	/**
	 * Follow a turn this tab did not ask for.
	 *
	 * A turn can settle between activity polls. Compare the latest settled turn
	 * with the transcript already on screen and refresh once the session is idle.
	 *
	 * The poll also keeps this session's cards and subagent progress current between turns.
	 */
	useEffect(() => {
		if (streaming || loading) return;
		let cancelled = false;
		let refreshing = false;
		let timer: number | undefined;
		const controller = new AbortController();
		let waitSeconds = 0;
		const tick = () => {
			const generation = generationRef.current;
			const request = getChatActive({ waitSeconds, signal: controller.signal, sessionId: sessionId ?? undefined });
			void request
				.then((entries) => {
					if (
						cancelled || generation !== generationRef.current || sessionId !== sessionIdRef.current ||
						abortRef.current || attachAbortRef.current
					) return;
					// A turn in another session is not this tab's business: the daemon runs
					// sessions in parallel, so only what happens *here* may reload the view.
					const mine = sessionIdRef.current;
					const settlement = entries.find((entry) => "settled_turn_revision" in entry);
					// Refresh promptly while there is a pending card or an active job.
					waitSeconds = syncSessionActivity(entries, mine) ? 0 : BACKGROUND_WAIT_SECONDS;
					if (
						!refreshing && mine !== null && settlement?.session_id === mine &&
						settlement.settled_turn_revision > loadedTurnRevisionRef.current &&
						!activeTurns(entries).some((turn) => turn.session_id === mine)
					) {
						refreshing = true;
						void loadSession(mine, false).finally(() => {
							refreshing = false;
						});
						onSessionsChanged();
					}
				})
				.catch(() => {
					/* a watch that drops is not worth a banner; the next one re-establishes it */
				})
				.finally(() => {
					if (!cancelled) timer = window.setTimeout(tick, BACKGROUND_RETRY_MS);
				});
		};
		timer = window.setTimeout(tick, 0);
		return () => {
			cancelled = true;
			controller.abort();
			if (timer !== undefined) window.clearTimeout(timer);
		};
	}, [streaming, loading, sessionId, loadSession, onSessionsChanged, syncSessionActivity]);

	/**
	 * Stop this tab's turn, and only this tab's: the daemon matches the request id
	 * inside the session, so a second tab looking at the same session keeps running.
	 */
	const stop = useCallback(async () => {
		const alias = requestIdRef.current;
		const owner = sessionIdRef.current ?? "";
		abortRef.current?.abort();
		abortRef.current = null;
		// A followed turn is stopped by detaching this tab's view; the run itself
		// belongs to the tab that started it, so there is no request id to stop.
		attachAbortRef.current?.abort();
		attachAbortRef.current = null;
		requestIdRef.current = null;
		setStreaming(false);
		setPermission(null);
		setUserInput(null);
		if (!alias) return;
		try {
			await stopChat(owner, alias);
		} catch {
			/* the stream is already detached */
		}
		onSessionsChanged();
	}, [onSessionsChanged]);

	const answerPermission = useCallback(
		async (decision: PermissionRequest) => {
			const pending = permission;
			if (!pending || pending.sessionId !== sessionIdRef.current) return;
			const generation = generationRef.current;
			try {
				await respondPermission(pending.sessionId, pending.requestId, decision);
				setPermission((current) => {
					if (current?.requestId !== pending.requestId) return current;
					return decision === "explain" ? { ...current, explaining: true } : null;
				});
			} catch (cause) {
				if (generation === generationRef.current) setError(turnErrorFrom(cause));
			}
		},
		[permission],
	);

	const answerUserInput = useCallback(
		async (answer: UserInputResponse) => {
			const pending = userInput;
			if (!pending || pending.session_id !== sessionIdRef.current) return;
			const generation = generationRef.current;
			try {
				const body =
					"responses" in answer
						? { request_id: pending.request_id, responses: answer.responses }
						: { request_id: pending.request_id, ...answer };
				await postChatUserInput(pending.session_id, body);
				setUserInput((current) => (current?.request_id === pending.request_id ? null : current));
			} catch (cause) {
				if (generation === generationRef.current) setError(turnErrorFrom(cause));
			}
		},
		[userInput],
	);

	return {
		sessionId,
		messages,
		streaming,
		loading,
		error,
		notice,
		permission,
		userInput,
		plan,
		subagents,
		approvalMode,
		stats,
		statsUnavailable,
		lastCost,
		setApprovalMode,
		setError,
		setNotice,
		loadSession,
		newSession,
		canStartSend,
		creatingSession,
		send,
		stop,
		answerPermission,
		answerUserInput,
	};
}
