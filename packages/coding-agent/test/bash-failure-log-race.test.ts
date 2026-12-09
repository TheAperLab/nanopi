import { readFile, rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";

/**
 * The failure path reads the whole log back from the accumulator's temp file, which is written
 * through a stream. A read taken before the stream is flushed returns only what has landed on
 * disk so far, so the digest the model gets was built from a truncated log.
 *
 * The log has to outgrow the snapshot budget: a shorter one stays in memory, and an in-memory
 * snapshot cannot race a write stream at all.
 */
const TAIL = "src/main.ts(7,3): error TS2322: Type 'string' is not assignable to type 'number'.\n";
const FAILING = `${"chatter that fills the log past the snapshot budget\n".repeat(6000)}${TAIL}`;

async function runFailure(stdout: string) {
	const tool = createBashToolDefinition(process.cwd(), {
		operations: {
			async exec(_command, _cwd, { onData }) {
				onData(Buffer.from(stdout));
				return { exitCode: 1 };
			},
		},
	});
	return tool.execute("call", { command: "tsc" }, undefined, undefined, undefined as never);
}

function resultText(result: Awaited<ReturnType<typeof runFailure>>): string {
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

describe("failure summary of a log written to a temp file", () => {
	it("reads the whole log after the write stream is flushed", async () => {
		const result = await runFailure(FAILING);
		const path = result.details?.fullOutputPath;
		try {
			expect(Boolean(result.isError)).toBe(true);
			// The structured output reads the temp file after the flush, so it is whole either way.
			expect(result.structuredContent).toMatchObject({ output: FAILING, exit_code: 1 });
			// The digest is built from the same text and, with it, `formatFailure` leaves the tail
			// out: the digest is the only place the diagnostic can appear. Its line number is the
			// end of the log, so a read that stopped at the stream buffer loses it.
			const lastLine = FAILING.trimEnd().split("\n").length;
			expect(resultText(result)).toContain(`${lastLine} | src/main.ts(7,3): error TS2322`);
			expect(await readFile(path!, "utf8")).toBe(FAILING);
		} finally {
			if (path) await rm(path, { force: true });
		}
	});
});
