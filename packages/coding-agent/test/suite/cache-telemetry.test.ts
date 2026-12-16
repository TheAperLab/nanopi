import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@nanopi/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@nanopi/pi-ai";
import { Container } from "@nanopi/pi-tui";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeCacheStats } from "../../src/core/cache-stats.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, type Harness } from "./harness.ts";

const directories: string[] = [];
const harnesses: Harness[] = [];

afterEach(() => {
	vi.useRealTimers();
	for (const harness of harnesses.splice(0)) harness.cleanup();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const tool: AgentTool = {
	name: "next",
	label: "Next",
	description: "Return the next item",
	parameters: Type.Object({ index: Type.Number() }),
	execute: async () => ({ content: [{ type: "text", text: "next item" }], details: {} }),
};

function assistantEntries(manager: SessionManager) {
	return manager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "message" && entry.message.role === "assistant"
				? [{ id: entry.id, usage: entry.message.usage }]
				: [],
		);
}

describe("request cache telemetry", () => {
	// PR #75: a credential's long retention must affect expiry unless explicitly overridden.
	it.each([
		{ explicit: undefined, retention: "long", reason: "provider_unattributed", expected: false },
		{ explicit: "short" as const, retention: "short", reason: "cache_expired", expected: true },
	])("uses the prepared model and $retention cache policy without resolving auth twice", async (testCase) => {
		const harness = await createHarness({ settings: { compaction: { enabled: false } } });
		harnesses.push(harness);
		const modelRuntime = harness.session.modelRuntime;
		const baseUrl = "https://prepared.example.test";
		const auth = vi.spyOn(modelRuntime, "getAuth").mockResolvedValue({
			auth: { baseUrl, apiKey: "fake-key", headers: { authorization: "fake-secret-header" } },
			env: { NANOPI_CACHE_RETENTION: "long", PRIVATE_ENV: "fake-secret-env" },
		});
		const { session } = await createAgentSession({
			cwd: harness.tempDir,
			agentDir: harness.tempDir,
			modelRuntime,
			model: { ...harness.getModel(), promptCache: { short: 300, long: 3600 } },
			settingsManager: harness.settingsManager,
			resourceLoader: harness.session.resourceLoader,
			sessionManager: harness.sessionManager,
			noTools: "all",
		});
		try {
			const observe = vi.spyOn(session.agent, "observeRequest");
			const stream = session.agent.streamFunction;
			let calls = 0;
			session.agent.streamFunction = async (model, context, options, onRequestPrepared) => {
				const first = calls++ === 0;
				const response = await stream(
					model,
					context,
					{ ...options, cacheRetention: testCase.explicit },
					onRequestPrepared,
				);
				const message = await response.result();
				Object.assign(message.usage, {
					input: first ? 0 : 100,
					cacheRead: 0,
					cacheWrite: first ? 100 : 0,
					cacheReported: true,
					cacheUnknown: 0,
				});
				return response;
			};
			harness.setResponses([fauxAssistantMessage("cached"), fauxAssistantMessage("miss")]);
			vi.useFakeTimers({ toFake: ["Date"] });
			const start = Date.now();
			await session.prompt("first");
			vi.setSystemTime(start + 600_000);
			await session.prompt("second");

			expect(auth).toHaveBeenCalledTimes(2);
			expect(observe).toHaveBeenCalledTimes(2);
			for (const [model, , options] of observe.mock.calls) {
				expect(model.baseUrl).toBe(baseUrl);
				expect(options.cacheRetention).toBe(testCase.retention);
				for (const key of ["apiKey", "env", "headers"]) expect(options).not.toHaveProperty(key);
			}
			const [first, second] = assistantEntries(harness.sessionManager);
			expect(first.usage.cache?.scopeHash).toEqual(expect.any(String));
			expect(second.usage.cache).toMatchObject({
				cacheRetention: testCase.retention,
				idleMs: 600_000,
				primaryReason: testCase.reason,
				expected: testCase.expected,
				previousEntryId: first.id,
				scopeHash: first.usage.cache?.scopeHash,
			});
		} finally {
			session.dispose();
		}
	});

	it("persists actual tool, system and context-edit observations and rebuilds from JSONL", async () => {
		const dir = mkdtempSync(join(tmpdir(), "nanopi-cache-probe-"));
		directories.push(dir);
		const manager = SessionManager.create(dir, dir);
		let system = "system-sentinel-one";
		const harness = await createHarness({
			sessionManager: manager,
			settings: { compaction: { enabled: false } },
			tools: [tool],
			initialActiveToolNames: [tool.name],
			modules: [
				(api) => {
					api.on("before_agent_start", () => ({ systemPrompt: system }));
				},
			],
		});
		harnesses.push(harness);
		harness.session.agent.sessionId = manager.getSessionId();
		const stream = harness.session.agent.streamFunction;
		harness.session.agent.streamFunction = async (model, context, options) => {
			const result = await stream(model, context, options);
			// Faux knows its split even for a zero read and zero write.
			const response = await result.result();
			response.usage.cacheReported = true;
			response.usage.cacheUnknown = 0;
			return result;
		};
		harness.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("reply")));
		await harness.session.prompt("body-sentinel-first");
		const target = manager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user")!;
		harness.session.setActiveToolsByName([]);
		await harness.session.prompt("changed tools");
		system = "system-sentinel-two";
		await harness.session.prompt("changed system");
		manager.appendContextEdit(target.id, { content: "body-sentinel-edited" });
		await harness.session.prompt("edited prior message");

		const responses = assistantEntries(manager);
		const caches = responses.map(({ usage }) => usage.cache!);
		expect(caches[0]).toMatchObject({ primaryReason: "cold_start", expected: true });
		expect(caches[1].reasons).toContain("tools_changed");
		expect(caches[1].toolsHash).not.toBe(caches[0].toolsHash);
		expect(caches[2].reasons).toContain("system_changed");
		expect(caches[2].systemHash).not.toBe(caches[1].systemHash);
		expect(caches[3]).toMatchObject({
			primaryReason: "body_rewrite",
			bodyChange: "context_edit",
			firstChangedMessage: 0,
			expected: true,
			previousEntryId: responses[2].id,
		});
		expect(JSON.stringify(caches)).not.toMatch(/(?:body|system)-sentinel|faux-key|Return the next item/);
		initTheme();
		const view = {
			session: harness.session,
			sessionManager: manager,
			settingsManager: harness.settingsManager,
			chatContainer: new Container(),
			ui: { requestRender() {} },
		};
		const mode = InteractiveMode.prototype as unknown as { handleSessionCommand(this: typeof view): void };
		mode.handleSessionCommand.call(view);
		const text = stripAnsi(view.chatContainer.render(80).join("\n"));
		for (const reason of ["tools_changed", "system_changed", "body_rewrite"]) expect(text).toContain(reason);

		const read = SessionManager.open(manager.getSessionFile()!);
		expect(assistantEntries(read).map(({ usage }) => usage.cache)).toEqual(caches);
		expect(computeCacheStats(read.getEntries())).toEqual(computeCacheStats(manager.getEntries()));
	});

	it("keeps a rewind pending across a deferred response, and resets comparisons after compaction", async () => {
		const harness = await createHarness({ settings: { compaction: { enabled: false } } });
		harnesses.push(harness);
		const { session, sessionManager: manager } = harness;
		session.agent.sessionId = manager.getSessionId();
		harness.setResponses([
			fauxAssistantMessage("first reply"),
			fauxAssistantMessage("second reply"),
			fauxAssistantMessage([], { stopReason: "deferred" }),
			fauxAssistantMessage("branch reply"),
			fauxAssistantMessage("compacted reply"),
		]);
		await session.prompt("first");
		await session.prompt("second");
		const [first] = assistantEntries(manager);
		await session.navigateTree(first.id);
		// PR #75: even with billed usage, a deferred response cannot be the next comparison baseline.
		await session.prompt("deferred request");
		const deferred = assistantEntries(manager).at(-1)?.usage.cache;
		expect(deferred?.bodyChange).toBe("rewind");
		expect(deferred?.scopeHash).toBeUndefined();
		await session.prompt("new branch");
		const branch = assistantEntries(manager).at(-1)!;
		expect(branch.usage.cache).toMatchObject({ primaryReason: "body_rewrite", bodyChange: "rewind", expected: true });
		expect(branch.usage.cache?.previousEntryId).toBeUndefined();
		manager.appendCompaction("summary", branch.id, 200);
		await session.prompt("after compaction");
		expect(assistantEntries(manager).at(-1)?.usage.cache).toMatchObject({
			primaryReason: "context_reset",
			expected: true,
			coldStart: false,
		});
		expect(computeCacheStats(manager.getEntries())).toMatchObject({ compactions: 1, missedTokens: 0 });
	});

	it.each([false, true])(
		"guards cache stability at the tail of a long tool loop with auto compaction %s",
		async (autoCompaction) => {
			const harness = await createHarness({
				models: [{ id: "faux-cache-guard", contextWindow: 200_000 }],
				tools: [tool],
				initialActiveToolNames: [tool.name],
				settings: { compaction: { enabled: autoCompaction, inContext: autoCompaction, growthGateTokens: 0 } },
				appendSystemPrompt: ["Stable prefix. ".repeat(256)],
			});
			harnesses.push(harness);
			Object.assign(harness.session.model!, {
				compat: { supportsMidConvoSystemMessages: true, supportsInContextCompaction: true },
			});
			const { session, sessionManager } = harness;
			session.agent.sessionId = sessionManager.getSessionId();
			harness.setResponses([
				...Array.from({ length: 40 }, (_, index) =>
					fauxAssistantMessage(fauxToolCall("next", { index }, { id: `next-${index}` }), {
						stopReason: "toolUse",
					}),
				),
				fauxAssistantMessage("done"),
			]);
			await session.prompt("Run the loop.");

			const responses = assistantEntries(sessionManager);
			expect(responses).toHaveLength(41);
			expect(harness.getPendingResponseCount()).toBe(0);
			expect(
				sessionManager
					.getEntries()
					.filter((entry) => entry.type === "message" && entry.message.role === "toolResult"),
			).toHaveLength(40);
			expect(responses.every(({ usage }) => usage.cache?.cacheReported)).toBe(true);
			const prefixChanges = responses
				.slice(1)
				.filter(({ usage }, index) => usage.cache!.prefixHash !== responses[index].usage.cache!.prefixHash).length;
			expect(prefixChanges).toBe(0);
			const tail = responses
				.slice(-10)
				.map(({ usage }) => usage.cacheRead / (usage.input + usage.cacheRead + usage.cacheWrite));
			expect(tail.reduce((sum, rate) => sum + rate, 0) / tail.length).toBeGreaterThanOrEqual(0.9);
			expect(computeCacheStats(sessionManager.getEntries())).toMatchObject({
				prefixChanges: 0,
				compactions: 0,
				missedTokens: 0,
			});
			expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		},
	);

	it("lets the long-loop guard reach automatic compaction when the window is small", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-cache-guard-small", contextWindow: 512 }],
			tools: [tool],
			initialActiveToolNames: [tool.name],
			settings: {
				compaction: {
					enabled: true,
					inContext: true,
					reserveTokens: 1024,
					keepRecentTokens: 1024,
					growthGateTokens: 0,
				},
			},
			appendSystemPrompt: ["Stable prefix. ".repeat(256)],
		});
		harnesses.push(harness);
		Object.assign(harness.session.model!, {
			compat: { supportsMidConvoSystemMessages: true, supportsInContextCompaction: true },
		});
		const { session } = harness;
		session.agent.sessionId = harness.sessionManager.getSessionId();
		harness.setResponses([
			...Array.from({ length: 40 }, (_, index) =>
				fauxAssistantMessage(fauxToolCall("next", { index }, { id: `next-${index}` }), { stopReason: "toolUse" }),
			),
			fauxAssistantMessage("done"),
		]);
		await session.prompt("Run the loop.");

		expect(harness.getPendingResponseCount()).toBe(0);
		expect(harness.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(
			expect.arrayContaining(["threshold"]),
		);
		expect(harness.eventsOfType("compaction_end").length).toBeGreaterThan(0);
	});
});
