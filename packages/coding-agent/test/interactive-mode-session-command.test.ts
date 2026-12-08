import { type CacheTelemetry, fauxAssistantMessage, type Usage } from "@nanopi/pi-ai";
import { Container, ProcessTerminal, visibleWidth } from "@nanopi/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import type { CacheStatsIndex } from "../src/core/cache-stats.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness } from "./suite/harness.ts";

const unreported: Usage = {
	input: 50,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 60,
	cost: { input: 0.375, output: 0.125, cacheRead: 0, cacheWrite: 0, total: 0.5 },
};

function renderSessionCommand(usage: Usage, warmingUsage?: Usage, previous?: Usage, width = 80): string {
	const model = { provider: "anthropic", id: "test-model" };
	const sessionManager = SessionManager.inMemory();
	if (previous) {
		const previousEntryId = sessionManager.appendMessage({
			...fauxAssistantMessage("previous"),
			provider: model.provider,
			model: model.id,
			usage: previous,
		});
		if (usage.cache) usage = { ...usage, cache: { ...usage.cache, previousEntryId } };
	}
	sessionManager.appendMessage({
		role: "assistant",
		api: "anthropic-messages",
		provider: model.provider,
		model: model.id,
		content: [],
		stopReason: "stop",
		timestamp: 1,
		usage,
	});
	if (warmingUsage) sessionManager.appendUsage("cache_warm", model.provider, model.id, warmingUsage);

	const context = {
		session: {
			getSessionStats: AgentSession.prototype.getSessionStats,
			sessionManager,
			sessionId: sessionManager.getSessionId(),
			sessionFile: undefined,
			getContextUsage: () => undefined,
			model,
			modelRuntime: { getModel: () => undefined },
		},
		sessionManager,
		settingsManager: { getCacheWarmingMode: () => "off" },
		chatContainer: new Container(),
		ui: { requestRender: vi.fn() },
	};
	const prototype = InteractiveMode.prototype as unknown as { handleSessionCommand(this: typeof context): void };
	prototype.handleSessionCommand.call(context);
	const lines = context.chatContainer.render(width);
	expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
	return lines.map((line) => stripAnsi(line).trim()).join("\n");
}

describe("InteractiveMode /session", () => {
	beforeAll(() => initTheme());

	// PR #75: no subsequent /session should be needed to release a retired transcript.
	it("reuses the index within a session and releases it at invalidation", async () => {
		const harness = await createHarness();
		try {
			const runtime = new AgentSessionRuntime(
				harness.session,
				{
					cwd: harness.tempDir,
					agentDir: harness.tempDir,
					modelRuntime: harness.session.modelRuntime,
					settingsManager: harness.settingsManager,
					resourceLoader: harness.session.resourceLoader,
					diagnostics: [],
				},
				async () => {
					throw new Error("replacement not available");
				},
			);
			const terminal = new ProcessTerminal();
			for (const method of ["write", "hideCursor", "setTitle"] as const) {
				vi.spyOn(terminal, method).mockImplementation(() => {});
			}
			const mode = new InteractiveMode(runtime, { terminal }) as unknown as {
				cacheStatsIndex?: CacheStatsIndex;
				handleSessionCommand(): void;
			};
			harness.sessionManager.appendMessage(fauxAssistantMessage("outgoing response"));
			mode.handleSessionCommand();
			const original = mode.cacheStatsIndex;
			expect(original).toBeDefined();
			mode.handleSessionCommand();
			expect(mode.cacheStatsIndex).toBe(original);
			// The failed replacement never rebinds the UI; invalidation still drops the index.
			await expect(runtime.newSession()).rejects.toThrow("replacement not available");
			expect(mode.cacheStatsIndex).toBeUndefined();
		} finally {
			harness.cleanup();
		}
	});

	it("excludes unreported tokens from the cache split, not billed Input or Cost", () => {
		const output = renderSessionCommand(unreported, {
			input: 80,
			output: 10,
			cacheRead: 300,
			cacheWrite: 20,
			cacheReported: true,
			totalTokens: 410,
			cost: { input: 0.5, output: 0.125, cacheRead: 0.375, cacheWrite: 0.25, total: 1.25 },
		});
		expect(output).toContain(
			[
				"Tokens",
				"Input: 450",
				"Cached: 300 (75.0%)",
				"Uncached: 100 (20 written to cache)",
				"Cache not reported: 50",
				"Output: 20",
				"Total: 470",
			].join("\n"),
		);
		expect(output).toContain("Cost\nTotal: $1.750");
	});

	it("shows a 0.0% hit rate when zero cache reads were reported", () => {
		const output = renderSessionCommand({ ...unreported, cacheReported: true });
		expect(output).toContain("Tokens\nInput: 50\nCached: 0 (0.0%)\nUncached: 50\nOutput: 10\nTotal: 60");
		expect(output).toContain("Cost\nTotal: $0.500");
	});

	it.each([44, 80])("renders observed reasons and historical cost at %i columns", (width) => {
		const cache: CacheTelemetry = {
			version: 1,
			prefixHash: "base",
			systemHash: "sys",
			toolsHash: "tools",
			toolSchemaTokens: 20,
			bodyHash: "body",
			bodyMessages: 1,
			carriedMessages: 0,
			bodyChanged: false,
			modelKey: "anthropic/test-model",
			cacheRetention: "short",
			scopeHash: "stable",
			thinkingLevel: "off",
			primaryReason: "cold_start",
			reasons: ["cold_start"],
			expected: true,
			coldStart: true,
			modelChanged: false,
			cacheReported: true,
		};
		const previous: Usage = { ...unreported, input: 0, cacheWrite: 100, cacheReported: true, cache };
		const output = renderSessionCommand(
			{
				...unreported,
				input: 80,
				cacheRead: 20,
				cacheReported: true,
				cacheUnknown: 0,
				cost: { input: 0.08, output: 0.01, cacheRead: 0.002, cacheWrite: 0, total: 0.092 },
				cache: {
					...cache,
					prefixHash: "changed",
					primaryReason: "tools_changed",
					reasons: ["tools_changed"],
					coldStart: false,
					expected: false,
					carriedMessages: 1,
				},
			},
			undefined,
			previous,
			width,
		);
		expect(output).toContain("Warm hit: 20.0% (after cold start)");
		expect(output).toContain("tokens / $0.072");
		expect(output).toContain("tools_changed 1 request");
		expect(output).toContain("Prefix changes: 1");
	});

	it("does not show a cache split when only unreported prompt tokens were billed", () => {
		const output = renderSessionCommand(unreported);
		expect(output).toContain("Tokens\nInput: 50\nCache not reported: 50\nOutput: 10\nTotal: 60");
		expect(output).toContain("Cost\nTotal: $0.500");
	});
});
