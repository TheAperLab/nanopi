/**
 * Compaction barrel: the session machinery and the Codex-style compaction
 * module both live under `core/compaction/`.
 *
 * `export *` on purpose. A hand-written whitelist here silently dropped `getSummarizationFailure`
 * and nothing failed: only `compaction-core.ts` and `branch-summarization-core.ts` import it, and they import
 * the source file, so no test ever reached the barrel. A list can only be as complete as its last
 * audit; `export *` follows the source files by construction.
 *
 * The cost of this barrel is held by `scripts/check-entry-graphs.mjs` (budget 60) instead of by the
 * shape of the re-export line.
 */

import { Text } from "@nanopi/pi-tui";
import type {
	ModuleActionsSurface,
	ModuleContext,
	ModuleEventsSurface,
	ModuleRenderingSurface,
	ModuleToolsSurface,
	SessionBeforeCompactEvent,
	SessionBeforeCompactResult,
} from "../modules/types.ts";
import type { SessionEntry } from "../session-store.ts";
import { appendPinnedRequest, DEFAULT_USER_RETAIN_TOKENS, runCodexCompaction } from "./compact.ts";
import type { CompactionResult } from "./compaction-core.ts";
import {
	DEFAULT_RECALL_MAX_TOKENS,
	describeRecallRegions,
	formatRecallIndexPage,
	RECALL_DETAILS_KEY,
	type RecallRegion,
} from "./recall.ts";
import { registerRecallTool } from "./recall-tool.ts";

export * from "./branch-summarization-core.ts";
export * from "./citations.ts";
export * from "./compact.ts";
export * from "./compaction-core.ts";
export * from "./prompt.ts";
export * from "./recall.ts";
export * from "./recall-tool.ts";
export * from "./utils-core.ts";

/** TUI-only entry type for the post-compaction warning. */
const WARNING_ENTRY = "compaction:warning";

/** Drop null-valued provider headers; the summarization call wants plain strings. */
function normalizeHeaders(headers: Record<string, string | null> | undefined): Record<string, string> | undefined {
	if (!headers) return undefined;
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (typeof value === "string") out[key] = value;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** Codex's post-compaction warning (`codex-rs/core/src/compact.rs`). */
const COMPACTION_WARNING =
	"Heads up: long threads and multiple compactions can cause the model to be less accurate. Start a new thread when possible to keep threads small and targeted.";

export default function compactionExtension(
	pi: ModuleEventsSurface & ModuleActionsSurface & ModuleRenderingSurface & ModuleToolsSurface,
): void {
	const config = { userRetainTokens: DEFAULT_USER_RETAIN_TOKENS };

	pi.on("session_before_compact", (event, ctx) => compactBefore(event, ctx, config));
	registerRecallTool(pi);
	pi.on("session_compact", () => pi.appendEntry(WARNING_ENTRY));
	pi.registerEntryRenderer(WARNING_ENTRY, (_entry, _options, theme) => {
		const icon = theme.fg("warning", "⚠");
		return new Text(`${icon} ${theme.fg("dim", COMPACTION_WARNING)}`, 0, 0);
	});
}

/** One compaction handler: summarize on pass one, append the region table on pass two. */
export async function compactBefore(
	event: SessionBeforeCompactEvent,
	ctx: ModuleContext,
	config: { userRetainTokens: number },
): Promise<SessionBeforeCompactResult | undefined> {
	if (event.replacedCompaction) {
		const compaction = appendRecallIndex(event.replacedCompaction, event.branchEntries);
		return compaction === event.replacedCompaction ? undefined : { compaction };
	}
	if (event.replacedSummary !== undefined) return undefined;
	const model = ctx.model;
	if (!model) return undefined;
	try {
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok) return undefined;
		const compaction = await runCodexCompaction(
			event,
			model,
			{ apiKey: auth.apiKey, headers: normalizeHeaders(auth.headers), env: auth.env },
			config,
			ctx.thinkingLevel,
			ctx.modelRegistry.streamFn,
		);
		if (compaction) {
			return { compaction: appendRecallIndex(compaction, event.branchEntries) };
		}
	} catch {
		// Fall through: the default compaction is the safety net.
	}
	return undefined;
}

/** Register only the recall tool, for callers that do not need the whole module. */
export { registerRecallTool as registerCompactionRecallTool };

function appendRecallIndex(compaction: CompactionResult, branch: SessionEntry[]): CompactionResult {
	const summary = appendPinnedRequest(compaction.summary, branch);
	const regions = describeRecallRegions(branch, DEFAULT_RECALL_MAX_TOKENS, compaction.firstKeptEntryId);
	const page = formatRecallIndexPage(regions);
	return {
		...compaction,
		summary: page.regions.length === 0 ? summary : `${summary}${page.text}`,
		details: page.regions.length === 0 ? compaction.details : withRecallDetails(compaction.details, page.regions),
	};
}

function withRecallDetails(details: unknown, regions: RecallRegion[]): unknown {
	const base = details && typeof details === "object" ? (details as Record<string, unknown>) : {};
	return { ...base, [RECALL_DETAILS_KEY]: regions.map(toDetailsRegion) };
}

function toDetailsRegion(region: RecallRegion): Record<string, unknown> {
	return {
		ref: region.ref,
		from: region.from,
		to: region.to,
		firstEntryId: region.startEntryId,
		lastEntryId: region.endEntryId,
		tokens: region.tokens,
	};
}

/** Exported for tests: the regions a summary would list for this branch. */
export function regionsForBranch(branchEntries: SessionEntry[], maxTokens = DEFAULT_RECALL_MAX_TOKENS) {
	return describeRecallRegions(branchEntries, maxTokens);
}
