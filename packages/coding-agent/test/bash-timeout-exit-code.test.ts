import type * as ChildProcess from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, realSpawn } = vi.hoisted(() => ({
	spawnMock: vi.fn(),
	realSpawn: { fn: undefined as unknown as typeof ChildProcess.spawn },
}));

vi.mock("child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof ChildProcess>();
	realSpawn.fn = actual.spawn;
	return { ...actual, spawn: spawnMock };
});

import { type BashOperations, createLocalBashOperations, ShellTimeoutError } from "../src/core/tools/bash.ts";
import { executeFailureText } from "./helpers/timeout-text.ts";

const TIMEOUT_SECONDS = 0.2;
/** Chunks land well inside the 100 ms grace, so the deadline releases the wait, not idle. */
const CHUNK_INTERVAL_MS = 50;

/**
 * A fake shell whose `exit` arrives at once and whose `close` never does, because a disowned
 * background loop keeps the stdout pipe it inherited open. `waitForChildProcess` then releases
 * only on its idle grace, so the deadline fires with the exit code already in hand: the path a
 * plain `sleep 30` cannot reach, because there the deadline kills a live shell.
 *
 * The pipe is driven by virtual time, as in the #5303 regression test. A real subprocess raced
 * on a loaded CI runner: a write gap past the grace resolved the wait with code 3 before the
 * deadline fired, the command read as a plain failure, and the test failed with
 * "expected the command to fail".
 */
function createFakeShell(): {
	child: ChildProcessByStdio<null, PassThrough, PassThrough>;
	exit(code: number | null): void;
} {
	const child = Object.assign(new EventEmitter(), {
		pid: 4242,
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		signalCode: null,
	}) as unknown as ChildProcessByStdio<null, PassThrough, PassThrough>;
	return { child, exit: (code) => child.emit("exit", code, null) };
}

/** Yield to the real event loop so real `fs` promises inside the backend can settle. */
const realTick = () => new Promise<void>((resolve) => setImmediate(resolve));

async function advance(ms: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
	await realTick();
}

/** Run `task` against a fake shell, keeping the pipe active until past the deadline. */
async function runExitedShell<T>(task: () => Promise<T>): Promise<T> {
	const shell = createFakeShell();
	const spawned = Promise.withResolvers<void>();
	spawnMock.mockImplementation((() => {
		spawned.resolve();
		return shell.child;
	}) as unknown as typeof ChildProcess.spawn);
	// The fake shell has no process group, so the backend's tree kill must not reach the OS: the
	// stub answers "killed" instead of letting a hardcoded pid reach the host.
	const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
	try {
		const outcome = task();
		// `exec` awaits a real `fs.access` before it spawns. Counting event-loop ticks for that
		// ran out on a loaded CI runner — the backend spawned after the budget was spent, so the
		// test failed with "never spawned a shell" and left that exec running. Wait for the
		// spawn itself; a hang fails the test on vitest's timeout instead.
		await spawned.promise;
		shell.exit(3);
		// The grace timer is re-armed on every chunk, so it never elapses before the deadline.
		for (let elapsed = 0; elapsed <= TIMEOUT_SECONDS * 1000 + CHUNK_INTERVAL_MS; elapsed += CHUNK_INTERVAL_MS) {
			await advance(CHUNK_INTERVAL_MS);
			shell.child.stdout.write("x");
		}
		// Past the deadline, so the grace is free to release the wait.
		await advance(CHUNK_INTERVAL_MS * 2);
		return await outcome;
	} finally {
		killSpy.mockRestore();
	}
}

const failureOf = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(error: unknown) => error,
	);

beforeEach(() => {
	spawnMock.mockReset();
	// The killed-shell case runs a real subprocess; only the fake-shell cases swap the child.
	spawnMock.mockImplementation(((...args: Parameters<typeof ChildProcess.spawn>) =>
		realSpawn.fn(...args)) as typeof ChildProcess.spawn);
});

describe("bash timeout reporting", () => {
	// Upstream #6820: a command that failed and then outlived the deadline was reported only as
	// slow, so the model retried with a larger timeout instead of looking at the failure.
	it("reports the exit code of a shell that exited before the deadline fired", async () => {
		const operations: BashOperations = {
			exec: async () => {
				throw new ShellTimeoutError(1, 3);
			},
		};
		expect(await executeFailureText("anything", 1, operations)).toContain(
			"Command timed out after 1 seconds and exited with code 3",
		);
	});

	it("keeps the plain wording for a backend that reports no exit code", async () => {
		const operations: BashOperations = {
			exec: async () => {
				throw new ShellTimeoutError(2, null);
			},
		};
		const text = await executeFailureText("anything", 2, operations);
		expect(text).toContain("Command timed out after 2 seconds");
		expect(text).not.toContain("exited with code");
	});

	it("reports the shell's run time when it exited before the deadline", async () => {
		const operations: BashOperations = {
			exec: async () => {
				throw new ShellTimeoutError(1, 3, 0.2);
			},
		};
		expect(await executeFailureText("anything", 1, operations)).toContain(
			"Command timed out after 1 seconds and exited with code 3 after 0.2 seconds, but background processes it started kept writing output until the timeout",
		);
	});

	it("still accepts a backend that throws the bare timeout message", async () => {
		// Extensions implement `exec` themselves; `timeout:N` is the contract they already meet.
		const operations: BashOperations = {
			exec: async () => {
				throw new Error("timeout:5");
			},
		};
		const text = await executeFailureText("anything", 5, operations);
		expect(text).toContain("Command timed out after 5 seconds");
		expect(text).not.toContain("exited with code");
	});
});

describe.skipIf(process.platform === "win32")("bash timeout reporting for a shell that already exited", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("reports the exit code of the shell", async () => {
		const captured = await runExitedShell(() =>
			failureOf(
				createLocalBashOperations().exec("anything", process.cwd(), {
					onData: () => {},
					timeout: TIMEOUT_SECONDS,
				}),
			),
		);
		expect(captured).toBeInstanceOf(ShellTimeoutError);
		expect((captured as ShellTimeoutError).exitCode).toBe(3);
		expect((captured as ShellTimeoutError).message).toBe(`timeout:${TIMEOUT_SECONDS}`);
	});

	it("tells the model the command failed and also timed out", async () => {
		const text = await runExitedShell(() => executeFailureText("anything", TIMEOUT_SECONDS));
		expect(text).toContain(`Command timed out after ${TIMEOUT_SECONDS} seconds and exited with code 3`);
	});
});

describe.skipIf(process.platform === "win32")("bash timeout reporting for a shell the deadline killed", () => {
	// A live shell: the deadline kills the tree at 1 s, so `close` follows at once and no idle
	// grace is involved. This is the one local-shell case no host load can reorder.
	it("reports the signal convention", async () => {
		const captured = await failureOf(
			createLocalBashOperations().exec("sleep 30", process.cwd(), { onData: () => {}, timeout: 1 }),
		);
		expect(captured).toBeInstanceOf(ShellTimeoutError);
		// SIGKILL, i.e. 128 + 9: the tree kill does not give the shell a chance to handle SIGTERM.
		expect((captured as ShellTimeoutError).exitCode).toBe(137);
		expect((captured as ShellTimeoutError).message).toBe("timeout:1");
	});
});
