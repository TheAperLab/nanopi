import type * as ChildProcess from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBashTool } from "../../../src/core/tools/bash.ts";
import { executeFailureText } from "../../helpers/timeout-text.ts";

const { spawnMock, realSpawn } = vi.hoisted(() => ({
	spawnMock: vi.fn(),
	realSpawn: { fn: undefined as unknown as typeof ChildProcess.spawn },
}));

vi.mock("child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof ChildProcess>();
	realSpawn.fn = actual.spawn;
	return { ...actual, spawn: spawnMock };
});

/**
 * Regression test for https://github.com/earendil-works/pi/issues/11613
 *
 * The bash tool waits for stdout/stderr to close, not only for the shell to exit (#5303). A background
 * process that inherited those pipes and keeps writing keeps the tool waiting after the shell exited.
 * When the timeout then hit, the tool reported only "Command timed out", so the shell's real exit code
 * and the fact that it had already finished were lost. The tool now reports both.
 *
 * The exited-shell case uses a fake child and a virtual clock so host load cannot reorder the shell's
 * exit and the idle grace that would resolve the wait before the deadline.
 */
describe.skipIf(process.platform === "win32")("issue #11613 bash timeout after the shell exited", () => {
	beforeEach(() => {
		spawnMock.mockReset();
		spawnMock.mockImplementation(((...args: Parameters<typeof ChildProcess.spawn>) =>
			realSpawn.fn(...args)) as typeof ChildProcess.spawn);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("reports the shell's exit code when background processes kept writing until the timeout", async () => {
		const child = Object.assign(new EventEmitter(), {
			pid: 4242,
			stdout: new PassThrough(),
			stderr: new PassThrough(),
			signalCode: null,
		}) as unknown as ChildProcessByStdio<null, PassThrough, PassThrough>;
		const spawned = Promise.withResolvers<void>();
		spawnMock.mockImplementation((() => {
			spawned.resolve();
			return child;
		}) as unknown as typeof ChildProcess.spawn);
		const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const failure = createBashTool(process.cwd())
				.execute("test-11613", { command: "anything", timeout: 1 })
				.then(
					(result) => `expected the command to fail: ${JSON.stringify(result)}`,
					(err: unknown) => (err instanceof Error ? err.message : String(err)),
				);
			await spawned.promise;
			// The shell runs `sleep 0.2`, echoes "boom", and exits with code 3; a background
			// process keeps writing to the inherited pipe until the 1 s deadline.
			for (let elapsed = 0; elapsed < 200; elapsed += 20) {
				await vi.advanceTimersByTimeAsync(20);
				child.stdout.write("x");
			}
			child.stdout.write("boom");
			child.emit("exit", 3, null);
			for (let elapsed = 0; elapsed <= 1000; elapsed += 20) {
				if (killSpy.mock.calls.length) break;
				await vi.advanceTimersByTimeAsync(20);
				child.stdout.write("x");
			}
			await vi.advanceTimersByTimeAsync(100);
			const message = await failure;
			expect(message).toContain("boom");
			expect(message).toContain(
				"Command timed out after 1 seconds and exited with code 3 after 0.2 seconds, but background processes it started kept writing output until the timeout",
			);
		} finally {
			killSpy.mockRestore();
		}
	});

	it("keeps the plain timeout message when the shell was still running at the deadline", async () => {
		const message = await executeFailureText("echo started; sleep 30", 0.3);
		expect(message).toMatch(/started\s+Command timed out after 0\.3 seconds and exited with code 137$/);
	});
});
