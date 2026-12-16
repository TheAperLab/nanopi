import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@nanopi/pi-ai";
import { describe, expect, test } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { readSessionMessages } from "../src/modes/webui/webui-server.ts";

// Issue #938: opening an existing session did not show the thinking process.
// The live stream emits `reasoning` events, but the transcript reader dropped
// the `thinking` content blocks a model records, so a reload showed only the
// final text. These cases pin the wire field the webui reads back.

async function logged(build: (manager: SessionManager) => void): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "nanopi-webui-reasoning-"));
	const manager = SessionManager.create(root, join(root, "sessions"));
	manager.appendMessage({ role: "user", content: [{ type: "text", text: "start" }], timestamp: Date.now() });
	build(manager);
	const file = manager.getSessionFile();
	if (!file) throw new Error("the session did not record a file");
	return readFile(file, "utf8");
}

function assistantWithThinking(thinking: string, text: string): Message {
	return {
		role: "assistant",
		provider: "faux",
		model: "alpha",
		content: [
			{ type: "thinking", thinking },
			{ type: "text", text },
		],
		api: "openai-completions",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} },
		stopReason: "stop",
		timestamp: Date.now(),
	} as unknown as Message;
}

describe("readSessionMessages reasoning blocks", () => {
	test("keeps thinking blocks in emission order alongside the final text", async () => {
		const content = await logged((manager) => {
			manager.appendMessage({
				role: "assistant",
				provider: "faux",
				model: "alpha",
				content: [
					{ type: "thinking", thinking: "first step" },
					{ type: "thinking", thinking: "second step" },
					{ type: "text", text: "answer" },
				],
				api: "openai-completions",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} },
				stopReason: "stop",
				timestamp: Date.now(),
			} as unknown as Message);
		});
		const { messages } = readSessionMessages(content);
		const reply = messages.find((message) => message.role === "assistant");
		expect(reply?.reasoning).toEqual(["first step", "second step"]);
		expect(reply?.content).toBe("answer");
	});

	test("omits reasoning for a reply with no thinking block", async () => {
		const content = await logged((manager) => {
			manager.appendMessage(assistantWithThinking("", "plain answer"));
		});
		const { messages } = readSessionMessages(content);
		const reply = messages.find((message) => message.role === "assistant");
		expect(reply?.reasoning).toBeUndefined();
	});
});
