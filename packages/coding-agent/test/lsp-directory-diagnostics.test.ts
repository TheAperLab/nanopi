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

it("reports missing current diagnostics and discloses candidates beyond the scan limit", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "nanopi-lsp-current-"));
	const cachedDir = join(agentDir, "cached");
	const limitedDir = join(agentDir, "limited");
	let shutdown: (() => Promise<void>) | undefined;
	try {
		await Promise.all([mkdir(cachedDir), mkdir(limitedDir)]);
		const cached = join(cachedDir, "cached.txt");
		const silent = join(agentDir, "silent.txt");
		await Promise.all([writeFile(cached, "UP TO 1\n"), writeFile(silent, "NO DIAGNOSTICS\n")]);
		await writeFile(
			join(agentDir, "lsp.json"),
			JSON.stringify({
				servers: [
					...DEFAULT_SERVERS.map(({ id }) => ({ id, enabled: false })),
					{ id: "test-text", command: `${process.execPath} ${FAKE_SERVER}`, include: [".txt"] },
				],
			}),
		);
		vi.stubEnv("NANOPI_CODING_AGENT_DIR", agentDir);
		vi.stubEnv("FAKE_LSP_STALE", "1");
		resetServersCache();

		const host = mockRemoteHost(agentDir);
		host.listDirectory = (dir) => readdir(dir, { withFileTypes: true });
		const tools = lspTools({
			host,
			onShutdown: (handler) => {
				shutdown = handler;
			},
		});
		const report = (path: string, timeoutMs: number) =>
			run(tools, "lsp_diagnostics", agentDir, { path, timeoutMs }, host);
		expect(await report(cached, 500)).toContain("error from version 1");
		expect(await report(cached, 0)).toContain("error from version 1");
		expect(await report(cachedDir, 0)).toContain("1 issue(s) in 1 file(s)");
		expect(await report(silent, 0)).toBe("Could not check silent.txt: no current diagnostics from test-text.");
		await writeFile(cached, "clean\n");
		const staleReport = await report(cachedDir, 0);
		expect(staleReport).toContain("No files could be checked.");
		expect(staleReport).toContain("Could not check 1 file(s):\n  cached/cached.txt");

		await Promise.all(Array.from({ length: 201 }, (_, i) => writeFile(join(limitedDir, `file-${i}.txt`), "clean\n")));
		const limited = await report(limitedDir, 500);
		expect(limited).toContain("no LSP issues (>= warning) in 200 file(s)");
		expect(limited).toContain("Scan limit reached: additional files omitted after 200 matches for test-text.");
		expect(host.download).toHaveBeenCalledTimes(205);
	} finally {
		await shutdown?.();
		resetServersCache();
		vi.unstubAllEnvs();
		await rm(agentDir, { recursive: true, force: true });
	}
});
