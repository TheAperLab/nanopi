import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxToolCall,
	type UserMessage,
} from "@nanopi/pi-ai/compat";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { Agent } from "../src/agent.ts";
import { runToolCall } from "../src/agent-loop.ts";
import type { AgentTool } from "../src/types.ts";

function streamFn() {
	const stream = createAssistantMessageEventStream();
	stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("ok") });
	return stream;
}

it.each(["steer", "followUp"] as const)("restores %s in order when next turn preparation fails", async (queue) => {
	const first: UserMessage = { role: "user", content: "first", timestamp: 1 };
	const second: UserMessage = { ...first, content: "second" };
	const agent = new Agent({
		streamFn,
		steeringMode: "all",
		followUpMode: "all",
		prepareNextTurn() {
			agent[queue](second);
			throw new Error("preparation failed");
		},
	});
	const unsubscribe = agent.subscribe((event) => {
		if (event.type === "turn_end" && event.message.role === "assistant" && event.message.stopReason === "stop") {
			unsubscribe();
			agent[queue](first);
		}
	});
	await agent.prompt("go");
	expect(agent.peekQueuedMessages()).toEqual([first, second]);
	agent.prepareNextTurn = undefined;
	await agent.continue();
	expect(agent.state.messages.filter((m) => m === first || m === second)).toEqual([first, second]);
});

it("honors an explicit queue clear during failed preparation", async () => {
	const agent = new Agent({
		streamFn,
		prepareNextTurn() {
			agent.clearAllQueues();
			throw new Error("cleared");
		},
	});
	agent.followUp({ role: "user", content: "clear me", timestamp: 1 });
	await agent.prompt("go");
	expect(agent.hasQueuedMessages()).toBe(false);
});

it("finishes terminal listeners once without adding a second assistant reply", async () => {
	const agent = new Agent({ streamFn });
	const events: string[] = [];
	agent.subscribe((e) => {
		events.push(e.type);
		if (e.type === "agent_end") throw new Error("listener failed");
	});
	const last = vi.fn();
	agent.subscribe((e) => {
		if (e.type === "agent_end") last();
	});
	await expect(agent.prompt("go")).rejects.toThrow("listener failed");
	expect(last).toHaveBeenCalledOnce();
	expect(events.filter((e) => e === "agent_end")).toHaveLength(1);
	expect(agent.state.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
	expect(agent.state.isStreaming).toBe(false);
});

it("does not retain consumed interruptions in a strong collection", async () => {
	const agent = new Agent({ streamFn });
	agent.steer({ role: "user", content: "interrupt", timestamp: 1 }, { interrupt: true });
	await agent.prompt("start");
	expect(agent.hasQueuedMessages()).toBe(false);
	expect(agent).toHaveProperty("steeringQueue.interrupting", expect.any(WeakSet));
});

const call = fauxToolCall("test", {});
function options(execute: AgentTool["execute"]) {
	const tool: AgentTool = { name: "test", label: "test", description: "test", parameters: Type.Object({}), execute };
	return { assistantMessage: fauxAssistantMessage(call), context: { messages: [] }, tools: [tool] };
}

it("skips execution and the after hook when aborted during preparation", async () => {
	const controller = new AbortController();
	const execute = vi.fn(async () => ({ content: [], details: {} }));
	const afterToolCall = vi.fn(async () => undefined);
	const task = runToolCall(call, { ...options(execute), signal: controller.signal, afterToolCall });
	controller.abort("stop");
	const outcome = await task;
	expect(outcome.isError).toBe(true);
	expect(execute).not.toHaveBeenCalled();
	expect(afterToolCall).not.toHaveBeenCalled();
	expect(outcome.durationMs).toBeUndefined();
});

it("observes rejected progress immediately and waits for other updates", async () => {
	let drained = false;
	const outcome = await runToolCall(call, {
		...options(async (_id, _args, _signal, update) => {
			update?.({ content: [], details: 1 });
			update?.({ content: [], details: 2 });
			await new Promise((resolve) => setImmediate(resolve));
			return { content: [], details: {} };
		}),
		onUpdate: async (partial) => {
			if (partial.details === 1) throw new Error("update failed");
			await new Promise((resolve) => setTimeout(resolve, 10));
			drained = true;
		},
	});
	expect(drained).toBe(true);
	expect(outcome.isError).toBe(true);
	expect(outcome.result.content[0]).toMatchObject({ text: expect.stringContaining("update failed") });
});
