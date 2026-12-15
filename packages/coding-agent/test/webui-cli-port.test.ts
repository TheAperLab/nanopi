import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as outputGuard from "../src/core/output-guard.ts";
import { main } from "../src/main.ts";
import * as modes from "../src/modes/index.ts";
import type { WebuiModeOptions } from "../src/modes/webui/webui-server.ts";

// Issue #1105: the VS Code extension starts `nanopi webui -p 0` and reads the
// port the OS picked from the banner. `-p 0` used to hit the "Invalid webui
// port" exit, which made that launch line impossible.

let root = "";
let agentDir = "";
let cwd = "";
let previousAgentDir: string | undefined;
let previousOffline: string | undefined;

async function writeAgentConfig(): Promise<void> {
	const models = {
		providers: {
			faux: {
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:1/v1",
				apiKey: "test",
				models: [{ id: "alpha", reasoning: false, input: ["text"] }],
			},
		},
	};
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(agentDir, "models.json"), `${JSON.stringify(models, null, "\t")}\n`, "utf8");
	await writeFile(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "test" } }), "utf8");
}

function capturedPort(args: string[]): Promise<number | undefined> {
	const seen = Promise.withResolvers<number | undefined>();
	vi.spyOn(modes, "runWebuiMode").mockImplementationOnce(async (_runtime, options: WebuiModeOptions) => {
		seen.resolve(options.port);
	});
	void main(["webui", "--modules", "test", "--model", "faux/alpha", ...args], { modules: [] }).catch(() => {});
	return seen.promise;
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "nanopi-webui-port-"));
	agentDir = join(root, "agent");
	cwd = join(root, "workspace");
	await mkdir(cwd, { recursive: true });
	previousAgentDir = process.env.NANOPI_CODING_AGENT_DIR;
	previousOffline = process.env.NANOPI_OFFLINE;
	process.env.NANOPI_CODING_AGENT_DIR = agentDir;
	process.env.NANOPI_OFFLINE = "1";
	vi.stubEnv("NANOPI_EXTENSIONS", "");
	vi.stubEnv("NANOPI_SKIP_VERSION_CHECK", "1");
	vi.spyOn(process, "cwd").mockReturnValue(cwd);
	vi.spyOn(outputGuard, "takeOverStdout").mockImplementation(() => {});
	await writeAgentConfig();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	if (previousAgentDir === undefined) delete process.env.NANOPI_CODING_AGENT_DIR;
	else process.env.NANOPI_CODING_AGENT_DIR = previousAgentDir;
	if (previousOffline === undefined) delete process.env.NANOPI_OFFLINE;
	else process.env.NANOPI_OFFLINE = previousOffline;
});

describe("CLI webui port", () => {
	it("passes 0 through so the OS picks the port", async () => {
		expect(await capturedPort(["-p", "0"])).toBe(0);
	});

	it("still defaults to 5335 and honours an explicit port", async () => {
		expect(await capturedPort([])).toBe(5335);
		expect(await capturedPort(["--port=8080"])).toBe(8080);
	});

	it("exits on a port that cannot be bound", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const exit = vi.spyOn(process, "exit").mockImplementation((() => {
			throw new Error("exit 1");
		}) as never);
		await expect(main(["webui", "-p", "70000"])).rejects.toThrow("exit 1");
		expect(exit).toHaveBeenCalledWith(1);
		expect(error).toHaveBeenCalledWith(expect.stringContaining("Invalid webui port: 70000"));
	});
});
