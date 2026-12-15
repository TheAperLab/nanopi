/**
 * Built-in `/status` command: Codex-style session status dialog.
 *
 * Rows are mapped to nanopi concepts (no Codex-only Visit/Approval/Sandbox/
 * Account/Limits rows):
 *
 *   Model / Model provider / Directory / Session / Thinking / Token usage /
 *   Context
 *
 * Dialog chrome and exit behavior match `/context` (bottom-docked overlay,
 * accent rules, Esc to close). Outside TUI mode a plain text summary is
 * emitted via `ctx.ui.notify`.
 */

import { join } from "node:path";
import { BUILD_VERSION } from "../../core/build-version.ts";
import { formatCacheWasteCost } from "../../core/cache-stats.ts";
import { getHostname } from "../../core/hostname.ts";
import { formatMiB, type MemorySample, sampleMemory } from "../../core/memory-usage.ts";
import type { ModuleApi, ModuleCommandContext, ToolInfo } from "../../core/modules/types.ts";
import { formatContextPath, getCompactExtensionLabels, type ResourceItem } from "../../core/resource-listing.ts";
import type { SessionEntry } from "../../core/session-store.ts";
import { type UsageLedger, UsageLedgerIndex } from "../../core/usage-ledger.ts";
import {
	addUsageToTotals,
	createUsageTotals,
	getKnownPromptTokens,
	getSessionEntryUsage,
	getUsageCostBreakdown,
	type UsageTotals,
} from "../../core/usage-totals.ts";
import { formatTokens } from "./context.ts";
import { type StatusRow, type StatusSection, showStatusDialog } from "./status-dialog.ts";

type UsagePeriod = "today" | "week" | "month" | "year" | "all";
const USAGE_PERIODS: readonly UsagePeriod[] = ["today", "week", "month", "year", "all"];

export function periodStart(period: UsagePeriod, now: Date): number {
	const y = now.getFullYear();
	const m = now.getMonth();
	const d = now.getDate();
	switch (period) {
		case "today":
			return new Date(y, m, d).getTime();
		case "week": {
			const day = now.getDay();
			return new Date(y, m, d - (day === 0 ? 6 : day - 1)).getTime();
		}
		case "month":
			return new Date(y, m, 1).getTime();
		case "year":
			return new Date(y, 0, 1).getTime();
		case "all":
			return 0;
	}
}

export interface PeriodUsage {
	period: UsagePeriod;
	totals: UsageTotals;
}

/** Entry time as milliseconds; entries without one count as `now`, like the old `/token-usage`. */
function entryTime(entry: SessionEntry, now: Date): number {
	const stamp = entry.type === "message" ? entry.message.timestamp : undefined;
	if (typeof stamp === "number") return stamp;
	const parsed = Date.parse(entry.timestamp);
	return Number.isFinite(parsed) ? parsed : now.getTime();
}

/** Current-session billed usage per local calendar period, shortest period first. */
export function collectPeriodUsage(entries: SessionEntry[], now = new Date()): PeriodUsage[] {
	const buckets = USAGE_PERIODS.map((period) => ({
		period,
		totals: createUsageTotals(),
		since: periodStart(period, now),
	}));
	for (const entry of entries) {
		const usage = getSessionEntryUsage(entry);
		if (!usage) continue;
		const time = entryTime(entry, now);
		for (const bucket of buckets) {
			if (time >= bucket.since) addUsageToTotals(bucket.totals, usage);
		}
	}
	return buckets.map(({ period, totals }) => ({ period, totals }));
}

/** `150 tokens (in 100, out 50), $0.00` — the `/token-usage` line, rendered with `/status` sizes. */
export function formatPeriodUsage(totals: UsageTotals): string {
	const tokens = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
	const parts = [`in ${formatTokens(totals.input)}`, `out ${formatTokens(totals.output)}`];
	if (totals.cacheRead > 0) parts.push(`cache read ${formatTokens(totals.cacheRead)}`);
	return `${formatTokens(tokens)} tokens (${parts.join(", ")}), $${totals.cost.toFixed(2)}`;
}

