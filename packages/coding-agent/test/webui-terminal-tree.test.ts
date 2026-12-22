import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { startTerminal } from "../src/modes/webui/webui-server.ts";
import * as shell from "../src/utils/shell.ts";

function startTestTerminal() {
	const path = realpathSync(process.cwd());
	const { dev, ino } = statSync(path, { bigint: true });
	return startTerminal({ path, dev, ino });
}

test("the Windows scratch terminal uses PowerShell when SHELL is unset", async () => {
	const fallback = vi.spyOn(shell, "getPowerShellConfig").mockReturnValue({
		shell: process.execPath,
		args: ["-e", "process.stdout.write(process.argv[1])"],
	});
	vi.stubEnv("SHELL", undefined);
	vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
	try {
		const session = startTestTerminal();
		await expect(session.exec("终端")).resolves.toEqual({
			output: `${shell.POWERSHELL_UTF8_OUTPUT_PREFIX}终端`,
			code: 0,
			truncated: false,
		});
		expect(fallback).toHaveBeenCalledOnce();
	} finally {
		fallback.mockRestore();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	}
});

// PR #84: an attachment needs the final output, even after the retention cap.
test.skipIf(process.platform === "win32")("scratch terminal keeps the real tail of oversized output", async () => {
	vi.stubEnv("SHELL", "/bin/sh");
	try {
		const terminal = startTestTerminal();
		const result = await terminal.exec("printf '%0210000dEND' 0");
		expect(result.code).toBe(0);
		expect(result.truncated).toBe(true);
		expect(result.output).toHaveLength(200_000);
		expect(result.output.endsWith("END")).toBe(true);
	} finally {
		vi.unstubAllEnvs();
	}
});

function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	return new Promise((resolve) => {
		const tick = () => {
			if (predicate()) return resolve(true);
			if (Date.now() > deadline) return resolve(false);
			setTimeout(tick, 25);
		};
		tick();
	});
}

/** True when the pid exists and is still running (a zombie only counts as exited after reaping). */
function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	// A SIGKILLed child reparented to a PID 1 that never reaps stays as a zombie: kill(pid, 0)
	// still succeeds, but the process is gone. Containers whose PID 1 is not an init (for
	// example the NPC runtime) leave these behind, so read the state instead of trusting kill.
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return fields[0] !== "Z";
	} catch {
		return true;
	}
}

// nanopi#376: cancel() only SIGKILLed `sh -c`, so the grandchildren survived.
//
// Scanning `ps` output for a marker in the command line is the obvious check and
// it is what fails on CI: shells differ (`/bin/sh` collapses the whole `-c`
// string into the exec'd process's argv, bash keeps a separate process), and
// `bash -c` may `exec` the last command, dropping the comment. Either way the
// scan can see nothing even though the tree is running. The command writes its
// own pids to a file instead, so the test observes the real process tree.
describe.skipIf(process.platform === "win32")("webui scratch terminal cancel", () => {
	test("cancel reaps the grandchild, not just the sh -c parent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "nanopi-terminal-tree-"));
		const pidFile = join(dir, "pids");
		vi.stubEnv("SHELL", "/bin/sh");
		const session = startTestTerminal();
		vi.unstubAllEnvs();
		const running = session.exec(`sleep 300 & echo "$! $$" > ${pidFile}; wait`);
		try {
			expect(await waitFor(() => readPidFile(pidFile).length === 2, 5000)).toBe(true);
			const [sleepPid, shellPid] = readPidFile(pidFile);
			expect(isAlive(sleepPid)).toBe(true);
			expect(isAlive(shellPid)).toBe(true);

			session.cancel();
			await running;

			expect(await waitFor(() => !isAlive(sleepPid) && !isAlive(shellPid), 5000)).toBe(true);
		} finally {
			session.cancel();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/** Pids written by the command, in file order; empty until the shell gets that far. */
function readPidFile(path: string): number[] {
	try {
		const text = readFileSync(path, "utf8");
		return text
			.split(/\s+/)
			.filter(Boolean)
			.map(Number)
			.filter((pid) => Number.isInteger(pid) && pid > 0);
	} catch {
		return [];
	}
}
