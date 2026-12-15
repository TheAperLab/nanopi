import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@nanopi/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeBashWithOperations } from "../src/core/bash-executor.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { enabledModules } from "../src/modules/index.ts";

let tempDir: string;
let agentDir: string;

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "nanopi-tool-output-limits-"));
	agentDir = join(tempDir, "agent");
});

afterEach(() => {
	rmSync(tempDir, { recursive: true, force: true });
});

function textOf(result: { content: { type: string; text?: string }[] }): string {
	return result.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
}

describe("tool output limits setting", () => {
	it("defaults to 50KB / 2000 lines and falls back on unusable values", () => {
		expect(SettingsManager.inMemory({}).getToolOutputLimits()).toEqual({ maxBytes: 50 * 1024, maxLines: 2000 });
		expect(
			SettingsManager.inMemory({ toolOutput: { maxBytes: 8 * 1024, maxLines: 200 } }).getToolOutputLimits(),
		).toEqual({ maxBytes: 8 * 1024, maxLines: 200 });
		for (const broken of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "8192", null]) {
			const limits = SettingsManager.inMemory({
				toolOutput: { maxBytes: broken, maxLines: broken } as never,
			}).getToolOutputLimits();
			expect(limits).toEqual({ maxBytes: 50 * 1024, maxLines: 2000 });
		}
	});

	it("cuts read at the configured limits and names them in the notice", async () => {
		const file = join(tempDir, "big.txt");
		writeFileSync(file, Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n"));
		const tool = createReadToolDefinition(tempDir, { limits: { maxLines: 10, maxBytes: 4 * 1024 } });
		const result = await tool.execute("call", { path: file }, undefined, undefined, undefined as never);

		const output = textOf(result as never);
		expect(output).toContain("line 10");
		expect(output).not.toContain("line 11");
		expect(output).toContain("[Showing lines 1-10 of 100. Use offset=11 to continue.]");
		expect(tool.description).toContain("10 lines");
	});

	it("cuts bash at the configured byte limit and keeps the tail", async () => {
		const tool = createBashToolDefinition(tempDir, {
			limits: { maxBytes: 1024, maxLines: 2000 },
			operations: {
				async exec(_command, _cwd, { onData }) {
					onData(Buffer.from(`${"x".repeat(4096)}\ntail marker\n`));
					return { exitCode: 0 };
				},
			},
		});
		const result = await tool.execute("call", { command: "echo" }, undefined, undefined, undefined as never);
		const output = textOf(result as never);
		expect(Buffer.byteLength(output)).toBeLessThan(2 * 1024);
		expect(output).toContain("tail marker");
		expect(output).toContain("1.0KB limit");
	});

	it("cuts recalled bash output in executeBashWithOperations", async () => {
		const result = await executeBashWithOperations(
			"ignored",
			tempDir,
			{
				async exec(_command, _cwd, { onData }) {
					onData(Buffer.from(`${"y".repeat(8192)}\nfinal line\n`));
					return { exitCode: 0 };
				},
			},
			{ limits: { maxBytes: 512, maxLines: 2000 } },
		);
		expect(result.truncated).toBe(true);
		expect(result.output).toContain("final line");
		expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(512);
	});

	it("wires the session's tools to the configured limits", async () => {
		const settingsManager = SettingsManager.inMemory({
			toolOutput: { maxBytes: 8 * 1024, maxLines: 250 },
		});
		const resourceLoader = new DefaultResourceLoader({ cwd: tempDir, agentDir, settingsManager, modules: [] });
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: getModel("anthropic", "claude-sonnet-4-6")!,
			settingsManager,
			sessionManager: SessionManager.inMemory(tempDir),
			resourceLoader,
		});
		try {
			const description = (name: string) => session.getToolDefinition(name)?.description ?? "";
			expect(description("read")).toContain("250 lines or 8KB");
			expect(description("bash")).toContain("last 250 lines or 8KB");
			expect(description("grep")).toContain("8KB");
			expect(description("find")).toContain("8KB");
			expect(description("ls")).toContain("8KB");
		} finally {
			session.dispose();
		}
	});

	// The default build loads pi-ui, which draws the rows of read/bash/ls. A
	// pi-ui that re-registered those tools by name shadowed the definitions
	// built above, so toolOutput did nothing outside the module-free session.
	it("keeps the limits when the default modules are loaded", async () => {
		const settingsManager = SettingsManager.inMemory({
			toolOutput: { maxBytes: 8 * 1024, maxLines: 250 },
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			modules: enabledModules(),
			noSkills: true,
			noPromptTemplates: true,
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: getModel("anthropic", "claude-sonnet-4-6")!,
			settingsManager,
			sessionManager: SessionManager.inMemory(tempDir),
			resourceLoader,
		});
		try {
			const description = (name: string) => session.getToolDefinition(name)?.description ?? "";
			expect(description("read")).toContain("250 lines or 8KB");
			expect(description("bash")).toContain("last 250 lines or 8KB");
			expect(description("ls")).toContain("8KB");

			const file = join(tempDir, "big.txt");
			writeFileSync(file, Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n"));
			const read = session.getToolDefinition("read")!;
			const result = await read.execute("call", { path: file }, undefined, undefined, undefined as never);
			const output = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
			expect(output).toContain("line 250");
			expect(output).not.toContain("line 251");
		} finally {
			session.dispose();
		}
	});
});
