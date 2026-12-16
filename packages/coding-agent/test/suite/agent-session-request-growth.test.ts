import type { AgentMessage, PrepareRequest } from "@nanopi/pi-agent-core";
import { fauxAssistantMessage } from "@nanopi/pi-ai";
import * as tokenizer from "@nanopi/pi-ai/module-surface";
import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness } from "./harness.ts";

const historyText = "Completed build output\n".repeat(2_000);

async function checkRequest(prepareRequest?: PrepareRequest): Promise<string[]> {
	const sessionManager = SessionManager.inMemory();
	for (const id of ["old-a", "old-b", "old-c"]) {
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: "bash",
			content: [{ type: "text", text: `${id}\n${historyText}` }],
			isError: false,
			timestamp: 1,
		});
	}
	const harness = await createHarness({ sessionManager, prepareRequest });
	const { agent } = harness.session;
	sessionManager.appendMessage({
		...fauxAssistantMessage("Settled reply."),
		api: "faux",
		provider: harness.getModel().provider,
		model: harness.getModel().id,
		timestamp: 2,
		// Settled usage covers the original tool results; only the projection delta needs counting.
		usage: {
			input: 1_000,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1_010,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	});
	const count = vi.spyOn(tokenizer, "countTokenFragments");
	try {
		await agent.prepareRequest!({
			context: { messages: [], tools: [] },
			model: harness.getModel(),
			thinkingLevel: "off",
		});
		return count.mock.calls.flatMap(([fragments]) => fragments).filter((text) => /^(old-|new-|added-)/.test(text));
	} finally {
		count.mockRestore();
		harness.cleanup();
	}
}

describe("request projection token growth", () => {
	it("does not retokenize the projected history without a replacement", async () => {
		expect(await checkRequest()).toEqual([]);
	});

	it("counts replacements and insertions without retokenizing shared messages", async () => {
		const counted = await checkRequest(({ context }) => {
			const messages: AgentMessage[] = [];
			for (const message of context.messages) {
				if (message.role === "toolResult" && message.toolCallId === "old-a") {
					messages.push({ ...message, content: [{ type: "text", text: "new-a" }] });
				} else {
					messages.push(message);
				}
			}
			messages.push({ role: "user", content: [{ type: "text", text: "added-tail" }], timestamp: 3 });
			return { context: { ...context, messages } };
		});
		expect(counted.map((text) => text.split("\n")[0]).sort()).toEqual(["added-tail", "new-a", "old-a"]);
	});
});
