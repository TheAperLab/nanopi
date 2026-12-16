import { describe, expect, it } from "vitest";

import {
	buildBeforeAgentStartMessage,
	buildMinimalReminder,
	handleAutoClear,
	handleCompletionSteer,
	handleReminder,
	handleStallDetection,
	reconstructState,
} from "../handlers.ts";
import type { Todo } from "../model.ts";
import { createTodoSessionState, type TodoSessionState } from "../state.ts";

// ── helpers ─────────────────────────────────────────

function makeState(todos: Todo[], overrides: Partial<TodoSessionState> = {}): TodoSessionState {
	const s = createTodoSessionState();
	s.todos = todos;
	Object.assign(s, overrides);
	return s;
}

function todoEntry(todos: Todo[], nextId: number) {
	return {
		type: "message",
		message: { role: "toolResult", toolName: "todo", details: { todos, nextId } },
	};
}

/** reconstructState 读的是 ctx.sessionManager.buildContextEntries()（活跃分支 + 压缩视图）。 */
function makeCtx(entries: unknown[]) {
	return {
		sessionManager: { buildContextEntries: () => entries },
	} as unknown as Parameters<typeof reconstructState>[1];
}

// ── completion steer ────────────────────────────────

describe("handleCompletionSteer", () => {
	it("sets one-shot steer when all completed", () => {
		const s = makeState([{ id: 1, text: "a", status: "completed" }]);
		expect(handleCompletionSteer(s)).toBe(true);
		expect(s.completionSteered).toBe(true);
		expect(s.pendingSteerMessage).toContain("交付质量");
	});

	it("does not steer twice (single-shot lock)", () => {
		const s = makeState([{ id: 1, text: "a", status: "completed" }], { completionSteered: true });
		expect(handleCompletionSteer(s)).toBe(false);
		expect(s.pendingSteerMessage).toBeNull();
	});

	it("does not steer when not all completed", () => {
		const s = makeState([
			{ id: 1, text: "a", status: "completed" },
			{ id: 2, text: "b", status: "pending" },
		]);
		expect(handleCompletionSteer(s)).toBe(false);
		expect(s.completionSteered).toBe(false);
	});

	it("does not steer on empty list", () => {
		expect(handleCompletionSteer(makeState([]))).toBe(false);
	});
});

// ── auto-clear ──────────────────────────────────────

describe("handleAutoClear", () => {
	it("does not handle when not all completed, and resets anchor", () => {
		const s = makeState([{ id: 1, text: "a", status: "pending" }], { allCompletedAtCount: 3 });
		expect(handleAutoClear(s)).toEqual({ handled: false, cleared: false });
		expect(s.allCompletedAtCount).toBeNull();
	});

	it("anchors on first all-completed round without clearing", () => {
		const s = makeState([{ id: 1, text: "a", status: "completed" }], { userMessageCount: 5 });
		expect(handleAutoClear(s)).toEqual({ handled: true, cleared: false });
		expect(s.allCompletedAtCount).toBe(5);
		expect(s.todos).toHaveLength(1);
	});

	it("does not clear before AUTO_CLEAR_DELAY_ROUNDS (2) elapse", () => {
		const s = makeState([{ id: 1, text: "a", status: "completed" }], {
			userMessageCount: 5, allCompletedAtCount: 4,
		});
		expect(handleAutoClear(s)).toEqual({ handled: true, cleared: false });
	});

	it("clears and resets flags after delay elapses", () => {
		const s = makeState([{ id: 1, text: "a", status: "completed" }], {
			userMessageCount: 6, allCompletedAtCount: 4, completionSteered: true,
		});
		expect(handleAutoClear(s)).toEqual({ handled: true, cleared: true });
		expect(s.todos).toEqual([]);
		expect(s.nextId).toBe(1);
		expect(s.allCompletedAtCount).toBeNull();
		expect(s.completionSteered).toBe(false);
	});
});

// ── stall detection ─────────────────────────────────

