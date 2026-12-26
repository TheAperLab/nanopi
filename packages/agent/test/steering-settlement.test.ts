import { type AssistantMessage, contentText, createAssistantMessageEventStream, type UserMessage } from "@nanopi/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { Agent } from "../src/agent.ts";

function userMessage(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

it.each([
	{ interrupt: false, clear: false },
	{ interrupt: true, clear: false },
	{ interrupt: false, clear: true },
])(
	"settles steering when finishTurn ends a sequential batch (interrupt: $interrupt, clear: $clear)",
	async ({ interrupt, clear }) => {
		const steering = userMessage("already drained");
		const newer = userMessage("still queued");
		const requests: string[][] = [];
		const started: string[] = [];
		const executed: string[] = [];
		const agent = new Agent({
			toolExecution: "sequential",
			initialState: {
				tools: [
					{
						name: "echo",
						label: "Echo",
						description: "Test tool",
						parameters: Type.Object({}),
						async execute(id) {
							executed.push(id);
							if (id === "first") agent.steer(steering, { interrupt });
							return { content: [{ type: "text", text: "ok" }], details: {} };
						},
					},
				],
			},
			finishTurn: ({ toolResults }) => {
				if (toolResults.length > 0) {
					if (clear) agent.clearSteeringQueue();
					agent.steer(newer);
				}
				return { action: "end" };
			},
			streamFn(model, context) {
				requests.push(
					context.messages
						.filter((message) => message.role === "user")
						.map((message) => contentText(message.content)),
				);
				const first = requests.length === 1;
				const reason = first ? "toolUse" : "stop";
				const message: AssistantMessage = {
					role: "assistant",
					content: first
						? ["first", "second"].map((id) => ({ type: "toolCall", id, name: "echo", arguments: {} }))
						: [{ type: "text", text: "done" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					stopReason: reason,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: Date.now(),
				};
				const stream = createAssistantMessageEventStream();
				stream.push({ type: "done", reason, message });
				return stream;
			},
		});
		agent.subscribe((event) => {
			if (event.type === "tool_execution_start") started.push(event.toolCallId);
		});

		await agent.prompt("start");
		expect(requests).toEqual([["start"]]);
		expect(started).toEqual(["first", "second"]);
		expect(executed).toEqual(interrupt ? ["first"] : ["first", "second"]);
		agent.steeringMode = "all";
		expect(agent.peekQueuedMessages()).toEqual(clear ? [newer] : [steering, newer]);
		await agent.continue();
		expect(requests).toEqual([
			["start"],
			clear ? ["start", "still queued"] : ["start", "already drained", "still queued"],
		]);
		expect(agent.hasQueuedMessages()).toBe(false);
	},
);
