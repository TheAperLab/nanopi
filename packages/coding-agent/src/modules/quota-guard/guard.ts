/**
 * Footer quota hints and the low-quota run gate for issue #1056.
 *
 * Only windows a provider actually reports are considered. Grok Build is
 * excluded: its month/on-demand windows have no reset time, so the gate cannot
 * tell the user when the quota returns.
 *
 * The hint ranking (monthly > weekly > daily > 5h) answers "which window is
 * closest to empty". The detection ranking (5h > daily > weekly > monthly)
 * answers "which window decides whether the next run may start". They are
 * different questions: a secondary window can be lower than the one on show.
 */

import type { UsageCheckResult, UsageWindow } from "../builtin-commands/usage-checks.ts";

/** A non-Codex provider whose windows never belong to the footer or gate. */
const EXCLUDED_PROVIDERS = new Set(["grok-build"]);

export type QuotaKind = "fiveHour" | "daily" | "weekly" | "monthly";

interface QuotaWindow {
	kind: QuotaKind;
	remaining: number;
	resetAt?: number;
}

export interface QuotaHint {
	alias: string;
	remaining: number;
}

export interface QuotaStop {
	kind: QuotaKind;
	alias: string;
	remaining: number;
	/** Minutes until reset, or undefined for a window with no reset time. */
	retryMinutes?: number;
}

export interface QuotaSnapshot {
	hints: QuotaHint[];
	stop: QuotaStop | undefined;
}

/** Minimum remaining percent required before a gated run may proceed. */
export const QUOTA_RECOVERY_PERCENT = 85;

/** Display thresholds, most urgent first. */
const DISPLAY_THRESHOLDS: readonly { kind: QuotaKind; alias: string; max: number }[] = [
	{ kind: "monthly", alias: "monthly", max: 5 },
	{ kind: "weekly", alias: "weekly", max: 10 },
	{ kind: "daily", alias: "daily", max: 20 },
	{ kind: "fiveHour", alias: "5h", max: 20 },
];

/** Detection order for the gate; the first window at or below 1% wins. */
const DETECTION_ORDER: readonly QuotaKind[] = ["fiveHour", "daily", "weekly", "monthly"];

const STOP_PERCENT = 1;

function canonicalKind(label: string): QuotaKind | undefined {
	const normalized = label.trim().toLowerCase();
	if (normalized === "5h" || normalized === "five_hour" || normalized === "five-hour" || normalized === "rolling") {
		return "fiveHour";
	}
	if (normalized === "day" || normalized === "daily") return "daily";
	if (normalized === "week" || normalized === "weekly") return "weekly";
	if (normalized === "month" || normalized === "monthly") return "monthly";
	return undefined;
}

function remainingPercent(window: UsageWindow): number | undefined {
	if (typeof window.remainingPercent === "number" && Number.isFinite(window.remainingPercent)) {
		return Math.min(100, Math.max(0, window.remainingPercent));
	}
	if (typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent)) {
		return Math.min(100, Math.max(0, 100 - window.usedPercent));
	}
	return undefined;
}

/**
 * Fold every provider's windows into one snapshot. When several providers
 * report the same kind, the lower remaining value is used, so a small window
 * cannot be hidden by another provider's healthy window.
 */
export function buildQuotaSnapshot(results: readonly UsageCheckResult[], now = Date.now()): QuotaSnapshot {
	const byKind = new Map<QuotaKind, QuotaWindow>();
	for (const result of results) {
		if (EXCLUDED_PROVIDERS.has(result.provider)) continue;
		for (const window of result.windows) {
			const kind = canonicalKind(window.label);
			const remaining = remainingPercent(window);
			if (!kind || remaining === undefined) continue;
			const current = byKind.get(kind);
			if (!current || remaining < current.remaining) {
				byKind.set(kind, { kind, remaining, resetAt: window.resetAt });
			}
		}
	}

	const hints: QuotaHint[] = [];
	for (const { kind, alias, max } of DISPLAY_THRESHOLDS) {
		const window = byKind.get(kind);
		if (!window || window.remaining >= max) continue;
		hints.push({ alias, remaining: Math.round(window.remaining) });
	}

	// A stop hides the hint for its window (the user already saw the stop message).
	const stoppedKind = DETECTION_ORDER.find((kind) => {
		const window = byKind.get(kind);
		return window !== undefined && window.remaining <= STOP_PERCENT;
	});
	const stopWindow = stoppedKind ? byKind.get(stoppedKind) : undefined;
	const stop: QuotaStop | undefined =
		stoppedKind && stopWindow
			? {
					kind: stoppedKind,
					alias: stoppedKind === "fiveHour" ? "5h" : stoppedKind,
					remaining: stopWindow.remaining,
					retryMinutes:
						stopWindow.resetAt === undefined
							? undefined
							: Math.max(0, Math.ceil((stopWindow.resetAt * 1000 - now) / 60_000)),
				}
			: undefined;
	if (stop) {
		const visible = hints.filter((hint) => hint.alias !== stop.alias);
		return { hints: visible, stop };
	}
	return { hints, stop: undefined };
}

export interface QuotaGateResult {
	allowed: boolean;
	/** The stop that still blocks the run, if any. */
	stop: QuotaStop | undefined;
}

/**
 * Decide whether a run may start. When no stop has fired yet, this only checks
 * for a fresh 1% trigger. Once a stop has fired, the run is gated until the
 * next check shows the stopped window above the recovery threshold; a drop
 * below 1% in another window replaces the active stop.
 */
export function checkQuotaGate(
	results: readonly UsageCheckResult[],
	activeStop: QuotaStop | undefined,
	now = Date.now(),
): QuotaGateResult {
	const snapshot = buildQuotaSnapshot(results, now);
	if (!activeStop) {
		return snapshot.stop ? { allowed: false, stop: snapshot.stop } : { allowed: true, stop: undefined };
	}
	if (snapshot.stop && snapshot.stop.kind !== activeStop.kind) {
		return { allowed: false, stop: snapshot.stop };
	}

	const observed = observedWindows(results);
	const recovered = observed.get(activeStop.kind);
	if (recovered !== undefined && recovered >= QUOTA_RECOVERY_PERCENT) {
		return { allowed: true, stop: undefined };
	}
	return { allowed: false, stop: snapshot.stop ?? activeStop };
}

function observedWindows(results: readonly UsageCheckResult[]): Map<QuotaKind, number> {
	const observed = new Map<QuotaKind, number>();
	for (const result of results) {
		if (EXCLUDED_PROVIDERS.has(result.provider)) continue;
		for (const window of result.windows) {
			const kind = canonicalKind(window.label);
			const remaining = remainingPercent(window);
			if (!kind || remaining === undefined) continue;
			const previous = observed.get(kind);
			if (previous === undefined || remaining < previous) observed.set(kind, remaining);
		}
	}
	return observed;
}

/** Render the one hint that fits the footer, or undefined when all is well. */
export function formatQuotaHint(snapshot: QuotaSnapshot): string | undefined {
	const hint = snapshot.hints[0];
	return hint ? `${hint.alias}: ${hint.remaining}% left` : undefined;
}

/** User-facing text for a run blocked by a low quota. */
export function formatQuotaStop(stop: QuotaStop): string {
	const wait =
		stop.retryMinutes === undefined
			? ""
			: ` Retry in ${stop.retryMinutes} minute${stop.retryMinutes === 1 ? "" : "s"}.`;
	return `Quota too low to continue: ${stop.alias} has ${Math.round(stop.remaining)}% left.${wait} The agent has stopped; send another prompt after the quota recovers.`;
}
