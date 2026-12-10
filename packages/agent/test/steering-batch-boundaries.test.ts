import { type AssistantMessage, createAssistantMessageEventStream, type Model, type UserMessage } from "@nanopi/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { agentLoop } from "../src/agent-loop.ts";
import type { AgentContext, AgentEvent, AgentLoopConfig, AgentTool, SteeringPollResult } from "../src/types.ts";

/**
 * A sequential batch of three calls polls for steering between calls, so it polls twice. The
 * second poll used to overwrite what the first one drained: that message was already out of the
 * queue, so it reached neither the model's context nor the event stream.
 */
const toolSchema = Type.Object({ value: Type.String() });

function model(): Model<"openai-responses"> {
	return {
		id: "mock",
		name: "mock",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	};
}

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

describe("steering drained between sequential tool calls", () => {
	// #1026: a later interrupt skips the third call, not the first gap's already-drained message.
	it.each([
		{ scenario: "two ordinary polls", interrupt: false },
		{ scenario: "an ordinary poll then an interrupt", interrupt: true },
		{ scenario: "an ordinary poll then a named interrupt", interrupt: true, interruptedToolCallId: "tool-two" },
	])("delivers both messages with $scenario", async ({ interrupt, interruptedToolCallId }) => {
		const executed: string[] = [];
		const echo: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return { content: [{ type: "text", text: `ok:${params.value}` }], details: { value: params.value } };
			},
		};

		const context: AgentContext = { messages: [], tools: [echo] };
		// The gaps drain in this order: the loop's own poll at the top of the turn finds nothing,
		// then each gap takes one message.
		const second = interrupt ? "stop before third call" : "second gap";
		const queued: SteeringPollResult[] = [
			[user("first gap")],
			interrupt ? { messages: [user(second)], interrupt: true, interruptedToolCallId } : [user(second)],
		];
		let polls = 0;
		const steering = [user("start")];
		let seeSteering: string[] = [];
		let callIndex = 0;

		const config: AgentLoopConfig = {
			model: model(),
			convertToLlm: (messages) => messages as never,
			toolExecution: "sequential",
			getSteeringMessages: async () => {
				polls++;
				return polls === 1 ? [] : (queued.shift() ?? []);
			},
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop(steering, context, config, undefined, (_model, ctx) => {
			if (callIndex > 0) {
				seeSteering = ctx.messages
					.filter((message) => message.role === "user" && typeof message.content === "string")
					.map((message) => message.content as string);
			}
			const mockStream = createAssistantMessageEventStream();
			const index = callIndex++;
			queueMicrotask(() => {
				const message =
					index === 0
						? assistant(
								["one", "two", "three"].map((value) => ({
									type: "toolCall" as const,
									id: `tool-${value}`,
									name: "echo",
									arguments: { value },
								})),
								"toolUse",
							)
						: assistant([{ type: "text", text: "done" }], "stop");
				mockStream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
			});
			return mockStream;
		});

		for await (const event of stream) events.push(event);

		expect(queued).toHaveLength(0);
		expect(polls).toBeGreaterThanOrEqual(3);
		expect(executed).toEqual(interrupt ? ["one", "two"] : ["one", "two", "three"]);
		if (interrupt) {
			const skipped = events.find(
				(event) =>
					event.type === "message_end" &&
					event.message.role === "toolResult" &&
					event.message.toolCallId === "tool-three",
			);
			expect(skipped).toMatchObject({
				message: {
					isError: true,
					content: [{ type: "text", text: `Operation interrupted by the user before the tool ran: "${second}"` }],
				},
			});
		}
		const delivered = events.flatMap((event) =>
			event.type === "message_start" && event.message.role === "user" && event.message.content !== "start"
				? [event.message.content as string]
				: [],
		);
		expect(delivered).toEqual(["first gap", second]);
		expect(seeSteering).toEqual(["start", "first gap", second]);
	});
});
