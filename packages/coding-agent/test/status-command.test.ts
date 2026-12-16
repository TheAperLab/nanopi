import { visibleWidth } from "@nanopi/pi-tui";
import { describe, expect, it } from "vitest";
import { createCacheStats } from "../src/core/cache-stats.ts";
import type { SessionEntry } from "../src/core/session-store.ts";
import type { ModuleCommandContext } from "../src/index.ts";
import { initTheme } from "../src/index.ts";
import { renderWelcomeBox, renderWelcomeTip, WelcomeHeader } from "../src/modes/interactive/components/welcome-box.ts";
import {
	collectPeriodUsage,
	collectStatusRows,
	collectStatusSections,
	formatPeriodUsage,
	periodStart,
} from "../src/modules/builtin-commands/status.ts";
import { wrapStatusText } from "../src/modules/builtin-commands/status-dialog.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

initTheme();

function createStatusCtx(): ModuleCommandContext {
	return {
		model: { id: "gpt-test", provider: "openai", contextWindow: 200_000, reasoning: true },
		thinkingLevel: "high",
		cwd: "/home/user/project",
		sessionManager: {
			getSessionName: () => "demo",
			getSessionId: () => "sess-1",
			getEntries: () => [
				{
					type: "message",
					message: {
						role: "assistant",
						usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
					},
				},
			],
		},
		getContextUsage: () => ({ tokens: 12_300, percent: 6.1, contextWindow: 200_000 }),
	} as unknown as ModuleCommandContext;
}