function formatCwd(cwd: string): string {
	const home = process.env.HOME ?? process.env.USERPROFILE;
	if (home && (cwd === home || cwd.startsWith(`${home}/`) || cwd.startsWith(`${home}\\`))) {
		return `~${cwd.slice(home.length)}`;
	}
	return cwd;
}
type TokenTotals = { input: number; output: number; cacheRead: number; cacheWrite: number; responses: number };

function collectTokenTotals(ctx: ModuleCommandContext): TokenTotals {
	const totals: TokenTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, responses: 0 };
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === "usage") {
			totals.input += entry.usage.input;
			totals.output += entry.usage.output;
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			totals.input += entry.message.usage.input + entry.message.usage.cacheRead + entry.message.usage.cacheWrite;
			totals.cacheRead += entry.message.usage.cacheRead;
			totals.cacheWrite += entry.message.usage.cacheWrite;
			totals.responses += 1;
			totals.output += entry.message.usage.output;
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
			totals.input += entry.message.usage.input;
			totals.output += entry.message.usage.output;
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			totals.input += entry.usage.input;
			totals.output += entry.usage.output;
		}
	}
	return totals;
}

/**
 * Usage totals row: the total over every indexed session file, with no date
 * filter. Cost sums the prices recorded at write time, not today's catalog prices.
 *
 * `pending` is set while a background pass is still walking the files, so the
 * row never presents a partial sum as the total.
 */
export function formatUsageLedgerRow(ledger: UsageLedger | undefined, pending = false, includeCache = true): string {
	if (!ledger) return "indexing...";
	if (ledger.files === 0) return pending ? "indexing..." : "no sessions yet";

	const { totals } = ledger;
	const tokens = totals.input + totals.output;
	const sessions = ledger.files === 1 ? "1 session" : `${ledger.files} sessions`;
	const responses = totals.responses === 1 ? "1 response" : `${totals.responses} responses`;

	let text = `${formatTokens(tokens)} tokens, $${totals.cost.toFixed(2)} over ${sessions} (${responses})`;
	const knownPrompt = getKnownPromptTokens(totals);
	if (includeCache && knownPrompt > 0) {
		text += `, cache hit ${((totals.cacheRead / knownPrompt) * 100).toFixed(1)}%`;
	} else if (includeCache && (totals.cacheUnknown > 0 || totals.responses > 0)) {
		text += ", cache not reported";
	}
	return pending ? `${text} (indexing...)` : text;
}

/** Ledger of the running process, keyed by the sessions directory it was built from. */
interface LedgerState {
	dir: string;
	index: UsageLedgerIndex;
	ledger?: UsageLedger;
	pass?: Promise<void>;
	listeners: Set<() => void>;
}
let cachedLedger: LedgerState | undefined;

/**
 * Start (or reuse) the index over `<sessionsDir>`. The walk runs on the event
 * loop, so a dialog that opened mid-pass is redrawn when the totals land, and
 * every later pass re-parses only the files whose size or mtime moved. Call
 * `getUsageLedger()` to wait for it.
 */
export function startUsageLedger(dir: string): void {
	const state: LedgerState =
		cachedLedger?.dir === dir ? cachedLedger : { dir, index: new UsageLedgerIndex(), listeners: new Set() };
	cachedLedger = state;
	if (state.pass) return;
	state.pass = state.index
		.refresh(dir)
		.then(() => {
			state.ledger = state.index.totals();
		})
		.catch(() => {
			// Keep the last complete totals. The next opening retries from the same file index.
		})
		.finally(() => {
			state.pass = undefined;
			for (const listener of state.listeners) {
				state.listeners.delete(listener);
				listener();
			}
		});
}

/** Totals a `/status` prints. Waits for the pass: a one-shot render has no later redraw to fall back on. */
export async function getUsageLedger(dir: string): Promise<UsageLedger | undefined> {
	startUsageLedger(dir);
	const state = cachedLedger;
	await state?.pass;
	return state?.dir === dir ? state.ledger : undefined;
}

/**
 * Register a redraw callback for the next completed pass. The TUI registers one
 * after drawing the dialog, which is how the "indexing..." row turns into real
 * numbers without the user reopening `/status`.
 */
