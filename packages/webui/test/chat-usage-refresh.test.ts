import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/api";
import { useChat } from "@/lib/use-chat";

// Exercise the hook with stable state/ref slots. Tests start the watcher explicitly.
const hooks = vi.hoisted(() => ({
	state: [] as unknown[],
	refs: [] as { current: unknown }[],
	effects: [] as Array<() => void | (() => void)>,
	stateIndex: 0,
	refIndex: 0,
}));

vi.mock("react", () => ({
	useState: <T>(initial: T) => {
		const index = hooks.stateIndex++;
		if (!(index in hooks.state)) hooks.state[index] = initial;
		return [hooks.state[index] as T, (next: T | ((previous: T) => T)) => {
			hooks.state[index] = typeof next === "function"
				? (next as (previous: T) => T)(hooks.state[index] as T)
				: next;
		}];
	},
	useRef: <T>(initial: T) => {
		const index = hooks.refIndex++;
		hooks.refs[index] ??= { current: initial };
		return hooks.refs[index];
	},
	useCallback: <T>(callback: T) => callback,
	useEffect: (effect: () => void | (() => void)) => hooks.effects.push(effect),
}));

vi.mock("@/lib/api", { spy: true });

const stats: api.SessionStats = {
	input: 2000,
	output: 100,
	cache_read: 500,
	cache_write: 0,
	cost: 0.01,
	context_usage: { tokens: 2600, context_window: 10000, percent: 26 },
};

const detail: api.SessionDetail = {
	id: "session-a",
	name: "fixture",
	working_dir: "/workspace",
	created_at: 1,
	updated_at: 2,
	message_count: 2,
	messages: [],
	stats,
};

const done: api.SSEEvent = {
	type: "done",
	session_id: detail.id,
	tokens: null,
	tool_calls: null,
	stats: {
		duration_ms: 1200,
		rounds: 1,
		tool_calls: 0,
		prompt_tokens: 2000,
		completion_tokens: 100,
		cached_tokens: 500,
	},
};

function renderChat() {
	hooks.stateIndex = 0;
	hooks.refIndex = 0;
	hooks.effects = [];
	return useChat({
		projectHash: "project",
		workingDir: "/workspace",
		provider: "faux/alpha",
		onSessionsChanged: () => {},
	});
}

beforeEach(() => {
	hooks.state = [];
	hooks.refs = [];
	vi.clearAllMocks();
	vi.stubGlobal("window", {
		location: { href: "http://localhost/" },
		history: { replaceState: vi.fn() },
		setTimeout: vi.fn(),
	});
	vi.mocked(api.createSession).mockResolvedValue({
		id: detail.id,
		name: "",
		working_dir: detail.working_dir,
		project_hash: "project",
		created_at: 1,
	});
	vi.mocked(api.getSession).mockResolvedValue(detail);
	vi.mocked(api.getChatActive).mockResolvedValue([]);
	vi.mocked(api.attachChat).mockResolvedValue(true);
	vi.mocked(api.stopChat).mockResolvedValue(undefined);
	vi.mocked(api.streamChat).mockImplementation(async (_body, onEvent) => {
		onEvent(done);
		onEvent({ type: "session_usage", stats });
	});
});

afterEach(() => vi.unstubAllGlobals());