describe("handleStallDetection", () => {
	it("fires once when idle exceeds STALL_THRESHOLD (5)", () => {
		const s = makeState([{ id: 1, text: "task", status: "pending" }], {
			userMessageCount: 10, lastTodoCallCount: 5,
		});
		expect(handleStallDetection(s)).toBe(true);
		expect(s.stallNotified).toBe(true);
		expect(s.pendingSteerMessage).toContain("#1");
	});

	it("does not fire twice (single-shot lock)", () => {
		const s = makeState([{ id: 1, text: "task", status: "pending" }], {
			userMessageCount: 10, lastTodoCallCount: 5, stallNotified: true,
		});
		expect(handleStallDetection(s)).toBe(false);
		expect(s.pendingSteerMessage).toBeNull();
	});

	it("does not fire below threshold", () => {
		const s = makeState([{ id: 1, text: "task", status: "pending" }], {
			userMessageCount: 8, lastTodoCallCount: 5,
		});
		expect(handleStallDetection(s)).toBe(false);
	});
});

// ── reminder ────────────────────────────────────────

describe("handleReminder", () => {
	it("fires when idle exceeds REMINDER_INTERVAL (2)", () => {
		const s = makeState([{ id: 1, text: "task", status: "pending" }], {
			userMessageCount: 5, lastTodoCallCount: 3,
		});
		expect(handleReminder(s)).toBe(true);
		expect(s.pendingSteerMessage).toContain("#1");
	});

	it("does not fire within interval", () => {
		const s = makeState([{ id: 1, text: "task", status: "pending" }], {
			userMessageCount: 4, lastTodoCallCount: 3,
		});
		expect(handleReminder(s)).toBe(false);
	});
});

// ── reminder / context builders ─────────────────────

describe("buildMinimalReminder", () => {
	it("mentions the next pending task", () => {
		const s = makeState([
			{ id: 1, text: "done", status: "completed" },
			{ id: 2, text: "next", status: "pending" },
		]);
		expect(buildMinimalReminder(s)).toContain("#2 next");
	});

	it("returns empty string when no pending", () => {
		expect(buildMinimalReminder(makeState([{ id: 1, text: "done", status: "completed" }]))).toBe("");
	});
});

describe("buildBeforeAgentStartMessage", () => {
	it("injects hidden context for pending tasks only", () => {
		const s = makeState([
			{ id: 1, text: "a", status: "pending" },
			{ id: 2, text: "b", status: "completed" },
		]);
		const m = buildBeforeAgentStartMessage(s);
		expect(m).toBeDefined();
		expect(m!.message.display).toBe(false);
		expect(m!.message.customType).toBe("todo-context");
		expect(m!.message.content).toContain("#1: a");
		expect(m!.message.content).not.toContain("#2");
	});

	it("returns undefined when list empty", () => {
		expect(buildBeforeAgentStartMessage(makeState([]))).toBeUndefined();
	});

	it("returns undefined when all completed", () => {
		const s = makeState([{ id: 1, text: "a", status: "completed" }]);
		expect(buildBeforeAgentStartMessage(s)).toBeUndefined();
	});
});

// ── reconstructState ────────────────────────────────

