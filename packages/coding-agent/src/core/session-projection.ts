/**
 * Turning session entries into model context.
 *
 * Everything here is pure: entries in, messages out. It used to sit in `session-manager.ts`
 * next to the file I/O, so a summarizer that only wanted to walk a branch's entries had to
 * import the reader, the writer and `pi-ai/compat` with them.
 */

import type { AgentMessage } from "@nanopi/pi-agent-core";
import {
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
	createRecalledContextMessage,
} from "./messages.ts";
import type {
	CompactionEntry,
	ContextEditEntry,
	ProjectedSessionEntry,
	SessionContext,
	SessionEntry,
	SessionProjection,
} from "./session-store.ts";

export function getLatestCompactionEntry(entries: SessionEntry[]): CompactionEntry | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") {
			return entries[i] as CompactionEntry;
		}
	}
	return null;
}

/**
 * Entries on `path` recorded after its latest compaction, or undefined without one.
 * An inserted compaction precedes the entries it keeps in the tree, so path order alone
 * cannot tell kept history from newer entries. Kept entries are timestamped strictly
 * before the summary (see `appendCompaction`); later entries are at or after it.
 */
export function getEntriesAfterLatestCompaction(path: SessionEntry[]): SessionEntry[] | undefined {
	const compaction = getLatestCompactionEntry(path);
	if (!compaction) return undefined;
	const compactedAt = Date.parse(compaction.timestamp);
	return path.slice(path.indexOf(compaction) + 1).filter((entry) => Date.parse(entry.timestamp) >= compactedAt);
}

function buildEntryIndex(entries: SessionEntry[], byId?: Map<string, SessionEntry>): Map<string, SessionEntry> {
	if (byId) return byId;
	const index = new Map<string, SessionEntry>();
	for (const entry of entries) {
		index.set(entry.id, entry);
	}
	return index;
}

function buildSessionPath(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	const index = buildEntryIndex(entries, byId);
	let leaf: SessionEntry | undefined;
	if (leafId === null) {
		return [];
	}
	if (leafId) {
		leaf = index.get(leafId);
	}
	leaf ??= entries[entries.length - 1];
	if (!leaf) {
		return [];
	}

	const path: SessionEntry[] = [];
	let current: SessionEntry | undefined = leaf;
	while (current) {
		path.push(current);
		current = current.parentId ? index.get(current.parentId) : undefined;
	}
	path.reverse();
	return path;
}

function getSessionContextSettings(path: readonly SessionEntry[]): Pick<SessionContext, "thinkingLevel" | "model"> {
	let thinkingLevel: string | undefined;
	let model: SessionContext["model"] = null;
	for (let index = path.length - 1; index >= 0 && (thinkingLevel === undefined || !model); index--) {
		const entry = path[index];
		if (entry.type === "thinking_level_change") {
			thinkingLevel ??= entry.thinkingLevel;
		} else if (!model && entry.type === "model_change") {
			model = { provider: entry.provider, modelId: entry.modelId };
		} else if (!model && entry.type === "message" && entry.message.role === "assistant") {
			model = { provider: entry.message.provider, modelId: entry.message.model };
		}
	}
	return { thinkingLevel: thinkingLevel ?? "off", model };
}

/**
 * Project one selected session entry into LLM/runtime messages.
 * Plain custom entries are display/state entries and do not participate in context.
 */
export function sessionEntryToContextMessages(entry: SessionEntry): AgentMessage[] {
	if (entry.type === "message") {
		const message = entry.message;
		// Session files are parsed without validation; old versions, forks, or
		// hand-edited files can contain messages with null/missing content.
		if (message.role === "system" && message.content == null) return [{ ...message, content: "" }];
		if (
			(message.role === "user" || message.role === "assistant" || message.role === "toolResult") &&
			message.content == null
		) {
			return [{ ...message, content: [] }];
		}
		return [message];
	}
	if (entry.type === "custom_message") {
		return [
			createCustomMessage(entry.customType, entry.content ?? [], entry.display, entry.details, entry.timestamp),
		];
	}
	if (entry.type === "context_recall" && entry.content) {
		return [createRecalledContextMessage(entry.content, entry.refs, entry.sourceEntryIds, entry.timestamp)];
	}
	if (entry.type === "branch_summary" && entry.summary) {
		return [createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp)];
	}
	if (entry.type === "compaction") {
		const summary = createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp);
		return entry.systemMessage ? [entry.systemMessage, summary] : [summary];
	}
	return [];
}