describe("chat usage refresh", () => {
	it("shows context after the first reply without reloading the page", async () => {
		await renderChat().send("hello");
		const chat = renderChat();
		expect(api.getSession).not.toHaveBeenCalled();
		expect(window.history.replaceState).toHaveBeenLastCalledWith(null, "", `http://localhost/?session=${detail.id}`);
		expect(chat.stats).toEqual(stats);
		expect(chat.lastCost?.usage.context).toBe(2500);
		expect(chat.messages.at(-1)?.usage).toEqual(chat.lastCost?.usage);
	});

	it("refreshes an existing session after another turn", async () => {
		vi.mocked(api.getSession).mockResolvedValueOnce({ ...detail, stats: { ...stats, context_usage: undefined } });
		await renderChat().loadSession(detail.id);
		expect(renderChat().stats?.context_usage).toBeUndefined();
		await renderChat().send("continue");
		expect(renderChat().stats?.context_usage).toEqual(stats.context_usage);
		expect(api.createSession).not.toHaveBeenCalled();
		expect(api.getSession).toHaveBeenCalledExactlyOnceWith("project", detail.id);
	});

	it("uses the settled usage frame rather than the turn's cost", async () => {
		const settled = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		vi.mocked(api.streamChat).mockImplementation(async (_body, onEvent) => {
			onEvent(done);
			settled.resolve();
			await closed.promise;
			onEvent({ type: "session_usage", stats });
		});
		const sent = renderChat().send("hello");
		await settled.promise;
		expect(renderChat().stats).toBeUndefined();
		closed.resolve();
		await sent;
		expect(renderChat().stats).toEqual(stats);
	});

	it("refreshes a stopped turn too", async () => {
		vi.mocked(api.streamChat).mockImplementation(async (_body, onEvent) => {
			onEvent({ type: "stopped" });
			onEvent({ type: "session_usage", stats });
		});
		await renderChat().send("hello");
		expect(renderChat().stats).toEqual(stats);
		expect(renderChat().lastCost).toBeNull();
	});

	it("ignores late usage frames after switching sessions", async () => {
		const settled = Promise.withResolvers<void>();
		const pending = Promise.withResolvers<void>();
		vi.mocked(api.streamChat).mockImplementation(async (_body, onEvent) => {
			onEvent(done);
			settled.resolve();
			await pending.promise;
			onEvent({ type: "session_usage", stats });
		});
		const sent = renderChat().send("hello");
		await settled.promise;
		const otherStats = { ...stats, context_usage: { tokens: 100, context_window: 10000, percent: 1 } };
		vi.mocked(api.getSession).mockResolvedValue({ ...detail, id: "session-b", stats: otherStats });
		await renderChat().loadSession("session-b");
		pending.resolve();
		await sent;
		expect(renderChat().sessionId).toBe("session-b");
		expect(renderChat().stats).toEqual(otherStats);
	});

	it("keeps the last estimate when there is no usage snapshot", async () => {
		await renderChat().loadSession(detail.id);
		vi.mocked(api.streamChat).mockImplementation(async (_body, onEvent) => onEvent(done));
		await renderChat().send("continue");
		expect(renderChat().stats).toEqual(stats);
		expect(renderChat().error).toBeNull();
	});

	it("replaces tool snapshots by call id and keeps streamed replies separate from subagent reports (#978)", async () => {
		vi.mocked(api.streamChat).mockImplementation(async (_body, onEvent) => {
			onEvent({ type: "tool_start", id: "a", name: "bash", arguments: {} });
			onEvent({ type: "tool_start", id: "b", name: "bash", arguments: {} });
			onEvent({ type: "tool_output", id: "a", output: "A" });
			onEvent({ type: "tool_output", id: "a", output: "AB" });
			onEvent({ type: "subagent_report", message: { role: "subagent", content: "report" } });
			onEvent({ type: "text", content: "reply" });
			onEvent(done);
		});
		await renderChat().send("hello");
		const chat = renderChat();
		const [, reply, report] = chat.messages;
		expect(reply?.blocks).toMatchObject([
			{ id: "a", output: "AB" },
			{ id: "b", output: "" },
			{ kind: "text", text: "reply" },
		]);
		expect(reply?.usage).toEqual(chat.lastCost?.usage);
		expect(report).toMatchObject({ role: "subagent", blocks: [{ kind: "subagent", job: { report: "report" } }] });
		expect(report?.usage).toBeUndefined();
	});
});