describe("welcome box", () => {
	it("renders π title, model/provider/thinking/directory rows without the /model hint", () => {
		const lines = renderWelcomeBox(
			{
				version: "v0.99.0",
				modelId: "gpt-test",
				provider: "openai",
				thinkingLevel: "high",
				showThinking: true,
				cwd: "~",
				hostname: "mini",
			},
			80,
		).map(stripAnsi);
		const text = lines.join("\n");
		expect(text).toContain("π NanoPi v0.99.0");
		expect(text).toContain("model:");
		expect(text).toContain("gpt-test");
		expect(text).not.toContain("/model to change");
		expect(text).toContain("provider:");
		expect(text).toContain("thinking: high");
		expect(text).toContain("directory: ~");
		expect(stripAnsi(renderWelcomeTip(200))).toContain("/status");
		expect(stripAnsi(renderWelcomeTip(200))).toContain("model, token usage, and context");

		const prefixed = renderWelcomeBox(
			{
				version: "v0.99.0",
				modelId: "openai/gpt-5.2",
				provider: "openai",
				thinkingLevel: "high",
				showThinking: true,
				cwd: "~",
				hostname: "mini",
			},
			80,
		)
			.map(stripAnsi)
			.join("\n");
		expect(prefixed).toContain("model:     gpt-5.2");
		expect(prefixed).not.toContain("openai/gpt-5.2");
		expect(prefixed).toContain("provider:  openai");

		const header = new WelcomeHeader(() => ({
			version: "v0.99.0",
			modelId: "gpt-test",
			provider: "openai",
			thinkingLevel: "high",
			showThinking: true,
			cwd: "~",
			hostname: "mini",
		}));
		expect(header.render(80).map(stripAnsi).join("\n")).toContain("π NanoPi v0.99.0");
	});

	it("appends the git branch to the directory row", () => {
		const directoryRow = renderWelcomeBox(
			{
				version: "v20261013.718adde",
				modelId: "gpt-test",
				provider: "openai",
				thinkingLevel: "high",
				showThinking: true,
				cwd: "~/project",
				hostname: "mini",
				branch: "main",
			},
			80,
		)
			.map(stripAnsi)
			.find((line) => line.includes("directory:"));
		expect(directoryRow).toContain("directory: ~/project (main)");
	});

	it("omits the branch suffix outside a repository", () => {
		const directoryRow = renderWelcomeBox(
			{
				version: "v20261013.718adde",
				modelId: "gpt-test",
				provider: "openai",
				thinkingLevel: "high",
				showThinking: true,
				cwd: "~/project",
				hostname: "mini",
			},
			80,
		)
			.map(stripAnsi)
			.find((line) => line.includes("directory:"));
		expect(directoryRow).toContain("directory: ~/project");
		expect(directoryRow).not.toContain("(");
	});

	it("folds a long path and keeps its branch visible", () => {
		const longCwd = "~/verylongdirectoryname/anotherlongsegment/deeply/nested/finalproject";
		const directoryRow = renderWelcomeBox(
			{
				version: "v20261013.718adde",
				modelId: "gpt-test",
				provider: "openai",
				thinkingLevel: "high",
				showThinking: true,
				cwd: longCwd,
				hostname: "mini",
				branch: "main",
			},
			60,
		)
			.map(stripAnsi)
			.find((line) => line.includes("directory:"));
		expect(directoryRow).toBeDefined();
		expect(directoryRow).toContain("~/verylong");
		expect(directoryRow).toContain("(main)");
		expect(directoryRow).toContain("…");
		expect(visibleWidth(directoryRow ?? "")).toBeLessThanOrEqual(62);
	});

	it("wraps the tip to the terminal width instead of truncating it", () => {
		const lines = stripAnsi(renderWelcomeTip(40)).split("\n");
		expect(lines.length).toBeGreaterThan(1);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
		// Every word survives the wrap; nothing is dropped.
		expect(lines.join(" ")).toBe("Tip: Use /status to see the model, token usage, and context.");
	});

	it("folds the middle of a long directory path, keeping both ends", () => {
		const longCwd = "~/verylongdirectoryname/anotherlongsegment/deeply/nested/finalproject";
		const directoryRow = renderWelcomeBox(
			{
				version: "v20261013.718adde",
				modelId: "gpt-test",
				provider: "openai",
				thinkingLevel: "high",
				showThinking: true,
				cwd: longCwd,
				hostname: "mini",
			},
			60,
		)
			.map(stripAnsi)
			.find((line) => line.includes("directory:"));
		expect(directoryRow).toBeDefined();
		expect(directoryRow).toContain("~/verylong");
		expect(directoryRow).toContain("finalproject");
		expect(directoryRow).toContain("…");
		// The row keeps the box's inner width, so the fold must not overflow it.
		expect(visibleWidth(directoryRow ?? "")).toBeLessThanOrEqual(62);

		// Short paths are untouched and no ellipsis appears.
		const shortRow = renderWelcomeBox(
			{
				version: "v20261013.718adde",
				modelId: "gpt-test",
				provider: "openai",
				thinkingLevel: "high",
				showThinking: true,
				cwd: "~/project",
				hostname: "mini",
			},
			80,
		)
			.map(stripAnsi)
			.find((line) => line.includes("directory:"));
		expect(shortRow).toContain("directory: ~/project");
		expect(shortRow).not.toContain("…");
	});

	it("shows the hostname below the directory row", () => {
		const lines = renderWelcomeBox(
			{
				version: "v20261114.0.0",
				modelId: "gpt-test",
				provider: "github-copilot",
				thinkingLevel: "max",
				showThinking: true,
				cwd: "~/repo/nanopi",
				branch: "main",
				hostname: "mini",
			},
			80,
		).map(stripAnsi);
		const directoryIndex = lines.findIndex((line) => line.includes("directory:"));
		const hostnameRow = lines.find((line) => line.includes("hostname:"));
		expect(hostnameRow).toContain("hostname: mini");
		expect(lines.indexOf(hostnameRow ?? "")).toBe(directoryIndex + 1);
	});
});

