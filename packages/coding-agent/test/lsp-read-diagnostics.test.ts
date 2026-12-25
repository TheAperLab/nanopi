import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LspManager } from "../src/modules/pi-lsp-mini/src/manager.ts";
import { collectReadDiagnostics } from "../src/modules/pi-lsp-mini/src/read-diagnostics.ts";
import { DEFAULT_READ_DIAGNOSTICS, loadReadDiagnosticsSettings } from "../src/modules/pi-lsp-mini/src/settings.ts";
import { mockRemoteHost } from "./helpers/pi-lsp-tools.ts";

const FAKE_SERVER = join(
	import.meta.dirname,
	"..",
	"src",
	"modules",
	"pi-lsp-mini",
	"src",
	"__tests__",
	"fixtures",
	"fake-lsp-server.mjs",
);

const temps: string[] = [];
const managers: LspManager[] = [];
const savedEnv = { ...process.env };

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "lsp-read-"));
	temps.push(dir);
	return dir;
}

function newManager(): LspManager {
	const manager = new LspManager();
	managers.push(manager);
	return manager;
}

/** A project whose only server is the fake one; `extra` goes into lsp.json next to `servers`. */
function project(
	content: string,
	extra: Record<string, unknown> = {},
): { cwd: string; agentDir: string; file: string } {
	const cwd = tempDir();
	const agentDir = tempDir();
	writeFileSync(join(cwd, ".git"), "");
	const file = join(cwd, "sample.txt");
	writeFileSync(file, content);
	writeFileSync(
		join(agentDir, "lsp.json"),
		JSON.stringify({
			servers: [
				{
					id: "fake",
					command: `${process.execPath} ${FAKE_SERVER}`,
					include: [".txt"],
					rootMarkers: [".git"],
					diagnosticsWaitMs: 100,
				},
			],
			...extra,
		}),
	);
	process.env.NANOPI_CODING_AGENT_DIR = agentDir;
	return { cwd, agentDir, file };
}

