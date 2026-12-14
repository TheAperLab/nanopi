import { deepStrictEqual, match, ok, strictEqual } from "node:assert";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type TranscriptContext } from "@nanopi/pi-ai/compat";
import { countTextTokens } from "@nanopi/pi-ai/module-surface";
import { describe, it } from "vitest";
import type { ModuleContext, ToolExecutionEndEvent, ToolExecutionStartEvent } from "../src/core/modules/types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import type { SessionEntry } from "../src/core/session-store.ts";
import contextLedger from "../src/modules/context-ledger/index.ts";
import {
	isLedgerEntry,
	LEDGER_CUSTOM_TYPE,
	LEDGER_SECTION_NAME,
	MAX_LEDGER_INJECT_TOKENS,
	readLedger,
	renderLedgerSection,
} from "../src/modules/context-ledger/ledger.ts";
import { formatLedgerItems, isLedgerAddCommand } from "../src/modules/context-ledger/prompt.ts";
import {
	emptyStats,
	RECALL_OBS_CUSTOM_TYPE,
	type RecallStats,
	readRecallStats,
	watchRecall,
} from "../src/modules/context-ledger/recall-observability.ts";
import { createHarness, createTestUiContext, getMessageText } from "./suite/harness.ts";

const oversizedInstruction = "oversized instruction ".repeat(2_000);

function ledgerEntry(id: string, kind: string, text: string): SessionEntry {
	return {
		type: "custom",
		customType: LEDGER_CUSTOM_TYPE,
		data: { kind, text },
		id,
		parentId: null,
		timestamp: "2026-12-14T00:00:00.000Z",
	} as unknown as SessionEntry;
}

function messageEntry(id: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: "u1",
		timestamp: "2026-12-14T00:00:01.000Z",
		message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
	} as unknown as SessionEntry;
}

describe("session ledger", () => {
	it("folds only well-formed ledger entries in path order", () => {
		const entries = [
			ledgerEntry("l1", "constraint", "use pnpm"),
			messageEntry("u1"),
			ledgerEntry("l2", "correction", "actually use npm"),
			{ ...ledgerEntry("bad", "bogus", "ignore me"), data: { kind: "bogus", text: "ignore me" } },
			{ ...ledgerEntry("blank", "preference", "   "), data: { kind: "preference", text: "   " } },
		];
		deepStrictEqual(
			readLedger(entries).map((item) => [item.kind, item.text]),
			[
				["constraint", "use pnpm"],
				["correction", "actually use npm"],
			],
		);
		strictEqual(isLedgerEntry(entries[0]!), true);
		strictEqual(isLedgerEntry(entries[1]!), false);
	});

	it("render includes every entry when under budget and labels corrections", () => {
		const section = renderLedgerSection([
			{ id: "l1", kind: "constraint", text: "use pnpm" },
			{ id: "l2", kind: "correction", text: "field is foo, not bar" },
		]);
		match(section, /\[Constraint\] use pnpm/);
		match(section, /\[Correction\] field is foo, not bar/);
		match(section, /later Correction overrides/);
	});

	it("drops the oldest entries when the ledger exceeds the inject budget", () => {
		const items = Array.from({ length: 400 }, (_, i) => ({
			id: `l${i}`,
			kind: "preference" as const,
			text: `rule ${i}: ${"x".repeat(40)}`,
		}));
		const section = renderLedgerSection(items);
		ok(section.includes("rule 399"), "newest rule must survive");
		ok(!section.includes("rule 0:"), "oldest rule must be dropped");
		ok(countTextTokens(section) <= MAX_LEDGER_INJECT_TOKENS, "section must stay bounded");
	});

	it("keeps the token cap for oversized ledger entries already on disk", () => {
		const section = renderLedgerSection(
			readLedger([
				ledgerEntry("l1", "preference", "reply in Chinese"),
				ledgerEntry("l2", "constraint", oversizedInstruction),
				ledgerEntry("l3", "correction", "actually reply in Spanish"),
				ledgerEntry("l4", "correction", oversizedInstruction),
			]),
		);
		ok(countTextTokens(section) <= MAX_LEDGER_INJECT_TOKENS);
		ok(!section.includes("oversized instruction"));
		match(section, /reply in Chinese/);
		match(section, /actually reply in Spanish/);
	});

	it("renders an explicit empty note when no ledger entries exist", () => {
		match(renderLedgerSection([]), /none recorded yet/);
	});

	it("parses /ledger add commands strictly", () => {
		deepStrictEqual(isLedgerAddCommand("add constraint use pnpm"), { kind: "constraint", text: "use pnpm" });
		deepStrictEqual(isLedgerAddCommand("add correction field is foo"), { kind: "correction", text: "field is foo" });
		strictEqual(isLedgerAddCommand("add bogus text"), undefined);
		strictEqual(isLedgerAddCommand("add constraint  "), undefined);
		strictEqual(isLedgerAddCommand("list"), undefined);
		strictEqual(formatLedgerItems([])[0], "(empty)");
	});
});

