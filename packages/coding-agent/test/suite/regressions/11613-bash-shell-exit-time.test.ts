import type * as ChildProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocalBashOperations, ShellTimeoutError } from "../../../src/core/tools/bash.ts";
import type * as ShellUtilities from "../../../src/utils/shell.ts";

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

vi.mock("../../../src/utils/shell.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof ShellUtilities>();
	return {
		...actual,
		trackDetachedChildPid: () => {
			vi.advanceTimersByTime(SETUP_DELAY_MS);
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
describe.skipIf(process.platform === "win32")("issue #11613 shell run time with slow setup after spawn", () => {
	beforeEach(() => {
		spawnMock.mockReset();
		spawnMock.mockImplementation(((...args: Parameters<typeof realSpawn.fn>) =>
			realSpawn.fn(...args)) as typeof realSpawn.fn);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("counts setup toward the deadline and the reported runtime", async () => {
		const child = Object.assign(new EventEmitter(), {
			pid: 4242,
			stdout: new PassThrough(),
			stderr: new PassThrough(),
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
			// The exit is 920 ms after spawn. A quiet inherited pipe remains open
			// for the 100 ms idle grace, so the 1 s deadline fires during that wait.
			await vi.advanceTimersByTimeAsync(520);
			child.emit("exit", 3, null);
			await vi.advanceTimersByTimeAsync(79);
			expect(killSpy).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(killSpy).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(20);
			const error = await captured;
			expect(error).toBeInstanceOf(ShellTimeoutError);
			expect((error as ShellTimeoutError).exitedAfterSeconds).toBe(0.9);
		} finally {
			killSpy.mockRestore();
			vi.useRealTimers();
		}
	});
});
