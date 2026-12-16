/**
 * context-ledger — durable session instructions and recall observability.
 *
 * Two halves, one reason: a compaction summary is lossy, and the only way to know whether
 * that hurts is to see whether the model reaches for what it replaced. This module keeps
 * constraints/preferences/corrections out of the summary (append-only custom entries,
 * injected as a system section each turn) and watches `recall_context` calls without
 * touching the compaction or recall implementations.
 *
 * Compaction stays synchronous and untouched. Nothing here changes a trigger threshold.
 */

import type { ModuleApi, ModuleCommandContext, ModuleContext } from "../../core/modules/types.ts";
import {
	fitsLedgerEntry,
	LEDGER_CUSTOM_TYPE,
	LEDGER_SECTION_NAME,
	MAX_LEDGER_INJECT_TOKENS,
	readLedger,
	renderLedgerSection,
} from "./ledger.ts";
import { formatLedgerItems, isLedgerAddCommand } from "./prompt.ts";
import { type RecallStats, readRecallStats, watchRecall } from "./recall-observability.ts";

const DEBUG_ENV = "NANOPI_DEBUG";

function debugEnabled(): boolean {
	const value = process.env[DEBUG_ENV];
	return value !== undefined && value !== "" && value !== "0" && value !== "false";
}

export default function contextLedger(pi: ModuleApi): void {
	// Inject the durable ledger as a replaceable system section. `diffSystemPromptSections`
	// emits an update only when the rendered text changes, so a stable ledger costs one
	// section in the leading prompt and no extra mid-conversation system messages.
	pi.on("before_agent_start", (event, ctx) => {
		event.systemPromptOptions.sections[LEDGER_SECTION_NAME] = renderLedgerSection(
			readLedger(ctx.sessionManager.getBranch()),
		);
	});

	// Persist an aggregate only when it changes: recall is rare, and one entry per call
	// would grow the session for no benefit. Seed the baseline from the on-disk aggregate on the
	// first event so a reload resumes the rolled-up counters instead of overwriting them with a
	// near-zero value.
	const statsSignature = (stats: RecallStats): string =>
		`${stats.calls}/${stats.successes}/${stats.failures}/${stats.tokens}/${stats.refs}`;
	let lastSignature: string | undefined;
	const persist = (stats: RecallStats, ctx: ModuleContext): void => {
		if (lastSignature === undefined) {
			lastSignature = statsSignature(readRecallStats(ctx.sessionManager.getEntries()));
		}
		const signature = statsSignature(stats);
		if (signature === lastSignature) return;
		lastSignature = signature;
		pi.appendEntry("context-recall-observability", stats);
	};

	const log = debugEnabled() ? (message: string) => console.debug(`[context-ledger] ${message}`) : undefined;
	watchRecall(pi, persist, log);

	pi.registerCommand("ledger", {
		description:
			"Session ledger: /ledger list; /ledger add <constraint|preference|correction> <text>; /ledger recall shows recall_context observability.",
		getArgumentCompletions: (prefix) =>
			["list", "recall", "add constraint", "add preference", "add correction"]
				.filter((candidate) => candidate.startsWith(prefix))
				.map((value) => ({ value, label: value })),
		handler: async (args, ctx: ModuleCommandContext) => {
			const command = args.trim();
			if (command === "recall" || command.startsWith("recall ")) {
				const stats = readRecallStats(ctx.sessionManager.getEntries());
				ctx.ui.notify(
					[
						"# recall_context observability",
						`calls: ${stats.calls} (${stats.successes} ok, ${stats.failures} failed)`,
						`tokens restored (approx): ${stats.tokens}`,
						stats.recentRefs.length > 0 ? `recent refs: ${stats.recentRefs.join(", ")}` : "no refs observed",
					].join("\n"),
					"info",
				);
				return;
			}
			if (!command || command === "list") {
				ctx.ui.notify(
					["# Session ledger", ...formatLedgerItems(readLedger(ctx.sessionManager.getBranch()))].join("\n"),
					"info",
				);
				return;
			}
			const parsed = isLedgerAddCommand(command);
			if (!parsed) {
				ctx.ui.notify(
					"Usage: /ledger list | /ledger recall | /ledger add <constraint|preference|correction> <text>",
					"warning",
				);
				return;
			}
			if (!ctx.isIdle()) {
				ctx.ui.notify("Wait until the session is idle, then run /ledger add again.", "warning");
				return;
			}
			if (!fitsLedgerEntry(parsed)) {
				ctx.ui.notify(`This entry cannot fit in the ${MAX_LEDGER_INJECT_TOKENS}-token ledger section.`, "warning");
				return;
			}
			pi.appendEntry(LEDGER_CUSTOM_TYPE, parsed, { persistImmediately: true });
			const location = ctx.sessionManager.getSessionFile() ? "" : " (in-memory session)";
			ctx.ui.notify(`Ledger +${parsed.kind}${location}: ${parsed.text}`, "info");
		},
	});
}