type StartHandler = (event: ToolExecutionStartEvent, ctx: ModuleContext) => void;
type EndHandler = (event: ToolExecutionEndEvent, ctx: ModuleContext) => void;

function fakeWatchSurface(persistedEntries: readonly SessionEntry[] = []) {
	let startHandler: StartHandler | undefined;
	let endHandler: EndHandler | undefined;
	const on = (event: string, handler: StartHandler | EndHandler): (() => void) => {
		if (event === "tool_execution_start") startHandler = handler as StartHandler;
		else endHandler = handler as EndHandler;
		return () => {};
	};
	const pi = { on } as unknown as Parameters<typeof watchRecall>[0];
	const ctx = { sessionManager: { getEntries: () => persistedEntries } } as unknown as ModuleContext;
	return {
		pi,
		emitStart: (event: ToolExecutionStartEvent) => startHandler?.(event, ctx),
		emitEnd: (event: ToolExecutionEndEvent) => endHandler?.(event, ctx),
	};
}

function recallResult(text: string, tokens: number, strategy: string): unknown {
	return { content: [{ type: "text", text }], details: { strategy, tokens } };
}

describe("recall observability", () => {
	it("counts calls, successes, failures, refs and restored tokens", () => {
		const surface = fakeWatchSurface();
		const snapshots: RecallStats[] = [];
		const logs: string[] = [];
		watchRecall(
			surface.pi,
			(stats) => snapshots.push({ ...stats, recentRefs: [...stats.recentRefs] }),
			(message) => logs.push(message),
		);
		const ctx = {} as ModuleContext;
		surface.emitStart({
			type: "tool_execution_start",
			toolCallId: "c1",
			toolName: "recall_context",
			args: { ref: "[r1]" },
			...ctx,
		});
		surface.emitEnd({
			type: "tool_execution_end",
			toolCallId: "c1",
			toolName: "recall_context",
			result: recallResult("Recalled [r1]. The content follows this message.", 1_003, "numbered"),
			isError: false,
		});
		surface.emitStart({
			type: "tool_execution_start",
			toolCallId: "c2",
			toolName: "recall_context",
			args: { ref: "E2" },
			...ctx,
		});
		surface.emitEnd({
			type: "tool_execution_end",
			toolCallId: "c2",
			toolName: "recall_context",
			result: undefined,
			isError: true,
		});
		surface.emitStart({
			type: "tool_execution_start",
			toolCallId: "c3",
			toolName: "recall_context",
			args: { ref: "list" },
		});
		surface.emitEnd({
			type: "tool_execution_end",
			toolCallId: "c3",
			toolName: "recall_context",
			result: recallResult("Available replaced regions: E1", 8, "index"),
			isError: false,
		});

		const final = snapshots.at(-1)!;
		strictEqual(final.calls, 3);
		strictEqual(final.successes, 2);
		strictEqual(final.failures, 1);
		strictEqual(final.refs, 3);
		deepStrictEqual(final.recentRefs, ["[r1]", "E2", "list"]);
		strictEqual(final.tokens, 1_003);
		strictEqual(logs.length, 6);
	});

	it("counts one attempt when steering emits a duplicate start for a skipped recall", () => {
		const surface = fakeWatchSurface();
		const snapshots: RecallStats[] = [];
		watchRecall(surface.pi, (stats) => snapshots.push(stats));
		const start = {
			type: "tool_execution_start",
			toolCallId: "skipped",
			toolName: "recall_context",
			args: { ref: "[r1]" },
		} satisfies ToolExecutionStartEvent;
		surface.emitStart(start);
		surface.emitStart(start);
		surface.emitEnd({
			type: "tool_execution_end",
			toolCallId: "skipped",
			toolName: "recall_context",
			result: undefined,
			isError: true,
		});
		strictEqual(snapshots.length, 2);
		deepStrictEqual(snapshots.at(-1), {
			calls: 1,
			successes: 0,
			failures: 1,
			refs: 1,
			recentRefs: ["[r1]"],
			tokens: 0,
		});
	});

	it("ignores unrelated tools and nested recall calls", () => {
		const surface = fakeWatchSurface();
		const snapshots: RecallStats[] = [];
		watchRecall(surface.pi, (stats) => snapshots.push(stats));
		surface.emitStart({ type: "tool_execution_start", toolCallId: "a", toolName: "read", args: {} });
		surface.emitEnd({
			type: "tool_execution_end",
			toolCallId: "a",
			toolName: "read",
			result: undefined,
			isError: false,
		});
		surface.emitStart({
			type: "tool_execution_start",
			toolCallId: "b",
			toolName: "recall_context",
			args: { ref: "E1" },
			parentToolCallId: "other",
		});
		strictEqual(snapshots.length, 0, "no persistence for unrelated or nested calls");
	});

	it("reads the newest stats entry from a branch", () => {
		const older: RecallStats = { ...emptyStats(), calls: 1 };
		const newer: RecallStats = { calls: 3, successes: 2, failures: 1, refs: 3, recentRefs: ["E1"], tokens: 100 };
		const entries = [
			{ type: "custom", customType: RECALL_OBS_CUSTOM_TYPE, data: older, id: "o1", parentId: null, timestamp: "t1" },
			{ type: "message", id: "m1", parentId: "o1", timestamp: "t2", message: {} },
			{ type: "custom", customType: RECALL_OBS_CUSTOM_TYPE, data: newer, id: "o2", parentId: "m1", timestamp: "t3" },
		] as unknown as SessionEntry[];
		deepStrictEqual(readRecallStats(entries), newer);
		deepStrictEqual(readRecallStats([messageEntry("m")]), emptyStats());
	});

	it("resumes counters from the persisted aggregate after a reload", () => {
		// A factory re-run starts with empty in-memory stats; the first event must accumulate on
		// top of the newest on-disk snapshot rather than overwriting it with a near-zero value.
		const persisted: RecallStats = {
			calls: 7,
			successes: 5,
			failures: 2,
			refs: 7,
			recentRefs: ["E1", "E2"],
			tokens: 320,
		};
		const entries = [
			{
				type: "custom",
				customType: RECALL_OBS_CUSTOM_TYPE,
				data: persisted,
				id: "o1",
				parentId: null,
				timestamp: "t1",
			},
		] as unknown as SessionEntry[];
		const surface = fakeWatchSurface(entries);
		let final: RecallStats | undefined;
		watchRecall(surface.pi, (stats) => (final = { ...stats, recentRefs: [...stats.recentRefs] }));

		surface.emitStart({
			type: "tool_execution_start",
			toolCallId: "c1",
			toolName: "recall_context",
			args: { ref: "E3" },
		});
		surface.emitEnd({
			type: "tool_execution_end",
			toolCallId: "c1",
			toolName: "recall_context",
			result: recallResult("restored text", 3, "region"),
			isError: false,
		});

		ok(final, "a snapshot should be persisted");
		strictEqual(final!.calls, 8, "calls continue from the persisted total, not from zero");
		strictEqual(final!.successes, 6);
		strictEqual(final!.failures, 2);
		strictEqual(final!.refs, 8);
		deepStrictEqual(final!.recentRefs, ["E1", "E2", "E3"]);
		strictEqual(final!.tokens, 323, "tokens accumulate on top of the restored total");
	});
});

