import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Issue #978: the webui ran subagents but showed neither progress nor reports.
// The daemon forwards the widget snapshots over SSE and writes delivered reports
// as transcript rows; these pins keep both wire contracts aligned.

describe("webui subagent wire contract", () => {
	it("maps subagent snapshots and reports on the daemon", () => {
		const source = readFileSync(
			join(import.meta.dirname, "..", "..", "coding-agent", "src", "modes", "webui", "webui-server.ts"),
			"utf8",
		);
		expect(source).toContain('type: "subagents"');
		expect(source).toContain('type: "subagent_report"');
		expect(source).toContain('role: "subagent"');
		expect(source).toContain('customType !== "subagent-complete"');
	});

	it("renders both the live card and transcript rows", () => {
		const pane = readFileSync(join(import.meta.dirname, "..", "src", "components", "chat-pane.tsx"), "utf8");
		const message = readFileSync(join(import.meta.dirname, "..", "src", "components", "message-item.tsx"), "utf8");
		expect(pane).toContain("SubagentCard");
		expect(message).toContain("SubagentRow");
	});
});