export function startUsageLedgerRefresh(onUpdate: () => void): () => void {
	const state = cachedLedger;
	if (state?.pass) state.listeners.add(onUpdate);
	return () => {
		state?.listeners.delete(onUpdate);
	};
}

/**
 * Memory row: `rss 141MiB, peak 148MiB, heap 44MiB`. `sample` lets callers pass
 * the interactive session's last periodic sample; without one the row is
 * measured on demand.
 */
export function formatMemoryRow(sample?: MemorySample): string {
	const current = sample ?? sampleMemory();
	const text = `rss ${formatMiB(current.rss)}, peak ${formatMiB(current.rssPeak)}, heap ${formatMiB(current.heapUsed)}`;
	const external = current.external > 0 ? `, external ${formatMiB(current.external)}` : "";
	return text + external;
}

export function collectStatusRows(
	ctx: ModuleCommandContext,
	_allTools: ToolInfo[],
	usageLedger?: UsageLedger,
	pending = false,
): StatusRow[] {
	const model = ctx.model;
	const usage = ctx.getContextUsage();
	const contextWindow = usage?.contextWindow ?? model?.contextWindow ?? 0;
	const totals = collectTokenTotals(ctx);
	const sessionName = ctx.sessionManager.getSessionName();
	const session = sessionName ?? ctx.sessionManager.getSessionId();
	const thinking = model?.reasoning ? (ctx.thinkingLevel ?? "off") : "n/a";

	let contextText = `n/a / ${formatTokens(contextWindow)}`;
	if (usage?.tokens !== null && usage?.tokens !== undefined) {
		contextText = `${formatTokens(usage.tokens)} / ${formatTokens(contextWindow)}`;
	} else if (usage?.percent !== null && usage?.percent !== undefined && contextWindow > 0) {
		const used = Math.round((usage.percent / 100) * contextWindow);
		contextText = `${formatTokens(used)} / ${formatTokens(contextWindow)} (${usage.percent.toFixed(1)}%)`;
	} else if (usage?.percent !== null && usage?.percent !== undefined) {
		contextText = `${usage.percent.toFixed(1)}%`;
	}
	if (
		usage?.percent !== null &&
		usage?.percent !== undefined &&
		contextText !== `n/a / ${formatTokens(contextWindow)}`
	) {
		if (!contextText.includes("%") && contextWindow > 0) {
			contextText += ` (${usage.percent.toFixed(1)}%)`;
		}
	}

	const cache = usageLedger?.cache;
	const month = usageLedger?.monthCache;
	const cacheRows: StatusRow[] = [];
	if (cache) {
		const prompt = cache.input + cache.cacheRead + cache.cacheWrite;
		if (prompt > 0) {
			const known = getKnownPromptTokens(cache);
			cacheRows.push({
				label: "Prompt cache:",
				value:
					known > 0
						? `${((cache.cacheRead / known) * 100).toFixed(1)}% hit · ${((known / prompt) * 100).toFixed(1)}% known`
						: "cache not reported",
			});
		}
		cacheRows.push({
			label: "Cache waste:",
			value:
				month && month.observedRequests > (month.reasonCounts.legacy_unattributed ?? 0)
					? `~${formatTokens(month.missedTokens)} tokens / ${formatCacheWasteCost(month)} this month`
					: "no diagnosed requests this month",
		});
	}
	return [
		{ label: "Model:", value: model?.id ?? "no-model" },
		{ label: "Model provider:", value: model?.provider ?? "n/a" },
		{ label: "Directory:", value: formatCwd(ctx.cwd) },
		{ label: "Hostname:", value: getHostname() },
		{ label: "Session:", value: session },
		{ label: "Thinking:", value: thinking },
		{
			label: "Token usage:",
			value: `${formatTokens(totals.input + totals.output)} total (${formatTokens(totals.input)} input + ${formatTokens(totals.output)} output)`,
		},
		{
			label: "Efficiency:",
			value:
				totals.responses > 0
					? `${formatTokens(totals.input / totals.responses)} input/request · ${formatTokens(totals.cacheRead)} cached · ${formatTokens(totals.cacheWrite)} writes`
					: "no responses yet",
		},
		{ label: "Context:", value: contextText },
		{
			label: "Usage totals:",
			value: formatUsageLedgerRow(usageLedger, pending, !cacheRows.some((row) => row.label === "Prompt cache:")),
		},
		...cacheRows,
		{ label: "Memory:", value: formatMemoryRow(ctx.getMemorySample?.()) },
	];
}

