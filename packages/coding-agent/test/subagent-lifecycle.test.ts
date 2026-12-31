import type * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import type { ModuleApi, ToolDefinition } from "../src/core/modules/types.ts";
import subagentMini from "../src/modules/pi-subagent-mini/src/index.ts";

const spawn = vi.hoisted(() => vi.fn());
const killTree = vi.hoisted(() => vi.fn());
vi.mock("../src/utils/shell.ts", () => ({ killProcessTree: killTree }));
vi.mock("node:child_process", async (original) => ({ ...(await original<typeof childProcess>()), spawn }));

afterEach(() => {
	vi.useRealTimers();
	spawn.mockReset();
	killTree.mockReset();
});

type Entry = {
	id: string;
	status: string;
	report: string;
	task: string;
	startedAt: number;
	scope: string;
	version: number;
};

async function setup(entries: Entry[] = []) {
	const processes: ReturnType<typeof fakeProcess>[] = [];
	function fakeProcess() {
		return Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
	}
	spawn.mockImplementation(() => {
		const proc = fakeProcess();
		processes.push(proc);
		return proc;
	});
	let tool!: ToolDefinition<never, unknown, never>;
	const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
	const archive: Entry[] = [];
	subagentMini({
		registerTool(definition: typeof tool) {
			tool = definition;
		},
		on(name: string, handler: (event: unknown, ctx: unknown) => Promise<void>) {
			hooks.set(name, handler);
		},
		getModuleNames: () => [],
		appendEntry(type: string, data: Entry) {
			if (type === "subagent-job") archive.push(data);
		},
		deliverMessage: async () => "queued",
	} as unknown as ModuleApi);
	const ctx = {
		cwd: process.cwd(),
		getAgentDir: () => "/mock-agent",
		resolveHostEntry: () => ({ cmd: "fake", args: [] }),
		ui: { channel: () => ({ update() {} }), setStatus() {} },
		sessionManager: {
			getEntries: () => entries.map((data) => ({ type: "custom", customType: "subagent-job", data })),
		},
	};
	await hooks.get("session_start")?.({ reason: "resume" }, ctx);
	async function run(action: string, params: Record<string, unknown> = {}) {
		const result = await tool.execute(
			"id",
			{ cli: "nanopi", task: "check", action, ...params } as never,
			undefined,
			undefined,
			ctx as never,
		);
		return (result.content[0] as { text: string }).text;
	}
	function finish(code: number) {
		const proc = processes[0];
		proc.stdout.write(
			`${JSON.stringify({
				type: "message_end",
				message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "report A" }] },
			})}\n`,
		);
		proc.emit("close", code, null);
	}
	return { run, processes, archive, finish };
}

it("settles a clean external CLI exit with its answer", async () => {
	const { run, processes } = await setup();
	await run("spawn", { cli: "devin" });
	processes[0].stdout.write("result");
	processes[0].emit("close", 0, null);
	const result = await run("wait", { waitSec: 0.05 });
	expect(result).toContain("completed");
	expect(result).toContain("result");
});

it.each(["nanopi", "devin"])("waits for %s to close before retrying a timeout", async (cli) => {
	vi.useFakeTimers();
	const { run, processes } = await setup();
	await run("spawn", { cli, timeoutSec: 1, onFailure: "retry" });
	await vi.advanceTimersByTimeAsync(1000);
	expect(processes[0].kill).toHaveBeenCalledWith("SIGTERM");
	expect(spawn).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(3000);
	expect(processes[0].kill).toHaveBeenCalledWith("SIGKILL");
	expect(killTree).not.toHaveBeenCalled();
	expect(spawn).toHaveBeenCalledTimes(1);
	processes[0].emit("close", null, "SIGKILL");
	await vi.advanceTimersByTimeAsync(0);
	expect(spawn).toHaveBeenCalledTimes(2);
	expect(await run("status")).toContain("attempt 1 timeout");
	await run("kill");
});

it("includes already completed reports in the next brief", async () => {
	const { run, finish } = await setup();
	await run("spawn");
	finish(0);
	await run("spawn", { dependsOn: ["sa-1"] });
	expect(spawn.mock.calls[1][1].at(-1)).toContain("### sa-1 (completed)\nreport A");
	await run("kill");
});

it("blocks on already failed dependencies and preserves the reason on resume", async () => {
	const { run, finish, archive } = await setup();
	await run("spawn");
	finish(1);
	expect(await run("spawn", { dependsOn: ["sa-1"] })).toContain("blocked");
	expect(spawn).toHaveBeenCalledTimes(1);
	const restored = await setup(archive);
	const result = await restored.run("wait", { jobId: "sa-2", waitSec: 0.05 });
	expect(result).toContain("dependency sa-1 failed");
	expect(result).not.toContain("timed out");
});

it("archives the first manual kill and restores the last valid state", async () => {
	const { run, archive } = await setup();
	await run("spawn");
	await run("kill");
	expect(archive).toMatchObject([{ id: "sa-1", status: "killed" }]);
	const restored = await setup([{ ...archive[0], status: "running", report: "old" }, ...archive]);
	expect(await restored.run("status")).toContain("sa-1: killed");
	expect(await restored.run("status")).toContain("killed by the main agent");
});
