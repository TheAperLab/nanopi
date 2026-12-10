/**
 * Todo 事件处理器 — session_start / session_tree / agent_start /
 * before_agent_start / agent_end。
 */

import type { ModuleApi, ModuleContext, ModuleEventsSurface } from "@nanopi/pi-coding-agent";

import {
	migrateTodo,
	type TodoDetails,
} from "./model.ts";
import type { TodoSessionState } from "./state.ts";

// ── 常量 ────────────────────────────────────────────

/** 全部完成后保留的轮数，之后再自动 clear */
const AUTO_CLEAR_DELAY_ROUNDS = 2;
/** Stall 检测阈值（无 todo 活动轮数 → stall 提醒） */
const STALL_THRESHOLD = 5;
/** 提醒间隔（上次 todo 调用后轮数 → 提醒） */
const REMINDER_INTERVAL = 2;

// ── 辅助函数 ────────────────────────────────────────

export type RefreshDisplayFn = (ctx: ModuleContext) => void;

/** 构建极简提醒：只含下一个推荐任务 */
export function buildMinimalReminder(state: TodoSessionState): string {
	const pendingTodos = state.todos.filter((t) => t.status !== "completed");
	if (pendingTodos.length === 0) return "";

	const next = pendingTodos[0];
	return `<todo_context>\n[TODO] 你有 ${pendingTodos.length} 个未完成任务。下一个应处理：#${next.id} ${next.text}\n</todo_context>`;
}

export function buildBeforeAgentStartMessage(state: TodoSessionState): { message: { customType: string; content: string; display: boolean } } | undefined {
	if (state.todos.length === 0) return undefined;

	const pendingTodos = state.todos.filter((t) => t.status !== "completed");
	if (pendingTodos.length === 0) return undefined;

	const lines = pendingTodos.map((t) => `#${t.id}: ${t.text}`);
	const contextStr =
		`<todo_context>\n[TODO] ${pendingTodos.length} tasks pending\n${lines.join("\n")}\n</todo_context>`;

	return {
		message: {
			customType: "todo-context",
			content: contextStr,
			display: false,
		},
	};
}

// ── 状态重建 ────────────────────────────────────────

export function reconstructState(state: TodoSessionState, ctx: ModuleContext): void {
	state.todos = [];
	state.nextId = 1;
	state.userMessageCount = 0;
	state.lastTodoCallCount = 0;
	state.stallNotified = false;
	state.allCompletedAtCount = null;
	state.completionSteered = false;
	state.pendingSteerMessage = null;

	// 回放当前上下文里能看见的最后一条 todo 快照。
	//
	// 不用 getEntries()：它是整棵 session 的 filter-copy，splice 改不到真实数据，
	// 且 rewind 后非活跃分支里的 todo 快照仍会被回放（状态比实际更新）。
	// 不用裸 getBranch()：压缩后压缩点之前的分支还在路径上，但那些 toolResult 已被
	// 摘要替换、不进模型上下文，拿它们回放会得到「比模型记得的更旧」的列表；而
	// branchWithSummary 导航过去的路径上没有 todo toolResult，扫 raw path 会回放成空。
	// buildContextEntries() 是这两件事的交集：活跃分支 + 压缩视图。
	const entries = ctx.sessionManager.buildContextEntries();
	let snapshot: TodoDetails | undefined;

	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role !== "toolResult" || msg.toolName !== "todo") continue;

		const details = msg.details as TodoDetails | undefined;
		if (details?.todos && Array.isArray(details.todos)) snapshot = details;
	}

	if (snapshot) {
		state.todos = snapshot.todos
			.map((t) => migrateTodo(t))
			.filter((t): t is NonNullable<typeof t> => t !== undefined);
		const maxId = state.todos.reduce((max, t) => Math.max(max, t.id), 0);
		const rawNextId = snapshot.nextId;
		state.nextId =
			typeof rawNextId === "number" && Number.isFinite(rawNextId) && rawNextId > maxId
				? rawNextId
				: maxId + 1;
	}
}