/**
 * Loaded-resource sections moved from the startup page: compact names, sorted
 * like the old collapsed startup lists (context files keep load order).
 */
export function collectStatusSections(ctx: ModuleCommandContext, ledger?: UsageLedger): StatusSection[] {
	const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
	const resources = ctx.getLoadedResources();
	const entries = ctx.sessionManager.getEntries();
	const sections: StatusSection[] = [];
	const reasons = Object.entries(ledger?.monthCache?.reasonCounts ?? {}).sort((a, b) => b[1] - a[1]);
	const count = reasons.reduce((sum, [, turns]) => sum + turns, 0);
	if (count > 0) {
		sections.push({
			title: "Cache reasons this month",
			items: reasons.slice(0, 3).map(([reason, turns]) => `${reason} ${((100 * turns) / count).toFixed(0)}%`),
		});
	}

	const periods = collectPeriodUsage(entries);
	if (
		periods.some(
			({ totals }) => totals.input + totals.output + totals.cacheRead + totals.cacheWrite > 0 || totals.cost > 0,
		)
	) {
		sections.push({
			title: "Usage by period",
			items: periods.map(({ period, totals }) => `${period}: ${formatPeriodUsage(totals)}`),
		});
	}
	const models = getUsageCostBreakdown(entries);
	if (models.length > 0) {
		sections.push({
			title: "Usage by model",
			items: models
				.slice(0, 12)
				.map((entry) => `${entry.key}: ${formatTokens(entry.tokens)} / $${entry.cost.toFixed(2)}`),
		});
	}

	if (resources.contextFiles.length > 0) {
		sections.push({
			title: "Context",
			items: resources.contextFiles.map((file) => formatContextPath(file.path, ctx.cwd, home)),
		});
	}
	if (resources.skills.length > 0) {
		sections.push({
			title: "Skills",
			items: resources.skills.map((skill) => skill.name).sort((a, b) => a.localeCompare(b)),
		});
	}
	if (resources.prompts.length > 0) {
		sections.push({
			title: "Prompts",
			items: resources.prompts.map((prompt) => `/${prompt.name}`).sort((a, b) => a.localeCompare(b)),
		});
	}
	if (resources.extensions.length > 0) {
		const extensions: ResourceItem[] = resources.extensions.map((extension) => ({
			path: extension.path,
			sourceInfo: extension.sourceInfo,
		}));
		sections.push({
			title: "Extensions",
			items: [...getCompactExtensionLabels(extensions, home)].sort((a, b) => a.localeCompare(b)),
		});
	}
	return sections;
}

export function registerStatus(pi: ModuleApi) {
	pi.registerCommand("status", {
		description: "Show the current model, session, usage, and loaded resources",
		handler: async (_args, ctx) => {
			// The index outlives the dialog. Later openings show the last complete totals
			// while re-reading only the files whose size or mtime moved.
			const dir = join(ctx.getAgentDir(), "sessions");
			const title = `π nanopi (${BUILD_VERSION})`;
			const dataFor = (ledger?: UsageLedger, pending = false) => ({
				title,
				rows: collectStatusRows(ctx, pi.getAllTools(), ledger, pending),
				sections: collectStatusSections(ctx, ledger),
			});
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				const { rows, sections } = dataFor(await getUsageLedger(dir));
				const sectionLines = sections
					.filter((section) => section.items.length > 0)
					.map((section) => `[${section.title}]\n  ${section.items.join(", ")}`);
				ctx.ui.notify(
					[title, ...rows.map((row) => `${row.label} ${row.value}`), ...sectionLines].join("\n"),
					"info",
				);
				return;
			}
			startUsageLedger(dir);
			const state = cachedLedger;
			const data = dataFor(state?.ledger, !!state?.pass);
			await showStatusDialog(ctx, data, (refresh) => startUsageLedgerRefresh(() => refresh(dataFor(state?.ledger))));
		},
	});
}
