import { readFile, rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";

const log = `First diagnostic line for the user\n${"  compiled module fixture in 20 ms\n".repeat(500)}Runner finished\n`;

async function run(command: string, exitCode: number, stdout = log) {
	const tool = createBashToolDefinition(process.cwd(), {
		operations: {
			async exec(_command, _cwd, { onData }) {
				onData(Buffer.from(stdout));
				return { exitCode };
			},
		},
	});
	return tool.execute("call", { command }, undefined, undefined, undefined as never);
}

function resultText(result: Awaited<ReturnType<typeof run>>): string {
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

describe("preview for successful build and test commands", () => {
	it.each(["pnpm test --run", "npm run build"])(
		"preserves the full log of %s alongside a short tail",
		async (command) => {
			const result = await run(command, 0);
			const path = result.details?.fullOutputPath;
			try {
				expect(path).toBeDefined();
				const text = resultText(result);
				expect(Buffer.byteLength(text)).toBeLessThan(9 * 1024);
				expect(text).toContain("Runner finished");
				expect(text).not.toContain("First diagnostic line");
				expect(text).toContain(`Full output: ${path}`);
				expect(await readFile(path!, "utf8")).toBe(log);
				expect(result.structuredContent).toMatchObject({ output: log, truncated: false, exit_code: 0 });
			} finally {
				if (path) await rm(path, { force: true });
			}
		},
	);

	it.each([
		["cat source.txt", 0],
		["pnpm test; cat source.txt", 0],
		["pnpm test", 1],
	] as const)("keeps the regular log of %s (exit %i)", async (command, exitCode) => {
		const result = await run(command, exitCode);
		expect(result.details?.fullOutputPath).toBeUndefined();
		expect(resultText(result)).toContain(log);
		expect(Boolean(result.isError)).toBe(exitCode !== 0);
	});

	it("does not truncate a short successful result", async () => {
		const result = await run("pnpm run build", 0, "Up to date\n");
		expect(resultText(result)).toBe("Up to date\n");
		expect(result.details).toBeUndefined();
	});
});