describe("following a running session", () => {
	it("restores subagent progress without a parent turn and clears it on session switch (#978)", async () => {
		const job = { id: "sa-1", status: "running", elapsed: "2s", scope: "review", detail: "", report: "" };
		vi.mocked(api.getChatActive).mockResolvedValueOnce([{ session_id: detail.id, subagents: [job] }]);
		await renderChat().loadSession(detail.id);
		expect(renderChat().subagents).toEqual([job]);
		expect(renderChat().streaming).toBe(false);
		expect(api.attachChat).not.toHaveBeenCalled();

		const otherId = "session-b";
		vi.mocked(api.getSession).mockResolvedValueOnce({ ...detail, id: otherId });
		await renderChat().loadSession(otherId);
		expect(renderChat().subagents).toEqual([]);
	});

	it("shows history and streamed text before the follow request settles (#938)", async () => {
		const attached = Promise.withResolvers<void>();
		const settled = Promise.withResolvers<void>();
		const refreshed = Promise.withResolvers<api.SessionDetail>();
		const refreshing = Promise.withResolvers<void>();
		vi.mocked(api.getSession)
			.mockResolvedValueOnce({ ...detail, messages: [{ role: "user", content: "hello" }] })
			.mockImplementationOnce(() => {
				refreshing.resolve();
				return refreshed.promise;
			});
		vi.mocked(api.getChatActive).mockResolvedValue([{ session_id: detail.id, turn_id: "turn-a", started_at: 1 }]);
		vi.mocked(api.attachChat).mockImplementation(async (_id, onEvent) => {
			onEvent({ type: "text", content: "live reply" });
			attached.resolve();
			await settled.promise;
			onEvent(done);
			return true;
		});

		const loading = renderChat().loadSession(detail.id);
		expect(renderChat().loading).toBe(true);
		await attached.promise;
		const following = renderChat();
		expect(following.loading).toBe(false);
		expect(following.streaming).toBe(true);
		expect(following.messages.map((message) => message.blocks)).toEqual([
			[{ kind: "text", text: "hello" }],
			[{ kind: "text", text: "live reply" }],
		]);

		settled.resolve();
		await refreshing.promise;
		expect(renderChat().loading).toBe(false);
		refreshed.resolve({ ...detail, messages: [{ role: "assistant", content: "complete reply" }] });
		await loading;
		expect(renderChat().streaming).toBe(false);
		expect(renderChat().messages[0]?.blocks).toEqual([{ kind: "text", text: "complete reply" }]);
	});

	it("leaves loading and ignores stale history when the user starts a new chat", async () => {
		const pending = Promise.withResolvers<api.SessionDetail>();
		vi.mocked(api.getSession).mockReturnValueOnce(pending.promise);
		const loading = renderChat().loadSession(detail.id);
		expect(renderChat().loading).toBe(true);
		renderChat().newSession();
		pending.resolve({ ...detail, messages: [{ role: "user", content: "old chat" }] });
		await loading;
		const fresh = renderChat();
		expect(fresh.loading).toBe(false);
		expect(fresh.sessionId).toBeNull();
		expect(fresh.messages).toEqual([]);
	});
});