describe("reconstructState", () => {
	it("leaves state empty when no todo entry", () => {
		const entries = [{ type: "message", message: { role: "user", content: "hi" } }];
		const s = createTodoSessionState();
		reconstructState(s, makeCtx(entries));
		expect(s.todos).toEqual([]);
		expect(s.nextId).toBe(1);
	});

	it("replays the latest todo entry snapshot", () => {
		const entries = [todoEntry([{ id: 1, text: "a", status: "pending" }], 2)];
		const s = createTodoSessionState();
		reconstructState(s, makeCtx(entries));
		expect(s.todos).toHaveLength(1);
		expect(s.todos[0].text).toBe("a");
		expect(s.nextId).toBe(2);
	});

	it("uses the last todo snapshot on the active branch", () => {
		const entries = [
			todoEntry([{ id: 1, text: "old", status: "pending" }], 2),
			todoEntry([{ id: 5, text: "new", status: "completed" }], 6),
		];
		const s = createTodoSessionState();
		reconstructState(s, makeCtx(entries));
		expect(s.todos[0].id).toBe(5);
		expect(s.nextId).toBe(6);
	});

	it("ignores todo snapshots outside the active branch", () => {
		// buildContextEntries() only returns the active path; rewind leaves the
		// abandoned subtree in getEntries(), which used to replay its snapshot.
		const activeBranch = [todoEntry([{ id: 2, text: "active", status: "pending" }], 3)];
		const s = createTodoSessionState();
		reconstructState(s, makeCtx(activeBranch));
		expect(s.todos.map((t) => t.text)).toEqual(["active"]);
		expect(s.nextId).toBe(3);
	});

	it("lists the snapshots the ctx exposes, not the whole session", () => {
		// 压缩点之前、或 rewind 后撤子树里的 todo toolResult 都不在 buildContextEntries()
		// 里，回放不能把它们捞回来。
		const ctx = makeCtx([todoEntry([{ id: 4, text: "kept", status: "pending" }], 5)]);
		const s = createTodoSessionState();
		reconstructState(s, ctx);
		expect(s.todos.map((t) => t.text)).toEqual(["kept"]);
		expect(s.nextId).toBe(5);
	});

	it("does not replay a snapshot the summary replaced", () => {
		// branch summary 导航过去的路径上没有 todo toolResult → 回放成空列表，
		// 而不是拿 raw branch 里压缩/摘要之前的旧快照充数。
		const s = createTodoSessionState();
		s.todos = [{ id: 9, text: "stale", status: "pending" }];
		reconstructState(s, makeCtx([{ type: "branch_summary", summary: "jumped here" }]));
		expect(s.todos).toEqual([]);
		expect(s.nextId).toBe(1);
	});

	it("skips dirty todo entries without poisoning nextId", () => {
		const dirty = [
			null,
			42,
			{ id: "x", text: "bad id", status: "pending" },
			{ id: 7, status: "pending" },
			{ id: 8, text: "ok", status: "pending" },
		] as unknown as Todo[];
		const entries = [todoEntry(dirty, 99)];
		const s = createTodoSessionState();
		reconstructState(s, makeCtx(entries));
		expect(s.todos).toHaveLength(1);
		expect(s.todos[0].text).toBe("ok");
		expect(s.nextId).toBe(99);
	});

	it("migrates legacy status on replay", () => {
		const legacy = [{ id: 1, text: "a", status: "failed" }] as unknown as Todo[];
		const entries = [todoEntry(legacy, 2)];
		const s = createTodoSessionState();
		reconstructState(s, makeCtx(entries));
		expect(s.todos[0].status).toBe("pending");
	});
});

// ── agent_end integration (短路顺序) ────────────────

describe("agent_end short-circuit order", () => {
	it("completion steer fires before auto-clear (completion does not short-circuit)", () => {
		const s = makeState([{ id: 1, text: "a", status: "completed" }], { userMessageCount: 5 });
		// 模拟 agent_end: handleCompletionSteer(不短路) → handleAutoClear(短路)
		expect(handleCompletionSteer(s)).toBe(true);
		expect(s.pendingSteerMessage).toContain("交付质量");
		expect(handleAutoClear(s)).toEqual({ handled: true, cleared: false });
		expect(s.allCompletedAtCount).toBe(5);
	});

	it("after delay, auto-clear clears but the one-shot steer stays queued", () => {
		// 竞态点：completion steer 早已置位，auto-clear 现在清空 todos
		const s = makeState([{ id: 1, text: "a", status: "completed" }], {
			userMessageCount: 7, allCompletedAtCount: 5,
			completionSteered: true, pendingSteerMessage: "<queued>",
		});
		expect(handleCompletionSteer(s)).toBe(false); // 已 steered，不重复
		expect(handleAutoClear(s).cleared).toBe(true);
		expect(s.todos).toEqual([]);
		// pendingSteerMessage 仍保留，由下一 turn before_agent_start 消费（此时 todos 已空）
		expect(s.pendingSteerMessage).toBe("<queued>");
	});
});
