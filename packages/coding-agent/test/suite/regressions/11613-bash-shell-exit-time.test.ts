import type * as ChildProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { performance as realPerformance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocalBashOperations, ShellTimeoutError } from "../../../src/core/tools/bash.ts";

const { spawnMock, realSpawn } = vi.hoisted(() => ({
	spawnMock: vi.fn(),
	realSpawn: { fn: undefined as unknown as typeof ChildProcess.spawn },
}));

vi.mock("child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof ChildProcess>();
	realSpawn.fn = actual.spawn;
	return { ...actual, spawn: spawnMock };
});

const SETUP_DELAY_MS = 400;
const SHELL_RUN_MS = 200;

vi.mock("../../../src/utils/shell.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/utils/shell.ts")>();
	return {
		...actual,
		trackDetachedChildPid: (pid: number) => {
			const until = realPerformance.now() + SETUP_DELAY_MS;
			while (realPerformance.now() < until) {}
			actual.trackDetachedChildPid(pid);
		},
	};
});

/**
 * Regression test for https://github.com/earendil-works/pi/issues/11613#issuecomment-7865033556
 *
 * When a timeout hits after the shell exited, the tool reports how long the shell ran. That clock started after
 * spawn() and the setup that follows it, while the shell already runs from spawn(). Slow setup made a shell that ran
 * `sleep 0.2` report "after 0 seconds". The clock now starts before that setup.
 *
 * A fake child and virtual clock keep the setup delay, shell run and deadline from being reordered by host load.
 */
describe("issue #11613 shell run time with slow setup after spawn", () => {
	beforeEach(() => {
		spawnMock.mockReset();
		spawnMock.mockImplementation(((...args: Parameters<typeof realSpawn.fn>) =>
			realSpawn.fn(...args)) as typeof realSpawn.fn);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("counts the shell's run time from spawn()", async () => {
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const child = Object.assign(new EventEmitter(), {
			pid: 4242,
			stdout,
			stderr,
			signalCode: null,
		}) as unknown as ChildProcess.ChildProcessByStdio<null, PassThrough, PassThrough>;
		const spawned = Promise.withResolvers<void>();
		spawnMock.mockImplementation((() => {
			spawned.resolve();
			return child;
		}) as unknown as typeof realSpawn.fn);
		const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const outcome = createLocalBashOperations().exec("anything", process.cwd(), {
				onData: () => {},
				timeout: 1,
			});
			// The rejection may land before the test awaits it; attach a handler immediately.
			const captured = outcome.then(
				() => undefined,
				(err: unknown) => err,
			);
			await spawned.promise;
			// `trackDetachedChildPid` busy-waits 400 ms on the real clock while the fake clock stays
			// still, mimicking slow setup after spawn(). The deadline timer is then armed at fake t=0.
			const setupUntil = realPerformance.now() + SETUP_DELAY_MS;
			while (realPerformance.now() < setupUntil) {
				await new Promise((resolve) => setImmediate(resolve));
			}
			// A background process keeps writing to the inherited pipe so `waitForChildProcess`
			// cannot settle on its idle grace before the deadline.
			for (let elapsed = 0; elapsed < SHELL_RUN_MS; elapsed += 50) {
				await vi.advanceTimersByTimeAsync(50);
				stdout.write("x");
			}
			child.emit("exit", 3, null);
			for (let elapsed = 0; elapsed <= 1000; elapsed += 50) {
				if (killSpy.mock.calls.length) break;
				await vi.advanceTimersByTimeAsync(50);
				stdout.write("x");
			}
			await vi.advanceTimersByTimeAsync(100);
			const error = await captured;
			expect(error).toBeInstanceOf(ShellTimeoutError);
			expect((error as ShellTimeoutError).exitedAfterSeconds).toBe(0.2);
		} finally {
			killSpy.mockRestore();
			vi.useRealTimers();
		}
	});
});