// ── agent_end 子函数 ────────────────────────────────

export function handleAutoClear(state: TodoSessionState): { handled: boolean; cleared: boolean } {
	const allCompleted = state.todos.every((t) => t.status === "completed");
	if (!allCompleted) {
		state.allCompletedAtCount = null;
		return { handled: false, cleared: false };
	}
	if (state.allCompletedAtCount === null) {
		state.allCompletedAtCount = state.userMessageCount;
	}
	if (state.userMessageCount - state.allCompletedAtCount >= AUTO_CLEAR_DELAY_ROUNDS) {
		state.todos = [];
		state.nextId = 1;
		state.allCompletedAtCount = null;
		state.completionSteered = false;
		return { handled: true, cleared: true };
	}
	return { handled: true, cleared: false };
}

export function handleCompletionSteer(state: TodoSessionState): boolean {
	if (state.completionSteered) return false;
	const allCompleted = state.todos.length > 0 && state.todos.every((t) => t.status === "completed");
	if (!allCompleted) return false;

	state.completionSteered = true;
	state.pendingSteerMessage = `<todo_context>\n[TODO] 所有任务已完成。请快速检查每项任务的交付质量。\n</todo_context>`;
	return true;
}

export function handleStallDetection(state: TodoSessionState): boolean {
	if (
		!state.stallNotified &&
		state.userMessageCount - state.lastTodoCallCount >= STALL_THRESHOLD
	) {
		state.stallNotified = true;
		const reminder = buildMinimalReminder(state);
		if (reminder) {
			state.pendingSteerMessage = reminder;
		}
		return true;
	}
	return false;
}

export function handleReminder(state: TodoSessionState): boolean {
	if (state.userMessageCount - state.lastTodoCallCount >= REMINDER_INTERVAL) {
		const reminder = buildMinimalReminder(state);
		if (reminder) {
			state.pendingSteerMessage = reminder;
		}
		return true;
	}
	return false;
}

// ── Event handler 注册入口 ──────────────────────────

export function registerTodoEventHandlers(
	pi: ModuleEventsSurface,
	state: TodoSessionState,
	refreshDisplay: RefreshDisplayFn,
): void {
	pi.on("session_start", async (_event: unknown, ctx: ModuleContext) => {
		reconstructState(state, ctx);
		refreshDisplay(ctx);
	});
	pi.on("session_tree", async (_event: unknown, ctx: ModuleContext) => {
		reconstructState(state, ctx);
		refreshDisplay(ctx);
	});

	pi.on("agent_start", async (_event: unknown, _ctx: ModuleContext) => {
		state.userMessageCount++;
	});

	pi.on("before_agent_start", async (_event: unknown, ctx: ModuleContext) => {
		try {
			// 清 status 槽而非写计数：`📋 N pending` 与 `☑` 曾交替占用输入框
			// 右下角，正是 issue 要求去掉的角标。
			ctx.ui.setStatus("todo", undefined);
			// 优先级 1: agent_end 设置的延迟 steer
			if (state.pendingSteerMessage) {
				const msg = state.pendingSteerMessage;
				state.pendingSteerMessage = null;
				return { message: { customType: "todo-context", content: msg, display: false } };
			}

			return buildBeforeAgentStartMessage(state);
		} catch (e) {
			console.debug("[todo] before_agent_start error:", e);
			return undefined;
		}
	});

	pi.on("agent_end", async (_event: unknown, ctx: ModuleContext) => {
		try {
			if (state.todos.length === 0) return;

			// 全部 completed → 总检查 steer（仅一次）
			handleCompletionSteer(state);

			// auto-clear
			const ac = handleAutoClear(state);
			if (ac.handled) { if (ac.cleared) refreshDisplay(ctx); return; }

			if (handleStallDetection(state)) return;
			handleReminder(state);
		} catch (e) {
			console.debug("[todo] agent_end error:", e);
		}
	});
}