describe("collectStatusRows", () => {
	it("maps nanopi fields without the Codex Visit row", () => {
		const rows = collectStatusRows(createStatusCtx(), []);
		const labels = rows.map((row) => row.label);
		expect(labels).toEqual([
			"Model:",
			"Model provider:",
			"Directory:",
			"Hostname:",
			"Session:",
			"Thinking:",
			"Token usage:",
			"Efficiency:",
			"Context:",
			"Usage totals:",
			"Memory:",
		]);
		const byLabel = new Map(rows.map((row) => [row.label, row.value]));
		expect(byLabel.get("Model:")).toBe("gpt-test");
		expect(byLabel.get("Model provider:")).toBe("openai");
		expect(byLabel.get("Hostname:")).toBeTruthy();
		expect(byLabel.get("Thinking:")).toBe("high");
		expect(byLabel.get("Token usage:")).toContain("150 total");
		expect(byLabel.get("Efficiency:")).toContain("input/request");
		expect(byLabel.get("Context:")).toContain("12.3k / 200k");
		expect(byLabel.get("Usage totals:")).toBe("indexing...");
		expect(byLabel.get("Memory:")).toContain("rss ");
		expect(labels.some((label) => label.toLowerCase().includes("visit"))).toBe(false);
	});
});

describe("/status cache diagnostics", () => {
	it("separates the all-time hit rate and coverage from this month's estimates", () => {
		const ctx = {
			...createStatusCtx(),
			sessionManager: { ...createStatusCtx().sessionManager, getEntries: () => [] },
			getLoadedResources: () => ({ contextFiles: [], skills: [], prompts: [], extensions: [] }),
		} as ModuleCommandContext;
		const cache = { ...createCacheStats(), input: 150, cacheRead: 300, cacheUnknown: 50 };
		const ledger = {
			updatedAt: null,
			files: 1,
			cache,
			totals: { ...cache, models: 1, responses: 3, reportedCacheFiles: 1 },
			monthCache: {
				...createCacheStats(),
				observedRequests: 3,
				missedTokens: 8000,
				missedCost: 0.034,
				reasonCounts: { tools_changed: 2, provider_unattributed: 1 },
			},
		};
		const rows = collectStatusRows(ctx, [], ledger);
		expect(rows).toContainEqual({ label: "Prompt cache:", value: "75.0% hit · 88.9% known" });
		expect(rows.find(({ label }) => label === "Cache waste:")?.value).toContain("$0.034 this month");
		expect(collectStatusSections(ctx, ledger)).toEqual([
			{ title: "Cache reasons this month", items: ["tools_changed 67%", "provider_unattributed 33%"] },
		]);
	});
});

describe("wrapStatusText", () => {
	it("wraps on spaces and keeps overlong words on their own line", () => {
		expect(wrapStatusText("alpha beta gamma", 11)).toEqual(["alpha beta", "gamma"]);
		expect(wrapStatusText("alpha", 3)).toEqual(["alpha"]);
		expect(wrapStatusText("", 10)).toEqual([""]);
	});
});

describe("collectStatusSections", () => {
	it("lists context files, skills, prompts, and extensions from getLoadedResources", () => {
		const ctx = {
			...createStatusCtx(),
			sessionManager: { ...createStatusCtx().sessionManager, getEntries: () => [] },
			cwd: "/repo",
			hostname: "mini",
			getLoadedResources: () => ({
				contextFiles: [{ path: "/repo/.nanopi/SYSTEM.md" }, { path: "/repo/AGENTS.md" }],
				skills: [{ name: "zeta", path: "/repo/.nanopi/skills/zeta/SKILL.md" }],
				prompts: [{ name: "review", path: "/repo/.nanopi/prompts/review.md" }],
				extensions: [
					{
						path: "/repo/.nanopi/extensions/plan-mode/index.ts",
						sourceInfo: {
							path: "/repo/.nanopi/extensions/plan-mode/index.ts",
							source: "local",
							scope: "project",
							origin: "top-level",
						},
					},
				],
			}),
		} as unknown as ModuleCommandContext;

		const sections = collectStatusSections(ctx);
		expect(sections).toEqual([
			{ title: "Context", items: [".nanopi/SYSTEM.md", "AGENTS.md"] },
			{ title: "Skills", items: ["zeta"] },
			{ title: "Prompts", items: ["/review"] },
			{ title: "Extensions", items: ["plan-mode"] },
		]);
	});

	it("omits empty sections", () => {
		const ctx = {
			...createStatusCtx(),
			sessionManager: { ...createStatusCtx().sessionManager, getEntries: () => [] },
			cwd: "/repo",
			hostname: "mini",
			getLoadedResources: () => ({ contextFiles: [], skills: [], prompts: [], extensions: [] }),
		} as unknown as ModuleCommandContext;

		expect(collectStatusSections(ctx)).toEqual([]);
	});
});

