import { deepStrictEqual, match, ok, strictEqual } from "node:assert";
import { fauxAssistantMessage, type TranscriptContext } from "@nanopi/pi-ai/compat";
import { describe, it } from "vitest";
import type { ModuleContext, ToolExecutionEndEvent, ToolExecutionStartEvent } from "../src/core/modules/types.ts";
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
import { createHarness } from "./suite/harness.ts";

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
		// Approximate chars/4 count; stay within a small factor of the configured budget.
		ok(section.length < MAX_LEDGER_INJECT_TOKENS * 8, "section must stay bounded");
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

function resultWith(text: string): unknown {
	return { content: [{ type: "text", text }] };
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
			args: { ref: "E1" },
			...ctx,
		});
		surface.emitEnd({
			type: "tool_execution_end",
			toolCallId: "c1",
			toolName: "recall_context",
			result: resultWith("some recalled text here"),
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

		const final = snapshots.at(-1)!;
		strictEqual(final.calls, 2);
		strictEqual(final.successes, 1);
		strictEqual(final.failures, 1);
		strictEqual(final.refs, 2);
		deepStrictEqual(final.recentRefs, ["E1", "E2"]);
		ok(final.tokens > 0);
		strictEqual(logs.length, 4);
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
			result: resultWith("restored text"),
			isError: false,
		});

		ok(final, "a snapshot should be persisted");
		strictEqual(final!.calls, 8, "calls continue from the persisted total, not from zero");
		strictEqual(final!.successes, 6);
		strictEqual(final!.failures, 2);
		strictEqual(final!.refs, 8);
		deepStrictEqual(final!.recentRefs, ["E1", "E2", "E3"]);
		ok(final!.tokens > 320, "tokens accumulate on top of the restored total");
	});
});

describe("context-ledger module integration", () => {
	it("injects the ledger section into the request and keeps it across compaction rewrites", async () => {
		const harness = await createHarness({
			modules: [{ name: "context-ledger", factory: contextLedger }],
		});
		try {
			// One durable instruction, written before the first request.
			harness.sessionManager.appendCustomEntry(LEDGER_CUSTOM_TYPE, {
				kind: "constraint",
				text: "always reply in Chinese",
			});
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(providerContext: TranscriptContext) => {
					requests.push(providerContext);
					return fauxAssistantMessage("ok");
				},
			]);
			await harness.session.prompt("hello");

			const head = requests[0]!.messages.find((message) => message.role === "system");
			ok(head && "sections" in head && head.sections, "leading system message carries sections");
			const ledgerSection = (head.sections as Record<string, string | null>)[LEDGER_SECTION_NAME];
			ok(ledgerSection, "context_ledger section was injected");
			match(ledgerSection, /always reply in Chinese/);
			match(ledgerSection, /\[Constraint\]/);

			// Compaction rewrites the transcript but not the branch's custom entries, so the
			// ledger fold still sees the instruction afterwards.
			deepStrictEqual(
				readLedger(harness.sessionManager.getBranch()).map((item) => item.text),
				["always reply in Chinese"],
			);
		} finally {
			harness.cleanup();
		}
	});
});
