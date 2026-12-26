import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { DEFAULT_SERVERS, resetServersCache } from "../src/modules/pi-lsp-mini/src/config.ts";
import { FAKE_SERVER, lspTools, mockRemoteHost, run } from "./helpers/pi-lsp-tools.ts";

it("keeps an SSH directory scan within the session limit and reports files it could not check", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "nanopi-lsp-directory-"));
	const cwd = join(agentDir, "project");
	let shutdown: (() => Promise<void>) | undefined;
	try {
		await mkdir(cwd);
		await mkdir(join(cwd, "unreadable"));
		const files = Array.from({ length: 30 }, (_, i) => `file-${i}.${i % 2 === 0 ? "ts" : "py"}`);
		await Promise.all(
			files.map((name) => writeFile(join(cwd, name), name === "file-28.ts" ? "UP TO 1\n" : "clean\n")),
		);
		await writeFile(
			join(agentDir, "lsp.json"),
			JSON.stringify({
				servers: [
					...DEFAULT_SERVERS.map(({ id }) => ({ id, enabled: false })),
					...["ts", "py"].map((ext) => ({
						id: `test-${ext}`,
						command: `${process.execPath} ${FAKE_SERVER}`,
						include: [`.${ext}`],
					})),
				],
			}),
		);
		vi.stubEnv("NANOPI_CODING_AGENT_DIR", agentDir);
		resetServersCache();

		let active = 0;
		let rejected = 0;
		const channel = async <T>(operation: () => T | Promise<T>): Promise<T> => {
			if (active >= 10) {
				rejected++;
				throw new Error("No more SSH sessions");
			}
			active++;
			try {
				await setTimeout(10);
				return await operation();
			} finally {
				active--;
			}
		};
		const host = mockRemoteHost(cwd, {
			download: (file) =>
				channel(() => {
					if (basename(file) === "file-3.py") throw new Error("Permission denied");
					return readFile(file);
				}),
		});
		host.run = () => channel(() => "0\n1\n");
		host.listDirectory = (dir) =>
			channel(() => {
				if (basename(dir) === "unreadable") throw new Error("Permission denied");
				return readdir(dir, { withFileTypes: true });
			});
		const tools = lspTools({
			host,
			onShutdown: (handler) => {
				shutdown = handler;
			},
		});
		const report = await run(tools, "lsp_diagnostics", cwd, { timeoutMs: 500 }, host);
		expect(rejected).toBe(0);
		expect(host.download).toHaveBeenCalledTimes(30);
		expect(report).toContain("1 issue(s) in 29 file(s)");
		expect(report).toContain("file-28.ts [test-ts]");
		expect(report).toContain("Could not check 1 file(s):\n  file-3.py");
		expect(report).toContain("Could not list 1 directory/directories:\n  unreadable");
	} finally {
		await shutdown?.();
		resetServersCache();
		vi.unstubAllEnvs();
		await rm(agentDir, { recursive: true, force: true });
	}
});