describe("status usage sections", () => {
	function usageEntry(timestamp: string, input: number, output: number, cost: number) {
		return {
			type: "message",
			id: timestamp,
			parentId: null,
			timestamp,
			message: {
				role: "assistant",
				provider: "openai",
				model: "gpt-test",
				timestamp: Date.parse(timestamp),
				usage: {
					input,
					output,
					cacheRead: 0,
					cacheWrite: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
				},
			},
		};
	}

	it("buckets current-session usage by local calendar period", () => {
		const now = new Date(2026, 11, 15, 12, 0);
		const entries = [
			usageEntry(new Date(2025, 5, 1).toISOString(), 1_000, 100, 1),
			usageEntry(new Date(2026, 0, 5).toISOString(), 200, 20, 0.2),
			usageEntry(new Date(2026, 11, 1, 9, 0).toISOString(), 30, 3, 0.03),
			usageEntry(new Date(2026, 11, 14, 9, 0).toISOString(), 4, 1, 0.01),
			usageEntry(new Date(2026, 11, 15, 9, 0).toISOString(), 1, 1, 0.005),
		] as unknown as SessionEntry[];
		const periods = new Map(collectPeriodUsage(entries, now).map(({ period, totals }) => [period, totals]));
		expect(periods.get("today")?.input).toBe(1);
		expect(periods.get("week")?.input).toBe(5);
		expect(periods.get("month")?.input).toBe(35);
		expect(periods.get("year")?.input).toBe(235);
		expect(periods.get("all")?.input).toBe(1_235);
		expect(new Date(periodStart("today", now)).getHours()).toBe(0);
		expect(new Date(periodStart("month", now)).getDate()).toBe(1);
		expect(formatPeriodUsage(periods.get("today")!)).toBe("2 tokens (in 1, out 1), $0.01");
	});

	it("lists the period and model sections in /status", () => {
		const now = new Date();
		const ctx = {
			...createStatusCtx(),
			sessionManager: {
				...createStatusCtx().sessionManager,
				getEntries: () => [usageEntry(now.toISOString(), 1_500, 500, 0.25)],
			},
			getLoadedResources: () => ({ contextFiles: [], skills: [], prompts: [], extensions: [] }),
		} as unknown as ModuleCommandContext;
		const sections = collectStatusSections(ctx);
		expect(sections[0]?.title).toBe("Usage by period");
		expect(sections[0]?.items[0]).toBe("today: 2.0k tokens (in 1.5k, out 500), $0.25");
		expect(sections[1]).toEqual({ title: "Usage by model", items: ["openai/gpt-test: 2.0k / $0.25"] });
	});

	it("omits both sections when the current session has no usage", () => {
		const ctx = {
			...createStatusCtx(),
			sessionManager: { ...createStatusCtx().sessionManager, getEntries: () => [] },
			getLoadedResources: () => ({ contextFiles: [], skills: [], prompts: [], extensions: [] }),
		} as unknown as ModuleCommandContext;
		expect(collectStatusSections(ctx)).toEqual([]);
	});
});
