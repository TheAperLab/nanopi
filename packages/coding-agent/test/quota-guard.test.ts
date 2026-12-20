import { describe, expect, it } from "vitest";
import type { UsageCheckResult } from "../src/modules/builtin-commands/usage-checks.ts";
import {
	buildQuotaSnapshot,
	checkQuotaGate,
	formatQuotaHint,
	formatQuotaStop,
	QUOTA_RECOVERY_PERCENT,
} from "../src/modules/quota-guard/guard.ts";

const NOW = Date.parse("2026-12-11T00:00:00Z");

function result(provider: string, windows: UsageCheckResult["windows"]): UsageCheckResult {
	return { provider, label: provider, windows };
}

function remaining(provider: string, label: string, percent: number, resetAt?: number): UsageCheckResult {
	return result(provider, [{ label, remainingPercent: percent, resetAt }]);
}

describe("buildQuotaSnapshot", () => {
	it("returns no hint when every window is healthy", () => {
		const snapshot = buildQuotaSnapshot([remaining("openai-codex", "5h", 50), remaining("devin", "day", 40)], NOW);
		expect(formatQuotaHint(snapshot)).toBeUndefined();
		expect(snapshot.stop).toBeUndefined();
	});

	it("shows the lowest qualifying window by display priority", () => {
		const snapshot = buildQuotaSnapshot(
			[remaining("anthropic", "5h", 19), remaining("devin", "day", 18), remaining("openai-codex", "week", 9)],
			NOW,
		);
		// weekly outranks daily and 5h even though 5h has a lower number.
		expect(formatQuotaHint(snapshot)).toBe("weekly: 9% left");
	});

	it("monthly outranks everything and grok is excluded", () => {
		const snapshot = buildQuotaSnapshot(
			[
				remaining("grok-build", "month", 2),
				remaining("openai-codex", "week", 4),
				remaining("test-provider", "monthly", 4),
			],
			NOW,
		);
		expect(formatQuotaHint(snapshot)).toBe("monthly: 4% left");
	});

	it("shows only weekly when no smaller window exists", () => {
		const snapshot = buildQuotaSnapshot([remaining("openai-codex", "week", 7)], NOW);
		expect(formatQuotaHint(snapshot)).toBe("weekly: 7% left");
	});

	it("uses usedPercent when remainingPercent is absent", () => {
		const snapshot = buildQuotaSnapshot([result("anthropic", [{ label: "5h", usedPercent: 86 }])], NOW);
		expect(formatQuotaHint(snapshot)).toBe("5h: 14% left");
	});

	it("stops at 1% by detection order and hides that window's hint", () => {
		const resetAt = Math.floor(NOW / 1000) + 10 * 60;
		const snapshot = buildQuotaSnapshot(
			[remaining("openai-codex", "5h", 0.5), remaining("openai-codex", "week", 0.2, resetAt)],
			NOW,
		);
		// 5h wins detection even though weekly is lower and its hint was shown.
		expect(snapshot.stop?.kind).toBe("fiveHour");
		expect(snapshot.hints.find((hint) => hint.alias === "5h")).toBeUndefined();
		expect(formatQuotaHint(snapshot)).toBe("weekly: 0% left");
		expect(snapshot.stop?.retryMinutes).toBeUndefined();
	});

	it("computes retry minutes from resetAt", () => {
		const resetAt = Math.floor(NOW / 1000) + 12 * 60 + 30;
		const snapshot = buildQuotaSnapshot([remaining("devin", "day", 1, resetAt)], NOW);
		expect(snapshot.stop?.retryMinutes).toBe(13);
		expect(formatQuotaStop(snapshot.stop!)).toContain("Retry in 13 minutes");
	});
});

describe("checkQuotaGate", () => {
	it("blocks a new run when a fresh window hits 1%", () => {
		const results = [remaining("openai-codex", "5h", 1)];
		const decision = checkQuotaGate(results, undefined, NOW);
		expect(decision.allowed).toBe(false);
		expect(decision.stop?.kind).toBe("fiveHour");
	});

	it("allows a run while no stop is active and all windows are healthy", () => {
		expect(checkQuotaGate([remaining("devin", "day", 30)], undefined, NOW).allowed).toBe(true);
	});

	it("keeps blocking until the stopped window recovers above 85%", () => {
		const stop = buildQuotaSnapshot([remaining("anthropic", "5h", 0)], NOW).stop!;
		expect(checkQuotaGate([remaining("anthropic", "5h", 30)], stop, NOW).allowed).toBe(false);
		expect(checkQuotaGate([remaining("anthropic", "5h", 84)], stop, NOW).allowed).toBe(false);
		expect(checkQuotaGate([remaining("anthropic", "5h", 85)], stop, NOW).allowed).toBe(true);
		expect(QUOTA_RECOVERY_PERCENT).toBe(85);
	});

	it("rejects /retry while below the recovery threshold", () => {
		const stop = buildQuotaSnapshot([remaining("openai-codex", "week", 0)], NOW).stop!;
		expect(checkQuotaGate([remaining("openai-codex", "week", 60)], stop, NOW).allowed).toBe(false);
	});

	it("switches the active stop when another window drops first", () => {
		const stop = buildQuotaSnapshot([remaining("anthropic", "5h", 0)], NOW).stop!;
		const decision = checkQuotaGate(
			[remaining("anthropic", "5h", 40), remaining("openai-codex", "week", 0)],
			stop,
			NOW,
		);
		expect(decision.allowed).toBe(false);
		expect(decision.stop?.kind).toBe("weekly");
	});
});