/**
 * Build the active, compaction-aware session entry list.
 *
 * This follows the current leaf path. If the path contains compaction entries,
 * the latest compaction is represented by the compaction entry itself, followed
 * by the kept entries starting at firstKeptEntryId and all entries after the
 * compaction entry. Older summarized entries are omitted.
 */
export function buildContextEntries(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	return selectContextEntries(buildSessionPath(entries, leafId, byId));
}

/** Reuse an already resolved branch. Only old checkpoints keep entries before themselves. */
export function selectContextEntries(path: readonly SessionEntry[]): SessionEntry[] {
	const compactionIdx = path.findLastIndex((entry) => entry.type === "compaction");
	if (compactionIdx < 0) return [...path];
	const compaction = path[compactionIdx] as CompactionEntry;
	const contextEntries: SessionEntry[] = [compaction];
	if (compaction.firstKeptEntryId !== compaction.id && path[compactionIdx + 1]?.id !== compaction.firstKeptEntryId) {
		const firstKept = path.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
		for (let i = firstKept; i >= 0 && i < compactionIdx; i++) {
			const entry = path[i];
			if (!(entry.type === "message" && entry.message.role === "system")) contextEntries.push(entry);
		}
	}
	// A loop, not `push(...path.slice(...))`: a spread passes every entry as an argument and
	// overflows the call stack once a branch holds about 120k entries after its compaction.
	for (let i = compactionIdx + 1; i < path.length; i++) {
		contextEntries.push(path[i]);
	}
	return contextEntries;
}

function projectContextEntry(entry: SessionEntry, edit: ContextEditEntry | undefined): AgentMessage[] {
	const messages = sessionEntryToContextMessages(entry);
	if (!edit) return messages;
	const replacement = edit.replacement;
	if (replacement === null) return [];

	return messages.map((message) => {
		if (
			message.role !== "user" &&
			message.role !== "assistant" &&
			message.role !== "toolResult" &&
			message.role !== "custom"
		) {
			return message;
		}
		const content =
			(message.role === "assistant" || message.role === "toolResult") && typeof replacement.content === "string"
				? [{ type: "text" as const, text: replacement.content }]
				: replacement.content;
		return { ...message, content } as AgentMessage;
	});
}

/** Build provenance-preserving, compaction-aware model context. */
export function buildSessionProjection(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionProjection {
	return projectSessionPath(buildSessionPath(entries, leafId, byId));
}

export function projectSessionPath(path: readonly SessionEntry[]): SessionProjection {
	const { thinkingLevel, model } = getSessionContextSettings(path);
	const contextEntries = selectContextEntries(path);
	const edits = new Map<string, ContextEditEntry>();
	for (const entry of contextEntries) {
		if (entry.type === "context_edit") edits.set(entry.targetId, entry);
	}
	const projectedEntries = contextEntries.map(
		(sourceEntry, index): ProjectedSessionEntry => ({
			sourceEntry,
			// buildContextEntries() may retain an older compaction entry because its
			// raw ID lies inside the newest retained range. Only the newest compaction
			// at index zero contributes a checkpoint and summary.
			messages:
				sourceEntry.type === "compaction" && index > 0
					? []
					: projectContextEntry(sourceEntry, edits.get(sourceEntry.id)),
		}),
	);
	return {
		entries: projectedEntries,
		messages: projectedEntries.flatMap((entry) => entry.messages),
		thinkingLevel,
		model,
	};
}

/** Build the finalized model context from the canonical session projection. */
export function buildSessionContext(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionContext {
	const { messages, thinkingLevel, model } = buildSessionProjection(entries, leafId, byId);
	return { messages, thinkingLevel, model };
}
