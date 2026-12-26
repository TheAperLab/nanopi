import type * as ChildProcess from "node:child_process";
import type * as Fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getShellConfig, getWindowsSandboxShells } from "../src/utils/shell.ts";

const { accessSyncMock, spawnSyncMock } = vi.hoisted(() => ({
	accessSyncMock: vi.fn(),
	spawnSyncMock: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => ({
	...(await importOriginal<typeof Fs>()),
	accessSync: accessSyncMock,
}));

vi.mock("child_process", async (importOriginal) => ({
	...(await importOriginal<typeof ChildProcess>()),
	spawnSync: spawnSyncMock,
}));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;

beforeEach(() => {
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	accessSyncMock.mockReset();
	spawnSyncMock.mockReset().mockReturnValue({ status: 1, stdout: "" });
});

it("orders native sandbox Bash candidates by runtime and leaves PowerShell on its own tool", () => {
	const msys = "C:\\msys64\\usr\\bin";
	const cygwin = "C:\\cygwin64\\bin";
	const mingw = "C:\\MinGW\\msys\\1.0\\bin";
	const git = "C:\\Program Files\\Git";
	const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
	const installed = new Set([
		`${msys}\\msys-2.0.dll`,
		`${msys}\\bash.exe`,
		`${cygwin}\\cygwin1.dll`,
		`${cygwin}\\bash.exe`,
		`${mingw}\\msys-1.0.dll`,
		`${mingw}\\bash.exe`,
		`${git}\\cmd\\git.exe`,
		`${git}\\bin\\bash.exe`,
		powershell,
	]);
	vi.stubEnv("SystemDrive", "C:");
	vi.stubEnv("ProgramFiles", "C:\\Program Files");
	vi.stubEnv("SystemRoot", "C:\\Windows");
	vi.stubEnv("PATH", `${git}\\cmd;${cygwin};${msys}`);
	accessSyncMock.mockImplementation((path: string) => {
		if (!installed.has(path)) throw new Error("not installed");
	});
	const shells = getWindowsSandboxShells();
	expect(shells.bash.map(({ exe }) => exe)).toEqual([
		`${msys}\\bash.exe`,
		`${cygwin}\\bash.exe`,
		`${mingw}\\bash.exe`,
		`${git}\\bin\\bash.exe`,
	]);
	expect(shells.powershell.map(({ exe }) => exe)).toEqual([powershell]);
	expect(getWindowsSandboxShells(`${git}\\bin\\bash.exe`).bash).toEqual([{ exe: `${git}\\bin\\bash.exe`, root: git }]);
	expect(getWindowsSandboxShells("C:\\Windows\\System32\\bash.exe").bash).toEqual([]);
	expect(spawnSyncMock).not.toHaveBeenCalled();
});

afterEach(() => {
	Object.defineProperty(process, "platform", platformDescriptor);
	vi.unstubAllEnvs();
});

// #9490: identify legacy WSL launchers under the actual Windows directory.
describe("legacy WSL bash detection", () => {
	it.each([
		["D:\\WinNT\\", "d:/WINNT/System32/BASH.EXE", true],
		["D:\\WinNT", "D:\\WinNT\\Sysnative\\bash.exe", true],
		[undefined, "E:\\Windows\\System32\\bash.exe", true],
		["D:\\WinNT", "D:\\Git\\bin\\bash.exe", false],
		["D:\\WinNT", "E:\\Windows\\System32\\bash.exe", false],
		["WinNT", "C:\\Windows\\System32\\bash.exe", false],
	] as const)("resolves %j / %j to stdin=%j", (systemRoot, shell, stdin) => {
		vi.stubEnv("SystemRoot", systemRoot);

		expect(getShellConfig(shell)).toEqual(
			stdin ? { shell, args: ["-s"], commandTransport: "stdin" } : { shell, args: ["-c"] },
		);
	});
});

// #12408: find Git Bash of a Git for Windows installed outside Program Files through git on PATH.
describe("Git Bash discovery through git on PATH", () => {
	const git = "G:\\Programmi Aggiuntivi\\Git\\cmd\\git.exe";
	const gitBash = "G:\\Programmi Aggiuntivi\\Git\\bin\\bash.exe";
	const wslBash = "C:\\Windows\\System32\\bash.exe";

	beforeEach(() => {
		vi.stubEnv("ProgramFiles", "C:\\Program Files");
		vi.stubEnv("ProgramFiles(x86)", "C:\\Program Files (x86)");
		vi.stubEnv("SystemRoot", "C:\\Windows");
	});

	function installed(...paths: string[]): void {
		accessSyncMock.mockImplementation((path: string) => {
			if (!paths.includes(path)) throw Object.assign(new Error("not found"), { code: "ENOENT" });
		});
	}

	function onPath(gitShellPath: string | null): void {
		spawnSyncMock.mockImplementation((command: string, args: string[]) => {
			if (command === "where") {
				const found = { "git.exe": git, "bash.exe": wslBash }[args[0]];
				return found ? { status: 0, stdout: `${found}\r\n` } : { status: 1, stdout: "" };
			}
			if (command === git && args.join(" ") === "var GIT_SHELL_PATH") {
				return gitShellPath === null ? { status: 1, stdout: "" } : { status: 0, stdout: `${gitShellPath}\n` };
			}
			throw new Error(`unexpected spawn: ${command} ${args.join(" ")}`);
		});
	}

	it("prefers Git Bash of git on PATH over the WSL launcher on PATH", () => {
		installed(git, gitBash, wslBash);
		onPath("G:/Programmi Aggiuntivi/Git/usr/bin/sh.exe");

		expect(getShellConfig()).toEqual({ shell: gitBash, args: ["-c"] });
	});

	it("keeps Git Bash under ProgramFiles first without running git", () => {
		const programFilesBash = "C:\\Program Files\\Git\\bin\\bash.exe";
		installed(programFilesBash, git, gitBash);
		onPath("G:/Programmi Aggiuntivi/Git/usr/bin/sh.exe");

		expect(getShellConfig()).toEqual({ shell: programFilesBash, args: ["-c"] });
		expect(spawnSyncMock).not.toHaveBeenCalled();
	});

	it.each([
		["git without GIT_SHELL_PATH (before 2.47)", null],
		["a shell outside a Git for Windows layout", "G:/Tools/sh.exe"],
		["a Git for Windows root without its Bash launcher", "G:/Programmi Aggiuntivi/Other/usr/bin/sh.exe"],
	])("falls back to bash.exe on PATH for %s", (_name, gitShellPath) => {
		installed(git, gitBash, wslBash);
		onPath(gitShellPath);

		expect(getShellConfig()).toEqual({ shell: wslBash, args: ["-s"], commandTransport: "stdin" });
	});
});
