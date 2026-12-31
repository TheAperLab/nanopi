import { expect, it, vi } from "vitest";
import { killProcessTree } from "../src/utils/shell.ts";
import { guardProcessSignals } from "./setup-process-signals.ts";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("child_process", () => ({ spawn, spawnSync: vi.fn() }));

it("rejects non-child process IDs before signalling or starting taskkill", () => {
	const send = vi.spyOn(process, "kill").mockImplementation(() => true);
	try {
		for (const pid of [-1, 0, 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 32 - 1]) {
			killProcessTree(pid, "SIGTERM");
		}
		expect(send).not.toHaveBeenCalled();
		expect(spawn).not.toHaveBeenCalled();
	} finally {
		send.mockRestore();
	}
});

it("blocks reserved targets even when process cleanup catches both signal errors", () => {
	const send = vi.fn<typeof process.kill>(() => true);
	const blocked = vi.fn();
	const signal = guardProcessSignals(send, blocked);
	for (const pid of [1, -1, 0, -0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 32 - 1, -(2 ** 31)]) {
		expect(() => signal(pid, "SIGTERM")).toThrow("Blocked process.kill");
	}
	expect(blocked).toHaveBeenCalledTimes(9);
	expect(send).not.toHaveBeenCalled();
	expect(signal(42, 0)).toBe(true);
	expect(signal(-42, "SIGTERM")).toBe(true);
	expect(send.mock.calls).toEqual([
		[42, 0],
		[-42, "SIGTERM"],
	]);
});
