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

	it.each([
		{ description: "active output", exitMs: 200, writesAfterExit: true },
		{ description: "quiet open pipes", exitMs: 950, writesAfterExit: false },
	])("reports the exit code and unclosed pipes with $description", async ({ exitMs, writesAfterExit }) => {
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
			await vi.advanceTimersByTimeAsync(exitMs);
			child.stdout.write("boom");
			child.emit("exit", 3, null);
			if (writesAfterExit) {
				for (let elapsed = exitMs; elapsed < 1000; elapsed += 20) {
					await vi.advanceTimersByTimeAsync(20);
					child.stdout.write("x");
				}
			} else {
				// A silent descendant can hold the pipes open past a deadline inside the idle grace.
				await vi.advanceTimersByTimeAsync(1000 - exitMs);
			}
			expect(killSpy).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(100);
			const message = await failure;
			expect(message).toContain("boom");
			expect(message).toContain(
				`Command timed out after 1 seconds and exited with code 3 after ${Math.round(exitMs / 100) / 10} seconds, but the output pipes did not close before the deadline`,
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
