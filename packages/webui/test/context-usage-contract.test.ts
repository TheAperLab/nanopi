import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Issue #939: the daemon and the browser must agree on the context meter's
// wire shape. The meter is only as correct as the numbers the server sends.
describe("context usage wire contract", () => {
	const server = readFileSync(
		join(import.meta.dirname, "..", "..", "coding-agent", "src", "modes", "webui", "webui-server.ts"),
		"utf8",
	);
	const client = readFileSync(join(import.meta.dirname, "..", "src", "lib", "api.ts"), "utf8");

	it("carries the live context estimate and breakdown", () => {
		for (const source of [server, client]) {
			expect(source).toContain("context_usage");
			expect(source).toContain("context_window");
			expect(source).toContain("breakdown");
		}
	});

	it("publishes the model window in the model list", () => {
		expect(server).toContain("context_window: model.contextWindow > 0");
		expect(client).toContain("context_window?: number");
	});

	it("carries the TUI dialog's extra rows", () => {
		for (const source of [server, client]) {
			expect(source).toContain("message_count");
			expect(source).toContain("compact_threshold");
			expect(source).toContain("provider_input");
		}
		expect(server).toContain('project_context: "记忆"');
	});
});