afterEach(async () => {
	if (savedEnv.NANOPI_CODING_AGENT_DIR === undefined) delete process.env.NANOPI_CODING_AGENT_DIR;
	else process.env.NANOPI_CODING_AGENT_DIR = savedEnv.NANOPI_CODING_AGENT_DIR;
	for (const manager of managers.splice(0)) await manager.shutdownAll();
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * The fake server reports one error per didChange version <= N for a file whose
 * content says `UP TO N`. "UP TO 1" on a fresh open is one error, which is what
 * a broken file looks like before anything touched it.
 */
describe("diagnostics before read", () => {
	it("reports the errors a file already has", async () => {
		const { cwd, file } = project("UP TO 1\n");
		const report = await collectReadDiagnostics(newManager(), { cwd }, file, DEFAULT_READ_DIAGNOSTICS);
		expect(report.lines.join("\n")).toContain("existing error");
		expect(report.lines.join("\n")).toContain("error from version 1");
	});

	it("reports errors with a fractional deadline loaded from lsp.json", async () => {
		// PR #90
		const { cwd, agentDir, file } = project("UP TO 1\n", { readDiagnostics: { timeoutMs: 4_000.5 } });
		const settings = loadReadDiagnosticsSettings(join(agentDir, "lsp.json"));
		const report = await collectReadDiagnostics(newManager(), { cwd }, file, settings);
		expect(report.lines.join("\n")).toContain("error from version 1");
	});

	it.each([false, true])("handles a fresh publish during the last wait (caller canceled: %s)", async (canceled) => {
		// PR #90
		const { cwd, file } = project("UP TO 1\n");
		const manager = newManager();
		const opened = await manager.openFile({ cwd }, file);
		const deadline = new AbortController();
		const caller = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
		vi.spyOn(manager, "openFile").mockResolvedValueOnce(opened);
		let published = false;
		vi.spyOn(manager, "diagnosticsSince").mockImplementation((_file, mark) => {
			if (published) {
				return [
					{
						serverId: "fake",
						mark: mark + 1,
						diagnostics: [
							{
								range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
								severity: 1,
								message: "late diagnostic",
							},
						],
					},
				];
			}
			queueMicrotask(() => {
				published = true;
				if (canceled) caller.abort();
				else deadline.abort();
			});
			return [];
		});
		try {
			const report = await collectReadDiagnostics(
				manager,
				{ cwd, signal: caller.signal },
				file,
				DEFAULT_READ_DIAGNOSTICS,
			);
			if (canceled) expect(report.lines).toEqual([]);
			else expect(report.lines.join("\n")).toContain("late diagnostic");
		} finally {
			timeout.mockRestore();
		}
	});

	it("stays silent for a clean file", async () => {
		const { cwd, file } = project("nothing wrong here\n");
		const report = await collectReadDiagnostics(newManager(), { cwd }, file, DEFAULT_READ_DIAGNOSTICS);
		expect(report.lines).toEqual([]);
	});

	it("attaches nothing when the hook is disabled", async () => {
		const { cwd, file } = project("UP TO 1\n");
		const report = await collectReadDiagnostics(newManager(), { cwd }, file, {
			...DEFAULT_READ_DIAGNOSTICS,
			enabled: false,
		});
		expect(report.lines).toEqual([]);
	});

	it("skips a file larger than maxFileBytes", async () => {
		const { cwd, file } = project("UP TO 1\n");
		const report = await collectReadDiagnostics(newManager(), { cwd }, file, {
			...DEFAULT_READ_DIAGNOSTICS,
			maxFileBytes: 4,
		});
		expect(report.lines).toEqual([]);
	});

	it.each(["stat", "commands", "root", "download"])(
		"bounds read diagnostics during the SSH %s probe",
		async (stage) => {
			// #89
			const { cwd, file } = project("UP TO 1\n");
			const host = mockRemoteHost(cwd);
			const stall = vi.fn(async (signal?: AbortSignal) => {
				await setTimeout(1_000, undefined, { signal });
				throw new Error("SSH probe stalled");
			});
			const stat = host.stat;
			vi.spyOn(host, "stat").mockImplementation((name, signal) =>
				stage === "stat" || (stage === "root" && name === join(cwd, ".git")) ? stall(signal) : stat(name, signal),
			);
			if (stage === "commands")
				vi.spyOn(host, "run").mockImplementation((_script, options) => stall(options?.signal));
			if (stage === "download") vi.mocked(host.download).mockImplementation((_name, signal) => stall(signal));
			const manager = new LspManager(host);
			managers.push(manager);
			const report = await collectReadDiagnostics(manager, { cwd }, file, {
				...DEFAULT_READ_DIAGNOSTICS,
				timeoutMs: 100,
			});
			expect(report.lines).toEqual([]);
			expect(stall).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
			expect(stall.mock.calls[0][0]?.aborted).toBe(true);
		},
	);
});

describe("read diagnostics settings", () => {
	it("defaults to enabled with an error floor", () => {
		const { agentDir } = project("x\n");
		const settings = loadReadDiagnosticsSettings(join(agentDir, "lsp.json"));
		expect(settings).toEqual(DEFAULT_READ_DIAGNOSTICS);
		expect(settings.enabled).toBe(true);
		expect(settings.maxSeverity).toBe(1);
	});

	it("reads the readDiagnostics key and clamps its numbers", () => {
		const { agentDir } = project("x\n", {
			readDiagnostics: { enabled: false, maxSeverity: 9, timeoutMs: -1, maxDiagnostics: 0, maxFileBytes: 1 },
		});
		const settings = loadReadDiagnosticsSettings(join(agentDir, "lsp.json"));
		expect(settings.enabled).toBe(false);
		expect(settings.maxSeverity).toBe(4);
		expect(settings.timeoutMs).toBe(DEFAULT_READ_DIAGNOSTICS.timeoutMs);
		expect(settings.maxDiagnostics).toBe(DEFAULT_READ_DIAGNOSTICS.maxDiagnostics);
		expect(settings.maxFileBytes).toBe(1);
	});
});
