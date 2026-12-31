import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ModuleApi, ToolDefinition } from "../src/core/modules/types.ts";
import subagentMini from "../src/modules/pi-subagent-mini/src/index.ts";
import { FakeChildProcess } from "./fake-child-process.ts";

const spawn = vi.hoisted(() => vi.fn());
const spawnSync = vi.hoisted(() => vi.fn());
const killTree = vi.hoisted(() => vi.fn());
vi.mock("node:fs", () => ({ existsSync: () => true, readFileSync: () => "{}" }));
vi.mock("../src/utils/shell.ts", () => ({ killProcessTree: killTree }));
vi.mock("node:child_process", () => ({ spawn, spawnSync }));

afterEach(() => {
	vi.useRealTimers();
	spawn.mockReset();
	spawnSync.mockReset();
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
	cwd?: string;
	dependsOn?: unknown;
};

async function setup(entries: Entry[] = []) {
	const processes: FakeChildProcess[] = [];
	spawn.mockImplementation(() => {
		const proc = new FakeChildProcess();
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
	return { run, processes, archive, finish, shutdown: () => hooks.get("session_shutdown")?.({}, ctx) };
}

it("expires a queued dependency once and stops only live work on shutdown", async () => {
	vi.useFakeTimers();
	const { run, processes, archive, shutdown } = await setup();
	await run("spawn");
	await run("spawn", { dependsOn: ["sa-1"], dependsOnTimeoutSec: 1 });
	await vi.advanceTimersByTimeAsync(2000);
	expect(await run("wait")).toContain("dependency sa-1 did not settle in 1s");
	await shutdown();
	expect(archive.map((entry) => entry.status)).toEqual(["blocked", "killed"]);
	expect(processes[0].kill).toHaveBeenCalledWith("SIGKILL");
});

it("propagates blocked dependencies without consuming slots or rewriting them on shutdown", async () => {
	const { run, finish, archive, shutdown } = await setup();
	await run("spawn");
	finish(1);
	for (let n = 1; n <= 4; n++) {
		const result = await run("spawn", { dependsOn: [`sa-${n}`] });
		expect(result).toContain(`sa-${n + 1}: blocked`);
		if (n > 1) expect(result).toContain(`dependency sa-${n} blocked`);
	}
	expect(await run("spawn")).toContain("sa-6: running");
	await shutdown();
	expect(archive.filter((entry) => entry.id === "sa-2").map((entry) => entry.status)).toEqual(["blocked"]);
	expect(archive.at(-1)).toMatchObject({ id: "sa-6", status: "killed" });
});

it("restores queued work in the archived directory and skips malformed dependencies", async () => {
	const cwd = join(process.cwd(), "fixture");
	const entry = {
		id: "sa-1",
		version: 2,
		status: "queued",
		task: "Task: check",
		scope: "check",
		report: "",
		startedAt: 1,
		cwd,
	};
	const { run } = await setup([
		entry,
		{ ...entry, id: "sa-2", dependsOn: "sa-1" },
		{ ...entry, id: "sa-3", dependsOn: [null] },
		{ ...entry, id: "sa-4", dependsOn: ["sa-2"] },
	]);
	expect(spawn).toHaveBeenCalledOnce();
	expect(spawn.mock.calls[0][2].cwd).toBe(cwd);
	expect(await run("status", { jobId: "sa-4" })).toContain("dependency sa-2 missing");
	await run("kill", { jobId: "sa-1" });
});

it.each(["check", "Task: check"])("sends exactly one task prefix for %s", async (task) => {
	const { run, finish } = await setup();
	await run("spawn", { task });
	expect(spawn.mock.calls[0][1].at(-1)).toBe("Task: check");
	finish(0);
});

it("rejects a CLI error result even when the process exits cleanly", async () => {
	const { run, processes } = await setup();
	await run("spawn", { cli: "claude" });
	processes[0].stdout.write('{"type":"result","is_error":true,"result":"quota exhausted"}\n');
	processes[0].emit("close", 0, null);
	const result = await run("wait", { waitSec: 0.05 });
	expect(result).toContain("sa-1: failed");
	expect(result).toContain("quota exhausted");
});

function simulateWorktree(scenario: string) {
	const top = process.cwd();
	const commands: string[] = [];
	let checked = false;
	spawnSync.mockImplementation((cmd: string, args: string[], options: { cwd: string }) => {
		const command = [cmd, ...args].join(" ");
		commands.push(command);
		let stdout = "";
		if (command === "git rev-parse --show-toplevel") stdout = top;
		if (command === "git symbolic-ref HEAD") stdout = "refs/heads/subagent/sa-1";
		if (command === "git rev-parse --verify refs/heads/subagent/sa-1") stdout = "child";
		if (command === "git rev-parse HEAD")
			stdout = options.cwd === top ? "main" : checked && scenario === "moved" ? "new" : "child";
		if (
			args[0] === "status" &&
			options.cwd !== top &&
			(scenario === "dirty" || (checked && scenario === "formatter"))
		)
			stdout = "?? uncommitted.txt";
		if (args[0] === "rev-list" && scenario !== "dirty" && scenario !== "empty") stdout = "child";
		if (args[0] === "diff") {
			if (scenario === "diff error") return { status: 1, stderr: "cannot read diff" };
			stdout = "A\tshipped.txt";
		}
		if (command === "pnpm run check") checked = true;
		if (args[0] === "worktree" && args[1] === "remove" && scenario === "cleanup error")
			return { status: 1, stderr: "worktree locked" };
		return { status: 0, stdout };
	});
	return commands;
}

it.each([
	["dirty", "uncommitted.txt"],
	["formatter", "uncommitted.txt"],
	["moved", "no longer matches"],
	["diff error", "cannot read diff"],
])("preserves the isolated job and settles wait on %s", async (scenario, reason) => {
	const commands = simulateWorktree(scenario);
	const { run, finish, shutdown } = await setup();
	await run("spawn", { isolated: true });
	const waiting = run("wait", { waitSec: 0.1 });
	finish(0);
	const result = await waiting;
	expect(result).toContain("worktree not merged");
	expect(result).toContain(reason);
	expect(result).not.toContain("wait timed out");
	await shutdown();
	expect(commands.some((cmd) => /^git (merge|worktree remove|branch)/.test(cmd))).toBe(false);
});

it.each(["clean", "empty", "cleanup error"])("cleans up without forcing worktree removal on %s", async (scenario) => {
	const commands = simulateWorktree(scenario);
	const { run, finish } = await setup();
	await run("spawn", { isolated: true });
	finish(0);
	expect(commands.includes("git merge --no-edit child")).toBe(scenario !== "empty");
	expect(commands.some((cmd) => cmd.startsWith("git worktree remove "))).toBe(true);
	expect(commands.join("\n")).not.toContain("--force");
	expect(commands.includes("git branch -d subagent/sa-1")).toBe(scenario !== "cleanup error");
	if (scenario === "cleanup error") expect(await run("status")).toContain("worktree locked");
});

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
	const { run, archive, processes } = await setup();
	await run("spawn");
	await run("kill");
	expect(processes[0].kill).toHaveBeenCalledWith("SIGTERM");
	expect(archive).toMatchObject([{ id: "sa-1", status: "killed" }]);
	const restored = await setup([{ ...archive[0], status: "running", report: "old" }, ...archive]);
	expect(await restored.run("status")).toContain("sa-1: killed");
	expect(await restored.run("status")).toContain("killed by the main agent");
});
