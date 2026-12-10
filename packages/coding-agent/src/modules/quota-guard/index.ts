/**
 * Quota guard RegisteredModule: the left half of the footer's checkpoint slot
 * and a gate that stops a run when a subscription window is nearly empty.
 *
 * Usage checks are network calls with a 15s timeout. This module polls them in
 * the background and only checks again on a prompt when a stop is already
 * active and needs a recovery verdict, so an ordinary prompt never waits on
 * the quota endpoints.
 */

import type { ModuleContext, ModuleEventsSurface } from "../../core/modules/types.ts";
import { runUsageChecks, type UsageCheckResult } from "../builtin-commands/usage-checks.ts";
import {
	buildQuotaSnapshot,
	checkQuotaGate,
	formatQuotaHint,
	formatQuotaStop,
	type QuotaSnapshot,
	type QuotaStop,
} from "./guard.ts";

const STATUS_KEY = "quota";
const POLL_INTERVAL_MS = 60_000;

export default function quotaGuard(pi: ModuleEventsSurface) {
	/** Latest snapshot shown in the footer. */
	let snapshot: QuotaSnapshot = { hints: [], stop: undefined };
	/** The stop that gates runs. Sticky until a check shows >=85% recovery. */
	let gateStop: QuotaStop | undefined;
	let lastResults: UsageCheckResult[] = [];
	let timer: ReturnType<typeof setInterval> | undefined;
	let inFlight: Promise<UsageCheckResult[]> | undefined;
	/** Resolves after the startup check has fetched AND applied its results. */
	let startupCheck: Promise<void> | undefined;
	let pollStarted = false;
	let disposed = false;

	function publish(ctx: ModuleContext): void {
		if (!ctx.ui) return;
		let hint = formatQuotaHint(snapshot);
		// A stopped window's warning already went to the user; keep it out of
		// the footer for the whole gate, not just while it reads <=1%.
		if (gateStop && hint?.startsWith(`${gateStop.alias}:`)) hint = undefined;
		// The footer renders extension statuses in Map insertion order and skips
		// empty strings. Keep the key present from session_start (via "") so the
		// hint keeps the slot before pi-rewind once it arrives, instead of being
		// inserted at the end and jumping to the right of the checkpoint count.
		ctx.ui.setStatus(STATUS_KEY, hint ?? "");
	}

	async function fetchQuota(ctx: ModuleContext): Promise<UsageCheckResult[]> {
		try {
			const results = await runUsageChecks({
				modelRegistry: ctx.modelRegistry,
				signal: ctx.signal,
				agentDir: ctx.getAgentDir(),
			});
			if (disposed) return lastResults;
			lastResults = results;
			return results;
		} catch {
			// A quota poll never blocks the agent. A failed poll keeps the last snapshot.
			return lastResults;
		}
	}

	function applyResults(results: UsageCheckResult[], ctx: ModuleContext): void {
		snapshot = buildQuotaSnapshot(results);
		if (snapshot.stop && (!gateStop || snapshot.stop.kind !== gateStop.kind)) {
			gateStop = snapshot.stop;
		}
		publish(ctx);
	}

	async function refresh(ctx: ModuleContext): Promise<UsageCheckResult[]> {
		if (inFlight) return inFlight;
		inFlight = fetchQuota(ctx);
		try {
			return await inFlight;
		} finally {
			inFlight = undefined;
		}
	}

	function startPolling(ctx: ModuleContext): void {
		if (timer) return;
		timer = setInterval(() => {
			if (disposed) return;
			void refresh(ctx).then((results) => applyResults(results, ctx));
		}, POLL_INTERVAL_MS);
		timer.unref?.();
	}

	pi.on("session_start", (_event, ctx) => {
		disposed = false;
		gateStop = undefined;
		snapshot = { hints: [], stop: undefined };
		lastResults = [];
		publish(ctx);
		startupCheck = refresh(ctx).then((results) => {
			applyResults(results, ctx);
			if (!pollStarted) {
				pollStarted = true;
				startPolling(ctx);
			}
		});
	});

	pi.on("session_shutdown", () => {
		disposed = true;
		if (timer) {
			clearInterval(timer);
			timer = undefined;
		}
		gateStop = undefined;
		snapshot = { hints: [], stop: undefined };
		startupCheck = undefined;
		pollStarted = false;
	});

	/**
	 * A prompt may start a run. While no stop is active the cached snapshot is
	 * enough, so the common case adds no latency. With a stop active, the next
	 * prompt is the recovery attempt: check the quota again and release the
	 * gate only once the stopped window reads >=85%. There is no special
	 * /retry handling — a stop blocks every prompt, including /retry, until
	 * the quota recovers.
	 */
	pi.on("input", async (event, ctx) => {
		if (event.source !== "interactive" && event.source !== "webui") return;
		if (event.text.trim() === "") return;

		// A prompt typed before the startup check settles must not slip past it.
		// Await fetch AND apply: `inFlight` resolves one microtask before the
		// startup `.then(applyResults)` runs, so awaiting it here would still
		// see an empty snapshot and let a 1% window through.
		if (startupCheck) await startupCheck;

		// While gated, each prompt is a recovery attempt: recheck the quota and
		// release the gate once the stopped window reads >=85%.
		if (gateStop) {
			const results = await refresh(ctx);
			const decision = checkQuotaGate(results, gateStop);
			gateStop = decision.stop;
			applyResults(results, ctx);
			publish(ctx);
			if (decision.allowed) return;
			ctx.ui.notify(formatQuotaStop(decision.stop!), "warning");
			return { action: "handled" };
		}

		if (snapshot.stop) {
			gateStop = snapshot.stop;
			publish(ctx);
			ctx.ui.notify(formatQuotaStop(gateStop), "warning");
			return { action: "handled" };
		}
	});
}
