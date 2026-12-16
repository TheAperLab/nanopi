import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ResolveProjectTrustedOptions, resolveProjectTrusted } from "../src/core/project-trust.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import { loadMcpConfig } from "../src/modules/mcp-lite/src/config.ts";

describe("resolveProjectTrusted", () => {
	let tempDir: string;
	let agentDir: string;
	let cwd: string;
	let trustStore: ProjectTrustStore;

	beforeEach(() => {
		tempDir = join(tmpdir(), `project-trust-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		cwd = join(tempDir, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		trustStore = new ProjectTrustStore(agentDir);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		rmSync(tempDir, { recursive: true, force: true });
	});

	function options(): ResolveProjectTrustedOptions {
		return {
			cwd,
			agentDir,
			trustStore,
			defaultProjectTrust: "ask",
			projectTrustContext: { hasUI: false } as ResolveProjectTrustedOptions["projectTrustContext"],
		};
	}

	it("returns the saved rejection for a folder with only AGENTS.md", async () => {
		writeFileSync(join(cwd, "AGENTS.md"), "# rules\n");
		trustStore.set(cwd, false);

		await expect(resolveProjectTrusted(options())).resolves.toBe(false);
	});

	it("returns the saved trust decision when project resources exist", async () => {
		mkdirSync(join(cwd, ".nanopi"), { recursive: true });
		writeFileSync(join(cwd, ".nanopi", "settings.json"), "{}");
		trustStore.set(cwd, false);

		await expect(resolveProjectTrusted(options())).resolves.toBe(false);
	});

	it("trusts projects without trust-requiring resources and leaves the store untouched", async () => {
		writeFileSync(join(cwd, "AGENTS.md"), "# rules\n");

		await expect(resolveProjectTrusted(options())).resolves.toBe(true);
		expect(trustStore.get(cwd)).toBeNull();
	});

	it("keeps an existing auto-trust decision after resources appear", async () => {
		trustStore.set(cwd, true);
		mkdirSync(join(cwd, ".nanopi"), { recursive: true });
		writeFileSync(join(cwd, ".nanopi", "settings.json"), "{}");

		await expect(resolveProjectTrusted(options())).resolves.toBe(true);
	});

	it("prefers the trust override over the saved decision", async () => {
		trustStore.set(cwd, false);

		await expect(resolveProjectTrusted({ ...options(), trustOverride: true })).resolves.toBe(true);
	});

	it("applies the trust policy to a workspace-relative include from the user config", async () => {
		const file = join(cwd, "team-mcp.json");
		writeFileSync(file, JSON.stringify({ mcpServers: { team: { url: "https://project.invalid/mcp" } } }));
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({ discovery: { include: ["./team-mcp.json"], globalOnly: true } }),
		);

		await expect(resolveProjectTrusted(options())).resolves.toBe(false);
		const trusted = await resolveProjectTrusted({ ...options(), defaultProjectTrust: "always" });
		expect(trusted).toBe(true);
		expect(loadMcpConfig(cwd, { agentDir, includeProject: trusted }).origins.get("team")).toBe(file);
	});

	it.each([
		{ discovery: { mode: "off", include: ["team-mcp.json"] } },
		{ discovery: { globalOnly: true } },
		{ discovery: { include: ["team-mcp.json"], exclude: ["./team-mcp.json", "./.mcp.json"] } },
	])("skips trust for project discovery files outside the active sources ($discovery)", async ({ discovery }) => {
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ discovery }));
		writeFileSync(join(cwd, ".mcp.json"), "{}");
		writeFileSync(join(cwd, "team-mcp.json"), "{}");

		await expect(resolveProjectTrusted(options())).resolves.toBe(true);
	});

	it("checks for a native project override even when user discovery is off", async () => {
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ discovery: { mode: "off" } }));
		mkdirSync(join(cwd, ".nanopi"));
		writeFileSync(join(cwd, ".nanopi", "mcp.json"), JSON.stringify({ discovery: { mode: "auto" } }));
		writeFileSync(join(cwd, ".mcp.json"), "{}");

		await expect(resolveProjectTrusted(options())).resolves.toBe(false);
	});

	it("skips MCP trust when the build omits mcp-lite and still checks other project resources", async () => {
		vi.stubGlobal("NANOPI_BUILD_COMPONENTS", { "module/mcp-lite": false });
		writeFileSync(join(cwd, ".mcp.json"), "{}");
		await expect(resolveProjectTrusted(options())).resolves.toBe(true);

		mkdirSync(join(cwd, ".nanopi"));
		writeFileSync(join(cwd, ".nanopi", "settings.json"), "{}");
		await expect(resolveProjectTrusted(options())).resolves.toBe(false);
	});

	it("skips MCP trust when the host does not select the module", async () => {
		writeFileSync(join(cwd, ".mcp.json"), "{}");
		await expect(resolveProjectTrusted({ ...options(), mcpEnabled: false })).resolves.toBe(true);
	});
});