describe("context-ledger module integration", () => {
	it("rejects oversized writes and persists a valid first command without a chat turn", async () => {
		const dir = mkdtempSync(join(tmpdir(), "nanopi-ledger-test-"));
		try {
			const sessionManager = SessionManager.create(dir, dir);
			const harness = await createHarness({
				sessionManager,
				modules: [{ name: "context-ledger", factory: contextLedger }],
			});
			try {
				const notifications: string[] = [];
				await harness.session.bindModules({
					uiContext: createTestUiContext({ notify: (text) => notifications.push(text) }),
				});
				const file = sessionManager.getSessionFile();
				ok(file);
				strictEqual(existsSync(file), false);
				await harness.session.prompt(`/ledger add constraint ${oversizedInstruction}`);
				match(notifications.at(-1) ?? "", /cannot fit/);
				strictEqual(existsSync(file), false);
				deepStrictEqual(readLedger(sessionManager.getBranch()), []);

				await harness.session.prompt("/ledger add constraint use pnpm");
				match(notifications.at(-1) ?? "", /Ledger \+constraint: use pnpm/);
				deepStrictEqual(
					readLedger(SessionManager.open(file).getBranch()).map((item) => item.text),
					["use pnpm"],
				);
			} finally {
				harness.cleanup();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("requires an idle session for ledger writes while follow-ups can still be queued", async () => {
		const harness = await createHarness({ modules: [{ name: "context-ledger", factory: contextLedger }] });
		try {
			const notifications: string[] = [];
			await harness.session.bindModules({
				uiContext: createTestUiContext({ notify: (text) => notifications.push(text) }),
			});
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				async () => {
					started.resolve();
					await release.promise;
					return fauxAssistantMessage("first answer");
				},
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("finished");
				},
			]);
			const run = harness.session.prompt("first question");
			try {
				await started.promise;
				await harness.session.prompt("/ledger add correction reply in Spanish");
				match(notifications.at(-1) ?? "", /session is idle/);
				deepStrictEqual(readLedger(harness.sessionManager.getBranch()), []);
				await harness.session.followUp("queued question");
			} finally {
				release.resolve();
				await run;
			}
			ok(
				requests[0]?.messages.some(
					(message) => message.role === "user" && getMessageText(message) === "queued question",
				),
			);
			await harness.session.prompt("/ledger add correction reply in Spanish");
			deepStrictEqual(
				readLedger(harness.sessionManager.getBranch()).map((item) => item.text),
				["reply in Spanish"],
			);
		} finally {
			harness.cleanup();
		}
	});

	it("injects the ledger section into the request and keeps it across compaction rewrites", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1, inContext: false } },
			modules: [{ name: "context-ledger", factory: contextLedger }],
		});
		try {
			await harness.session.prompt("/ledger add constraint always reply in Chinese");
			const requests: TranscriptContext[] = [];
			const captureRequest = (context: TranscriptContext) => {
				requests.push(context);
				return fauxAssistantMessage("ok");
			};
			harness.setResponses([captureRequest, fauxAssistantMessage("recent answer")]);
			await harness.session.prompt("Earlier turn to replace");
			await harness.session.prompt("Recent turn");
			harness.setResponses([fauxAssistantMessage("History summary"), fauxAssistantMessage("Recent turn summary")]);
			await harness.session.compact();
			ok(harness.sessionManager.getBranch().some((entry) => entry.type === "compaction"));
			harness.setResponses([captureRequest]);
			await harness.session.prompt("After compaction");

			strictEqual(requests.length, 2);
			for (const request of requests) {
				const head = request.messages.find((message) => message.role === "system");
				match(head?.sections?.[LEDGER_SECTION_NAME] ?? "", /\[Constraint\] always reply in Chinese/);
			}
			const after = requests[1]!.messages.map(getMessageText);
			ok(after.some((text) => text.includes("History summary")));
			ok(!after.includes("Earlier turn to replace"));
		} finally {
			harness.cleanup();
		}
	});
});
