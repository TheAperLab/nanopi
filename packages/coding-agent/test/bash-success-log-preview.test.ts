import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { executeBashWithOperations } from "../src/core/bash-executor.ts";
import { createBashToolDefinition, createShellToolDefinition } from "../src/core/tools/bash.ts";
import { truncateTail } from "../src/core/tools/truncate.ts";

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

describe("truncated Bash output", () => {
	// Regression for upstream #10585: an unavailable log file must not replace the command's result.
	it.each([0, 7])("keeps the exit code %i and the log tail when the full log cannot be saved", async (exitCode) => {
		const dir = await mkdtemp(join(tmpdir(), "nanopi-bash-output-"));
		try {
			const tool = createShellToolDefinition(
				process.cwd(),
				{
					name: "bash",
					label: "bash",
					shellName: "bash",
					prompt: "$",
					embeddedCode: true,
					promptSnippet: "",
					tempFilePrefix: join(basename(dir), "missing", "bash"),
				},
				{
					operations: {
						async exec(_command, _cwd, { onData }) {
							onData(Buffer.from(`${"sample output\n".repeat(17000)}last diagnostic\n`));
							return { exitCode };
						},
					},
				},
			);
			const result = await tool.execute("call", { command: "sample" }, undefined, undefined, undefined as never);
			expect(Boolean(result.isError)).toBe(exitCode !== 0);
			expect(resultText(result)).toContain("last diagnostic");
			expect(resultText(result)).toContain("Could not save the full output");
			expect(result.details?.fullOutputError).toContain("ENOENT");
			expect(result.details?.fullOutputPath).toBeUndefined();
			expect(result.structuredContent).toMatchObject({
				output: expect.stringContaining("last diagnostic"),
				truncated: true,
				exit_code: exitCode,
			});
		} finally {
			await rm(dir, { recursive: true });
		}
	});

	// Regression for upstream #10585 on the separate `!` and RPC Bash path.
	it.each([
		{ chunks: [`${"sample output\n".repeat(100)}last diagnostic\n`] },
		{ chunks: ["x".repeat(190), `last diagnostic ${"y".repeat(15)}\n`] },
	])(
		"returns an unsaved log tail and the actual exit code from the Bash executor ($chunks.length chunks)",
		async ({ chunks }) => {
			const dir = await mkdtemp(join(tmpdir(), "nanopi-bash-executor-"));
			try {
				for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, join(dir, "missing"));
				const result = await executeBashWithOperations(
					"sample",
					dir,
					{
						async exec(_command, _cwd, { onData }) {
							for (const chunk of chunks) onData(Buffer.from(chunk));
							return { exitCode: 7 };
						},
					},
					{ limits: { maxBytes: 100 } },
				);
				expect(result).toMatchObject({
					exitCode: 7,
					cancelled: false,
					truncated: true,
					fullOutputError: expect.stringContaining("ENOENT"),
				});
				expect(result.output).toContain("last diagnostic");
				expect(result.fullOutputPath).toBeUndefined();
			} finally {
				vi.unstubAllEnvs();
				await rm(dir, { recursive: true });
			}
		},
	);

	// Regression for upstream #12355.
	it.each(["\n", "\n\n", "\r\n\r\n"])(
		"shows the end of a very long line before trailing blank lines %j",
		async (ending) => {
			const result = await run("sample", 0, `${"x".repeat(240_000)}last diagnostic${ending}`);
			const path = result.details?.fullOutputPath;
			try {
				expect(resultText(result)).toContain("last diagnostic");
				expect(result.details?.truncation).toMatchObject({ lastLinePartial: true, truncatedBy: "bytes" });
				if (ending === "\n") expect(resultText(result)).toContain("(line is 234.4KB)");
			} finally {
				if (path) await rm(path);
			}
		},
	);

	it("attributes a partial tail line to the byte limit even when it fills the line limit", () => {
		expect(truncateTail("123456789\n\n", { maxBytes: 5, maxLines: 2 })).toMatchObject({
			content: "6789\n",
			truncated: true,
			truncatedBy: "bytes",
			lastLinePartial: true,
		});
	});
});
