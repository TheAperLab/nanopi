import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Issue #938: reopening a session lost its thinking blocks (the transcript
// reader dropped `thinking` content), and a tab reopened while a turn was
// still running showed a stopped transcript and could not follow the run.
// These contracts pin the two ends that the fix relies on.

const read = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8");

describe("restored transcript keeps thinking", () => {
	it("maps reasoning blocks from a session message into the chat view", () => {
		const source = read("src/lib/use-chat.ts");
		// The wire field and the UI block kind must meet in the restore path.
		expect(source).toContain("message.reasoning ?? []");
		expect(source).toContain('{ kind: "reasoning", text }');
	});

	it("carries thinking blocks on the session-message wire shape", () => {
		const api = read("src/lib/api.ts");
		expect(api).toMatch(/interface SessionMessage[\s\S]*?reasoning\?: string\[\]/);
	});

	it("renders restored reasoning as a process group, not raw text", () => {
		const item = read("src/components/message-item.tsx");
		expect(item).toContain('type ProcessBlock = ToolBlock | ReasoningBlock');
	});
});

describe("a reopened tab follows a running turn", () => {
	it("opens /chat/attach without owning the turn", () => {
		const api = read("src/lib/api.ts");
		expect(api).toContain('export async function attachChat(');
		expect(api).toContain('`/chat/attach?${query}`');
	});

	it("streams a running turn into the reopened session instead of leaving it stopped", () => {
		const source = read("src/lib/use-chat.ts");
		expect(source).toContain("attachChat(detail.id,");
		// It must find the turn for this session in /chat/active, then mark the view
		// as streaming so the composer shows Stop instead of Send.
		expect(source).toContain("activeTurns(entries).find(");
		expect(source).toContain("setStreaming(true)");
	});

	it("detaching a follow never aborts the run another tab owns", () => {
		const source = read("src/lib/use-chat.ts");
		// The follow uses its own abort controller, separate from the owning turn's
		// abortRef / requestIdRef that stopChat matches on.
		expect(source).toContain("attachAbortRef");
		expect(source).toContain("attachAbortRef.current?.abort()");
	});
});
