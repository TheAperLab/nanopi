import { EventEmitter } from "node:events";
import type * as Fs from "node:fs";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createMxcShellOperations, detectMxc, windowsSupportsMxc } from "../src/mxc.ts";
import { DEFAULT_SANDBOX_CONFIG } from "../src/sandbox.ts";

const { osRelease, spawn, spawnSync, findExecutable, rmSync, writeFileSync } = vi.hoisted(() => ({
	osRelease: vi.fn(() => "10.0.26200"),
	spawn: vi.fn(),
	spawnSync: vi.fn(),
	findExecutable: vi.fn(() => "C:\\MXC\\wxc-exec.exe"),
	rmSync: vi.fn(),
	writeFileSync: vi.fn(),
}));

vi.mock("node:os", () => ({ release: osRelease, tmpdir: () => "C:\\Temp" }));
vi.mock("node:child_process", () => ({ spawn, spawnSync }));
vi.mock("../src/executables.ts", () => ({ findExecutable }));
vi.mock("node:fs", async (load) => ({
	...(await load<typeof Fs>()),
	mkdtempSync: () => "C:\\Temp\\test-mxc",
	realpathSync: { native: (path: string) => path },
	rmSync,
	statSync: () => ({ isDirectory: () => true }),
	writeFileSync,
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const options = { cwd: "C:\\Workspace", home: "C:\\SandboxHome" };
const env = { SystemRoot: "C:\\Windows", PATH: "C:\\Tools", SECRET_TOKEN: "host-only" };

beforeEach(() => {
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	osRelease.mockReturnValue("10.0.26200");
	spawnSync.mockReset();
	spawn.mockReset();
	findExecutable.mockClear();
	rmSync.mockReset();
	writeFileSync.mockReset();
});

test("streams MXC output and terminates the executor on cancellation", async () => {
	const events = new EventEmitter();
	const child = Object.assign(events, {
		stdout: new EventEmitter(),
		stderr: new EventEmitter(),
		kill: vi.fn(() => events.emit("close", null)),
	});
	spawn.mockReturnValue(child);
	const operations = createMxcShellOperations(
		DEFAULT_SANDBOX_CONFIG,
		{
			available: true,
			kind: "mxc",
			launcher: "C:\\MXC\\wxc-exec.exe",
			shells: { powershell: { exe: "C:\\PowerShell\\pwsh.exe", root: "C:\\PowerShell" } },
		},
		options.home,
		"powershell",
	);
	const controller = new AbortController();
	const onData = vi.fn();
	const command = operations.exec("Write-Output 'test'", options.cwd, { signal: controller.signal, env, onData });
	const stdout = Buffer.from("test");
	const stderr = Buffer.from("warning");
	child.stdout.emit("data", stdout);
	child.stderr.emit("data", stderr);
	controller.abort();
	await expect(command).rejects.toThrow("aborted");
	expect(onData.mock.calls).toEqual([[stdout], [stderr]]);
	expect(spawn).toHaveBeenCalledExactlyOnceWith("C:\\MXC\\wxc-exec.exe", ["--config-env"], expect.anything());
	expect(writeFileSync).not.toHaveBeenCalled();
	expect(child.kill).toHaveBeenCalledOnce();
});

afterEach(() => Object.defineProperty(process, "platform", platform));

test.each([
	["10.0.19045", false],
	["10.0.22631", false],
	["10.0.26100.9277", false],
	["10.0.26100.9278", true],
	["10.0.26200", true],
	["10.0.26300.9550", true],
	["10.0.28000.2804", true],
])("Windows build %s has ProcessContainer support: %s", (build, supported) => {
	expect(windowsSupportsMxc(build)).toBe(supported);
});

test("rejects an old build before it searches for the launcher", () => {
	osRelease.mockReturnValue("10.0.22631");
	expect(detectMxc(DEFAULT_SANDBOX_CONFIG, options, env)).toMatchObject({
		available: false,
		reason: expect.stringContaining("22631"),
	});
	expect(findExecutable).not.toHaveBeenCalled();
	expect(spawnSync).not.toHaveBeenCalled();
});

test("does not accept a successful MXC probe unless the native tier is available", () => {
	spawnSync.mockReturnValue({ status: 0, stdout: '{"tier":"appcontainer-dacl"}' });
	expect(detectMxc(DEFAULT_SANDBOX_CONFIG, options, env)).toMatchObject({ available: false, kind: "mxc" });
	expect(spawnSync).toHaveBeenCalledExactlyOnceWith("C:\\MXC\\wxc-exec.exe", ["--probe"], expect.anything());
});

test("returns unavailable when probe cleanup fails", () => {
	spawnSync
		.mockReturnValueOnce({ status: 0, stdout: '{"tier":"base-container"}' })
		.mockReturnValueOnce({ status: 0, stdout: "nanopi-mxc-ready" });
	rmSync.mockImplementationOnce(() => {
		throw new Error("probe cleanup failed");
	});
	expect(
		detectMxc(DEFAULT_SANDBOX_CONFIG, options, env, () => ({
			bash: [],
			powershell: [{ exe: "C:\\PowerShell\\pwsh.exe", root: "C:\\PowerShell" }],
		})),
	).toMatchObject({
		available: false,
		kind: "mxc",
		reason: expect.stringContaining("probe cleanup failed"),
	});
});

test.each([10_000, 13_000])(
	"passes a %i-character PowerShell script through the MXC scratch directory",
	async (length) => {
		const child = Object.assign(new EventEmitter(), {
			stdout: new EventEmitter(),
			stderr: new EventEmitter(),
		});
		spawn.mockReturnValue(child);
		const operations = createMxcShellOperations(
			DEFAULT_SANDBOX_CONFIG,
			{
				available: true,
				kind: "mxc",
				launcher: "C:\\MXC\\wxc-exec.exe",
				shells: { powershell: { exe: "C:\\PowerShell\\pwsh.exe", root: "C:\\PowerShell" } },
			},
			options.home,
			"powershell",
		);
		const script = `Write-Output '${"例".repeat(length)}'`;
		const call = operations.exec(script, options.cwd, { env, onData: vi.fn() });
		const encodedPolicy = spawn.mock.calls[0]?.[2].env.MXC_CONFIG_BASE64 as string;
		expect(encodedPolicy.length).toBeLessThan(32_767);
		const policy = JSON.parse(Buffer.from(encodedPolicy, "base64").toString("utf8")) as {
			process: { commandLine: string; env: string[] };
		};
		const scriptPath = "C:\\Temp\\test-mxc\\command.ps1";
		expect(writeFileSync).toHaveBeenCalledExactlyOnceWith(
			scriptPath,
			`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n${script}`,
			"utf8",
		);
		expect(policy.process.commandLine.length).toBeLessThan(32_767);
		const loader = Buffer.from(policy.process.commandLine.split(" -EncodedCommand ")[1]!, "base64").toString(
			"utf16le",
		);
		expect(loader).toContain("$env:TEMP, 'command.ps1'");
		expect(policy.process.env).toContain("TEMP=C:\\Temp\\test-mxc");
		expect(rmSync).not.toHaveBeenCalled();

		child.emit("close", 0);
		await expect(call).resolves.toEqual({ exitCode: 0 });
		expect(rmSync).toHaveBeenCalledExactlyOnceWith("C:\\Temp\\test-mxc", {
			recursive: true,
			force: true,
			maxRetries: 2,
		});
	},
);

test("probes candidates in order with the real policy and never passes host credentials to the shell", () => {
	spawnSync
		.mockReturnValueOnce({ status: 0, stdout: '{"tier":"base-container"}' })
		.mockReturnValueOnce({ status: 1, stdout: "" })
		.mockReturnValue({ status: 0, stdout: "nanopi-mxc-ready" });
	const bash = [
		{ exe: "C:\\msys64\\usr\\bin\\bash.exe", root: "C:\\msys64" },
		{ exe: "C:\\cygwin64\\bin\\bash.exe", root: "C:\\cygwin64" },
	];
	const powershell = { exe: "C:\\PowerShell\\pwsh.exe", root: "C:\\PowerShell" };
	expect(detectMxc(DEFAULT_SANDBOX_CONFIG, options, env, () => ({ bash, powershell: [powershell] }))).toMatchObject({
		available: true,
		shells: { bash: bash[1], powershell },
	});
	const requests = spawnSync.mock.calls.slice(1).map(([, args, spawnOptions]) => {
		expect(args).toEqual(["--config-env"]);
		return JSON.parse(Buffer.from(spawnOptions.env.MXC_CONFIG_BASE64, "base64").toString("utf8")) as {
			process: { commandLine: string; env: string[] };
		};
	});
	expect(requests.map(({ process }) => process.commandLine.split('"')[1])).toEqual(
		[...bash, powershell].map(({ exe }) => exe),
	);
	expect(requests[0]).toMatchObject({
		version: "1.0.0",
		containment: "processcontainer",
		filesystem: { readwritePaths: [options.cwd, options.home, "C:\\Temp\\test-mxc"] },
		network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
	});
	expect(requests[0]?.process.env).not.toContain("SECRET_TOKEN=host-only");
});
