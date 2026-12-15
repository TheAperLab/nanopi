import { deepStrictEqual, strictEqual } from "node:assert";
import { describe, it } from "vitest";
import { citedRefIndexes, parseSummaryRefs } from "../src/core/compaction/citations.ts";
import { IN_CONTEXT_COMPACTION_PROMPT, SUMMARIZATION_SYSTEM_PROMPT } from "../src/core/compaction/index.ts";

const SUMMARY = `## Progress
- bash_bg 的交接测试有时序竞争 [r1]
- 修法是在测试里等 run record 落地，而不是 sleep [r2]

<refs>
- [r1] entry-1
- [r2] entry-2 entry-3
</refs>`;

describe("summary references", () => {
	it("reads the refs block into tag to entry-id mapping", () => {
		const refs = parseSummaryRefs(SUMMARY);
		deepStrictEqual([...refs.keys()], [1, 2]);
		deepStrictEqual(refs.get(1), ["entry-1"]);
		deepStrictEqual(refs.get(2), ["entry-2", "entry-3"]);
	});

	it("cites tags in the body only, not the definitions in the refs block", () => {
		deepStrictEqual(citedRefIndexes(SUMMARY), [1, 2]);
	});

	it("returns nothing for a summary without a refs block", () => {
		strictEqual(parseSummaryRefs("## Goal\n- nothing cited here").size, 0);
		deepStrictEqual(citedRefIndexes("no tags at all"), []);
	});

	it("parses refs lines and token cleanup in linear time", () => {
		// CodeQL #47/#48/#49/#50: the refs block, the bullet, and the token cleanup each
		// backtracked over repeated input. Each of these took hundreds of ms to seconds as
		// regexes; all three now finish well under the budget.
		const longBackticks = `a${"`".repeat(32_000)}a`;
		const summary = `<refs>\n- [r1] ${longBackticks} \`\`entry-2\`\`\n</refs>`;
		const started = Date.now();
		const refs = parseSummaryRefs(`${summary}\n${"<refs>".repeat(16_000)}`);
		strictEqual(refs.get(1)?.length, 2);
		// A run in the middle of a token is not punctuation to strip; only its edges are.
		strictEqual(refs.get(1)?.[0], longBackticks);
		strictEqual(refs.get(1)?.[1], "entry-2");
		deepStrictEqual(citedRefIndexes(`- [r1] x ${"<refs>".repeat(16_000)}`), [1]);
		strictEqual(parseSummaryRefs(`<refs>\n- [r1] x${" ".repeat(32_000)}\nx\n</refs>`).get(1)?.[0], "x");
		strictEqual(Date.now() - started < 1000, true);
	});

	it("keeps a refs bullet readable when the line ends in a carriage return", () => {
		// split("\n") keeps the \r, which is what made the old `/^\s*[-*]\s*...$/` backtrack.
		strictEqual(parseSummaryRefs("<refs>\n- [r1] entry-1\r\n- [r2] entry-2\r\n</refs>").get(1)?.[0], "entry-1");
	});

	it("treats a (none) block as citing nothing", () => {
		const summary = "## Goal\n- plain summary\n\n<refs>\n(none)\n</refs>";
		strictEqual(parseSummaryRefs(summary).size, 0);
		deepStrictEqual(citedRefIndexes(summary), []);
	});
});

describe("summarization rules", () => {
	it("requires open objectives and verbatim-or-marked user wording", () => {
		// Both compaction paths share this system prompt, so a rule here is the
		// only place that reaches the default and the Codex summarizer alike.
		strictEqual(SUMMARIZATION_SYSTEM_PROMPT.includes("Every open objective"), true);
		strictEqual(SUMMARIZATION_SYSTEM_PROMPT.includes("unfinished and not superseded"), true);
		strictEqual(SUMMARIZATION_SYSTEM_PROMPT.includes("Reproduce user requests"), true);
		strictEqual(SUMMARIZATION_SYSTEM_PROMPT.includes("mark it as a paraphrase"), true);
	});
});

describe("reference instruction wiring", () => {
	it("carries the reference rules in the prompt that can produce a summary", () => {
		// The rules are what make a [rN] exist at all, so a prompt that can produce a summary
		// without them silently disables recall for that path.
		strictEqual(IN_CONTEXT_COMPACTION_PROMPT.includes("## Recoverable references"), true);
		// The system prompt stays short: the rules ride on the user turn.
		strictEqual(SUMMARIZATION_SYSTEM_PROMPT.includes("Recoverable references"), false);
	});
});
