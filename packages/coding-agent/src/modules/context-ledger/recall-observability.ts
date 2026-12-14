/**
 * Observability for context recall.
 *
 * `recall_context` is the retrieval half of compaction: the summary is only as good as the
 * model's willingness to call it. Without instrumentation there is no way to tell "the model
 * never needed the old text" from "the tool was unavailable or kept failing". This module
 * watches the tool-execution events and records one aggregate per session as a custom entry,
 * so the counters survive a reload without entering the compaction summary or the recall refs.
 *
 * The watcher is purely observational: it never changes tool arguments or results, and it
 * ignores nested calls so a recall made by another tool is not mistaken for a model decision.
 */

import type { ModuleContext, ToolExecutionEndEvent, ToolExecutionStartEvent } from "../../core/modules/types.ts";
import type { SessionEntry } from "../../core/session-store.ts";

export const RECALL_OBS_CUSTOM_TYPE = "context-recall-observability";
export const RECALL_TOOL_NAME = "recall_context";

export interface RecallStats {
	calls: number;
	successes: number;
	failures: number;
	/** Number of ref strings seen across calls, including failures. */
	refs: number;
	/** Ref strings seen, newest last, capped for display. */
	recentRefs: string[];
	/** Approximate tokens restored by successful calls. */
	tokens: number;
}

export function emptyStats(): RecallStats {
	return { calls: 0, successes: 0, failures: 0, refs: 0, recentRefs: [], tokens: 0 };
}

const MAX_RECENT_REFS = 20;

function isStats(data: unknown): data is RecallStats {
	if (!data || typeof data !== "object") return false;
	const record = data as Record<string, unknown>;
	return (
		typeof record.calls === "number" &&
		typeof record.successes === "number" &&
		typeof record.failures === "number" &&
		typeof record.refs === "number" &&
		typeof record.tokens === "number" &&
		Array.isArray(record.recentRefs)
	);
}

/** Newest observability entry on the branch, or an empty record. */
export function readRecallStats(entries: readonly SessionEntry[]): RecallStats {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== RECALL_OBS_CUSTOM_TYPE) continue;
		if (isStats(entry.data)) return entry.data;
	}
	return emptyStats();
}

/** Extract the ref argument from a tool call, tolerating the `[rN]` quotes in JSON. */
function refOf(args: unknown): string {
	if (!args || typeof args !== "object") return "";
	const ref = (args as { ref?: unknown }).ref;
	return typeof ref === "string" ? ref.trim() : "";
}

/** Read the tool's history token count. An index page lists refs without restoring history. */
function tokensOfResult(result: unknown): number {
	if (!result || typeof result !== "object" || !("details" in result)) return 0;
	const details = result.details;
	if (!details || typeof details !== "object" || !("tokens" in details)) return 0;
	if ("strategy" in details && details.strategy === "index") return 0;
	const tokens = details.tokens;
	return typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
}

/**
 * Attach recall watching to a module surface. Returns a disposer so hot reload can detach.
 * The module owns persistence: `persist` is called with the new aggregate after each event.
 */
export function watchRecall(
	pi: {
		on(
			event: "tool_execution_start",
			handler: (event: ToolExecutionStartEvent, ctx: ModuleContext) => void,
		): () => void;
		on(event: "tool_execution_end", handler: (event: ToolExecutionEndEvent, ctx: ModuleContext) => void): () => void;
	},
	persist: (stats: RecallStats, ctx: ModuleContext) => void,
	log?: (message: string) => void,
): () => void {
	const active = new Map<string, string>();
	let stats = emptyStats();
	let seeded = false;
	// The module factory re-runs on reload/session switch, so in-memory counters start at zero.
	// Seed them once from the newest on-disk aggregate before counting the first event.
	const seed = (ctx: ModuleContext): void => {
		if (seeded) return;
		seeded = true;
		stats = readRecallStats(ctx.sessionManager.getEntries());
	};

	const onStart = (event: ToolExecutionStartEvent, ctx: ModuleContext): void => {
		if (event.toolName !== RECALL_TOOL_NAME || event.parentToolCallId || active.has(event.toolCallId)) return;
		seed(ctx);
		const ref = refOf(event.args);
		active.set(event.toolCallId, ref);
		stats = {
			...stats,
			calls: stats.calls + 1,
			refs: stats.refs + (ref ? 1 : 0),
			recentRefs: ref ? [...stats.recentRefs, ref].slice(-MAX_RECENT_REFS) : stats.recentRefs,
		};
		persist(stats, ctx);
		log?.(`recall_context called ref=${ref || "<empty>"}`);
	};

	const onEnd = (event: ToolExecutionEndEvent, ctx: ModuleContext): void => {
		if (event.toolName !== RECALL_TOOL_NAME || event.parentToolCallId) return;
		seed(ctx);
		const ref = active.get(event.toolCallId) ?? "";
		active.delete(event.toolCallId);
		if (event.isError) {
			stats = { ...stats, failures: stats.failures + 1 };
			log?.(`recall_context failed ref=${ref || "<empty>"}`);
		} else {
			stats = { ...stats, successes: stats.successes + 1, tokens: stats.tokens + tokensOfResult(event.result) };
			log?.(`recall_context ok ref=${ref || "<empty>"} tokens=${stats.tokens}`);
		}
		persist(stats, ctx);
	};

	const offStart = pi.on("tool_execution_start", onStart);
	const offEnd = pi.on("tool_execution_end", onEnd);
	return () => {
		offStart();
		offEnd();
	};
}

/** Human-readable summary for the /recall-observability command. */
export function formatRecallStats(stats: RecallStats): string {
	const lines = [
		`calls: ${stats.calls}`,
		`  succeeded: ${stats.successes}`,
		`  failed: ${stats.failures}`,
		`tokens restored (approx): ${stats.tokens}`,
	];
	if (stats.recentRefs.length > 0) lines.push(`recent refs: ${stats.recentRefs.join(", ")}`);
	if (stats.calls === 0) lines.push("no recall_context calls observed this session");
	return lines.join("\n");
}
