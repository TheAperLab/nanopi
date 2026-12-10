import * as fs from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof fs>();
	return { ...actual, createReadStream: vi.fn(actual.createReadStream), readFileSync: vi.fn(actual.readFileSync) };
});

const DIAGNOSTIC = "src/main.ts(7,3): error TS2322: Type 'string' is not assignable to type 'number'.";
// Each side exceeds half the structured output cap (and the rolling/display buffers).
const PADDING_LINES = 12_000;
const PADDING = "chatter that fills the log past the snapshot budget\n".repeat(PADDING_LINES);
const LOG = `${PADDING}${DIAGNOSTIC}\r\n${PADDING}`;

async function runLog(exitCode: number) {
	const tool = createBashToolDefinition(process.cwd(), {
		operations: {
			async exec(_command, _cwd, { onData }) {
				onData(Buffer.from(LOG));
				return { exitCode };
			},
		},
	});
	return tool.execute("call", { command: "tsc" }, undefined, undefined, undefined as never);
}

describe("failure summary of a log written to a temp file", () => {
	it("streams the flushed log and finds a diagnostic missing from the previews", async () => {
		const result = await runLog(1);
		const path = result.details?.fullOutputPath;
		try {
			expect(path).toBeDefined();
			expect(result.isError).toBe(true);
			expect(result.structuredContent).toMatchObject({
				truncated: true,
				output: expect.not.stringContaining("TS2322"),
				full_output_path: path,
				exit_code: 1,
				failures: [{ line: PADDING_LINES + 1, text: DIAGNOSTIC, source: "tsc" }],
			});
			expect(result.content[0]).toMatchObject({
				type: "text",
				text: expect.stringContaining(`${PADDING_LINES + 1} | ${DIAGNOSTIC}`),
			});
			expect(await readFile(path!, "utf8")).toBe(LOG);
			expect(vi.mocked(fs.readFileSync).mock.calls.map(([file]) => file)).not.toContain(path);
			expect(vi.mocked(fs.createReadStream).mock.calls.map(([file]) => file)).toContain(path);
		} finally {
			if (path) await rm(path, { force: true });
		}
	});

	it("does not scan the log of a successful command", async () => {
		const result = await runLog(0);
		const path = result.details?.fullOutputPath;
		try {
			expect(path).toBeDefined();
			expect(result.structuredContent).not.toHaveProperty("failures");
			expect(vi.mocked(fs.createReadStream).mock.calls.map(([file]) => file)).not.toContain(path);
		} finally {
			if (path) await rm(path, { force: true });
		}
	});
});
