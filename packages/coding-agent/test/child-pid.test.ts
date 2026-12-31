import { expect, it, vi } from "vitest";
import { killProcessTree } from "../src/utils/shell.ts";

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
