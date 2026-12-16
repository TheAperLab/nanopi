import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@nanopi/pi-ai";
import { describe, expect, test } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { readSessionMessages } from "../src/modes/webui/webui-server.ts";

// A webui session that delegated work showed no trace of it: the subagent
// report is a `subagent-complete` custom message, which the transcript reader
// dropped. Pin the wire row so a reload can still show who ran and what came back.

async function logged(build: (manager: SessionManager) => void): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "nanopi-webui-subagent-"));
	const manager = SessionManager.create(root, join(root, "sessions"));
	manager.appendMessage({ role: "user", content: [{ type: "text", text: "delegate" }], timestamp: Date.now() });
	build(manager);
	const file = manager.getSessionFile();
	if (!file) throw new Error("the session did not record a file");
	return readFile(file, "utf8");
}

describe("readSessionMessages subagent reports", () => {
	test("maps a delivered subagent report to a subagent row", async () => {
		const content = await logged((manager) => {
			manager.appendMessage({
				role: "assistant",
				provider: "faux",
				model: "alpha",
				content: [{ type: "text", text: "delegated" }],
				stopReason: "stop",
				timestamp: Date.now(),
			} as unknown as Message);
			manager.appendCustomMessageEntry(
				"subagent-complete",
				"Scope: audit commits\nResult: found three issues",
				true,
				{ jobId: "sa-1", status: "completed", scope: "Audit commits" },
			);
		});
		const { messages } = readSessionMessages(content);
		const row = messages.find((message) => message.role === "subagent");
		expect(row?.content).toContain("found three issues");
		expect(row?.subagent).toMatchObject({
			id: "sa-1",
			status: "completed",
			scope: "Audit commits",
		});
	});

	test("ignores other custom messages", async () => {
		const content = await logged((manager) => {
			manager.appendCustomMessageEntry("btw", "a side answer", true, { question: "why" });
		});
		expect(readSessionMessages(content).messages.some((message) => message.role === "subagent")).toBe(false);
	});
});