describe("watching an idle session", () => {
	const job = { id: "sa-1", status: "running", elapsed: "2s", scope: "review", detail: "", report: "" };
	const running = { session_id: detail.id, subagents: [job] };
	const completed = { session_id: detail.id, subagents: [{ ...job, status: "completed" }] };
	const settlement = { session_id: detail.id, settled_turn_revision: 1 };
	let stopWatching: void | (() => void);

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		Object.assign(window, { setTimeout, clearTimeout });
	});

	afterEach(() => {
		stopWatching?.();
		stopWatching = undefined;
		vi.useRealTimers();
	});

	function watch() {
		renderChat();
		stopWatching = hooks.effects.at(-1)?.();
	}

	it("refreshes history after a turn that starts and settles between subagent polls (#978)", async () => {
		vi.mocked(api.getChatActive).mockResolvedValue([running]);
		await renderChat().loadSession(detail.id);
		watch();
		await vi.advanceTimersByTimeAsync(0);

		const reply = { role: "assistant" as const, content: "short reply" };
		vi.mocked(api.getSession).mockResolvedValue({ ...detail, settled_turn_revision: 1, messages: [reply] });
		vi.mocked(api.getChatActive).mockResolvedValue([running, settlement]);
		await vi.advanceTimersByTimeAsync(1000);
		expect(renderChat().messages.at(-1)?.blocks).toEqual([{ kind: "text", text: reply.content }]);
		expect(api.getChatActive).toHaveBeenLastCalledWith(expect.objectContaining({ waitSeconds: 0 }));
		await vi.advanceTimersByTimeAsync(1000);
		expect(api.getSession).toHaveBeenCalledTimes(2);
	});

	it("keeps a newer subagent snapshot while the settled transcript loads (#978)", async () => {
		await renderChat().loadSession(detail.id);
		vi.mocked(api.getChatActive).mockResolvedValue([running, settlement]);
		const pending = Promise.withResolvers<api.SessionDetail>();
		vi.mocked(api.getSession).mockReturnValueOnce(pending.promise);
		watch();
		await vi.advanceTimersByTimeAsync(0);
		expect(renderChat().subagents).toEqual(running.subagents);

		vi.mocked(api.getChatActive).mockResolvedValue([completed, settlement]);
		await vi.advanceTimersByTimeAsync(1000);
		expect(renderChat().subagents).toEqual(completed.subagents);
		expect(api.getChatActive).toHaveBeenCalledTimes(3);
		expect(api.getSession).toHaveBeenCalledTimes(2);
		pending.resolve({ ...detail, settled_turn_revision: 1 });
		await vi.advanceTimersByTimeAsync(0);
		expect(renderChat().subagents).toEqual(completed.subagents);
		await vi.advanceTimersByTimeAsync(1000);
		expect(api.getChatActive).toHaveBeenLastCalledWith(expect.objectContaining({ waitSeconds: 30 }));
		expect(api.getSession).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ existingError: null },
		{ existingError: { message: "previous turn error", retrying: false } },
	])("retries a failed history refresh and preserves the existing error $existingError (#978)", async ({
		existingError,
	}) => {
		await renderChat().loadSession(detail.id);
		renderChat().setError(existingError);
		vi.mocked(api.getChatActive).mockResolvedValue([running, settlement]);
		const reply = { role: "assistant" as const, content: "background reply" };
		vi.mocked(api.getSession)
			.mockRejectedValueOnce(new Error("history read failed"))
			.mockResolvedValue({ ...detail, settled_turn_revision: 1, messages: [reply] });

		watch();
		await vi.advanceTimersByTimeAsync(0);
		expect(renderChat().error).toEqual(existingError);
		expect(renderChat().messages).toEqual([]);
		expect(api.getSession).toHaveBeenCalledTimes(2);

		await vi.advanceTimersByTimeAsync(1000);
		expect(renderChat().error).toEqual(existingError);
		expect(renderChat().messages.at(-1)?.blocks).toEqual([{ kind: "text", text: reply.content }]);
		await vi.advanceTimersByTimeAsync(1000);
		expect(api.getSession).toHaveBeenCalledTimes(3);
	});

	it.each([
		{ localRevision: 1, transcriptReads: 1 },
		{ localRevision: 2, transcriptReads: 2 },
	])("uses the stream's revision $localRevision only when the previous turn was loaded (#978)", async ({
		localRevision,
		transcriptReads,
	}) => {
		await renderChat().loadSession(detail.id);
		vi.mocked(api.streamChat).mockImplementation(async (_body, onEvent) =>
			onEvent({ ...done, settled_turn_revision: localRevision }),
		);
		await renderChat().send("hello");
		vi.mocked(api.getChatActive).mockResolvedValue([{ ...settlement, settled_turn_revision: localRevision }]);
		vi.mocked(api.getSession).mockResolvedValue({ ...detail, settled_turn_revision: localRevision });
		watch();
		await vi.advanceTimersByTimeAsync(0);
		expect(api.getSession).toHaveBeenCalledTimes(transcriptReads);
	});
});
