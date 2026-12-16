import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { enabledModules } from "../src/modules/index.ts";

describe("built-in module startup (issue #832)", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("loads the full built-in module set without extension errors", async () => {
		const loader = new DefaultResourceLoader({
			cwd: process.cwd(),
			agentDir: process.cwd(),
			settingsManager: SettingsManager.inMemory(),
			modules: enabledModules(),
		});
		await loader.reload();
		expect(loader.getModules().errors).toEqual([]);
	});

	// issue #952: settings.json controls which components run, not just tools.
	it("skips disabled modules even when --modules names them", async () => {
		const root = mkdtempSync(join(tmpdir(), "nanopi-disabled-modules-"));
		tempDirs.push(root);
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ modules: { disabled: ["todo"] } }));
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir),
			modules: [
				{
					name: "todo",
					factory: () => {
						throw new Error("disabled module must not load");
					},
				},
				{ name: "mcp", factory: () => {} },
			],
			disabledModules: ["todo"],
		});
		await loader.reload();
		expect(loader.getModules().modules.map((module) => module.name)).toEqual(["mcp"]);
		expect(loader.getModules().errors).toEqual([]);
	});

	// issue #966: the pre-trust module load runs before reload() picks up project settings.
	it("skips project-disabled modules when trust is resolved during reload", async () => {
		const root = mkdtempSync(join(tmpdir(), "nanopi-disabled-pretrust-"));
		tempDirs.push(root);
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(join(cwd, ".nanopi"), { recursive: true });
		writeFileSync(join(cwd, ".nanopi", "settings.json"), JSON.stringify({ modules: { disabled: ["todo"] } }));
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			modules: [
				{
					name: "todo",
					factory: () => {
						throw new Error("disabled module must not load");
					},
				},
				{ name: "mcp", factory: () => {} },
			],
		});
		await loader.reload({
			resolveProjectTrust: async () => true,
		});
		expect(loader.getModules().modules.map((module) => module.name)).toEqual(["mcp"]);
		expect(loader.getModules().errors).toEqual([]);
	});

	// issue #966: the switch works for SDK callers that do not pass disabledModules.
	it("skips modules disabled in the loader's settings manager", async () => {
		const loader = new DefaultResourceLoader({
			cwd: process.cwd(),
			agentDir: process.cwd(),
			settingsManager: SettingsManager.inMemory({ modules: { disabled: ["todo"] } }),
			modules: [
				{
					name: "todo",
					factory: () => {
						throw new Error("disabled module must not load");
					},
				},
				{ name: "mcp", factory: () => {} },
			],
		});
		await loader.reload();
		expect(loader.getModules().modules.map((module) => module.name)).toEqual(["mcp"]);
		expect(loader.getModules().errors).toEqual([]);
	});

	it("keeps disk modules disabled by settings.json", async () => {
		const root = mkdtempSync(join(tmpdir(), "nanopi-disabled-disk-module-"));
		tempDirs.push(root);
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ modules: { disabled: ["disk-tool"] } }));
		writeFileSync(
			join(agentDir, "extensions", "disk-tool.ts"),
			`export default { name: "disk-tool", factory: (nanopi) => { nanopi.registerCommand("disk-tool", { description: "x", handler: async () => {} }); } };\n`,
		);
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: true }),
			modules: [],
			disabledModules: ["disk-tool"],
		});
		await loader.reload();
		expect(loader.getModules().modules).toEqual([]);
		expect(loader.getModules().errors).toEqual([]);
	});
});
