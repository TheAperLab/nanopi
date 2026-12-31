import { accessSync, constants } from "node:fs";
import { delimiter, join, win32 } from "node:path";
import { spawn, spawnSync } from "child_process";
import { getBinDir } from "../config.ts";
import { withoutSessionEnv } from "./child-process.ts";

export interface ShellConfig {
	shell: string;
	args: string[];
	commandTransport?: "argv" | "stdin";
}

// Keep in sync with packages/durable/src/env/node.ts.
function isLegacyWslBashPath(path: string): boolean {
	const normalized = win32.normalize(path).toLowerCase();
	const systemRoot = process.env.SystemRoot;
	if (systemRoot) {
		if (!/^[a-z]:[\\/]/i.test(systemRoot)) return false;
		return ["System32", "Sysnative"].some(
			(directory) => normalized === win32.join(systemRoot, directory, "bash.exe").toLowerCase(),
		);
	}
	// Fall back to conventional launcher paths only when the Windows directory is unknown.
	return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

function getBashShellConfig(shell: string): ShellConfig {
	return isLegacyWslBashPath(shell) ? { shell, args: ["-s"], commandTransport: "stdin" } : { shell, args: ["-c"] };
}

// Matches harness-v2's pathExists (packages/durable/src/env/node.ts).
// On Unix this is identical to existsSync() (both are access(F_OK)), just
// spelled with try/catch. On Windows we explicitly avoid existsSync(): its
// extra stat check rejects runnable Store aliases (nodejs/node#36790).
function shellPathExists(path: string): boolean {
	try {
		accessSync(path, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

function findExecutableOnPath(executable: string): string | null {
	if (process.platform === "win32") {
		// Windows: use 'where' and check the returned path.
		try {
			const result = spawnSync("where", [executable], {
				encoding: "utf-8",
				timeout: 5000,
				windowsHide: true,
			});
			if (result.status === 0 && result.stdout) {
				const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
				if (firstMatch && shellPathExists(firstMatch)) {
					return firstMatch;
				}
			}
		} catch {
			// Ignore errors
		}
		return null;
	}

	// Unix: Use 'which' and trust its output (handles Termux and special filesystems)
	try {
		const result = spawnSync("which", [executable], { encoding: "utf-8", timeout: 5000 });
		if (result.status === 0 && result.stdout) {
			const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
			if (firstMatch) {
				return firstMatch;
			}
		}
	} catch {
		// Ignore errors
	}
	return null;
}

// Git for Windows reports its POSIX shell as `<root>/usr/bin/sh.exe`.
const GIT_FOR_WINDOWS_SHELL_SUFFIX = win32.join("usr", "bin", "sh.exe");

/**
 * Find Git Bash of the Git for Windows installation whose git.exe is on PATH. Git itself reports
 * where it is installed (`git var GIT_SHELL_PATH`, Git 2.47+), so this works for any install
 * directory and any PATH layout (`cmd`, `bin`, `mingw64\bin`, `ucrt64\bin`, package-manager shims).
 * It returns `<root>\bin\bash.exe`, not the shell Git reports: that launcher sets up MSYSTEM and
 * PATH, without which `usr\bin\bash.exe` cannot find tools like `ls`.
 */
function findGitBashOfGitOnPath(): string | null {
	const git = findExecutableOnPath("git.exe");
	if (!git) return null;
	const result = spawnSync(git, ["var", "GIT_SHELL_PATH"], { encoding: "utf-8", timeout: 5000, windowsHide: true });
	if (result.status !== 0) return null;
	const gitShell = win32.normalize(result.stdout.trim());
	if (!gitShell.toLowerCase().endsWith(`\\${GIT_FOR_WINDOWS_SHELL_SUFFIX}`)) return null;
	const bash = win32.join(gitShell.slice(0, -GIT_FOR_WINDOWS_SHELL_SUFFIX.length), "bin", "bash.exe");
	return shellPathExists(bash) ? bash : null;
}

/**
 * Resolve shell configuration based on platform and an optional explicit shell path.
 * Resolution order:
 * 1. User-specified shellPath
 * 2. On Windows: Git Bash in known locations, then Git Bash of git on PATH, then bash on PATH
 * 3. On Unix: /bin/bash, then bash on PATH, then fallback to sh
 */
export function getShellConfig(customShellPath?: string): ShellConfig {
	// 1. Check user-specified shell path
	if (customShellPath) {
		if (shellPathExists(customShellPath)) {
			return getBashShellConfig(customShellPath);
		}
		throw new Error(`Custom shell path not found: ${customShellPath}`);
	}

	if (process.platform === "win32") {
		// 2. Try Git Bash in known locations
		const paths: string[] = [];
		const programFiles = process.env.ProgramFiles;
		if (programFiles) {
			paths.push(`${programFiles}\\Git\\bin\\bash.exe`);
		}
		const programFilesX86 = process.env["ProgramFiles(x86)"];
		if (programFilesX86) {
			paths.push(`${programFilesX86}\\Git\\bin\\bash.exe`);
		}

		for (const path of paths) {
			if (shellPathExists(path)) {
				return getBashShellConfig(path);
			}
		}

		// 3. Git Bash installed elsewhere, found through git on PATH. This must precede the generic
		// bash.exe lookup, which usually finds the WSL launcher in System32 first.
		const gitBash = findGitBashOfGitOnPath();
		if (gitBash) {
			return getBashShellConfig(gitBash);
		}

		// 4. Fallback: search bash.exe on PATH (Cygwin, MSYS2, WSL, etc.)
		const bashOnPath = findExecutableOnPath("bash.exe");
		if (bashOnPath) {
			return getBashShellConfig(bashOnPath);
		}

		throw new Error(
			`No bash shell found. Options:\n` +
				`  1. Install Git for Windows: https://git-scm.com/download/win\n` +
				`  2. Add your bash to PATH (Cygwin, MSYS2, etc.)\n` +
				"  3. Set shellPath in settings.json\n\n" +
				`Searched Git Bash in:\n${paths.map((p) => `  ${p}`).join("\n")}\n` +
				"  the Git for Windows installation of git.exe on PATH",
		);
	}

	// Unix: try /bin/bash, then bash on PATH, then fallback to sh
	if (shellPathExists("/bin/bash")) {
		return getBashShellConfig("/bin/bash");
	}

	const bashOnPath = findExecutableOnPath("bash");
	if (bashOnPath) {
		return getBashShellConfig(bashOnPath);
	}

	return { shell: "sh", args: ["-c"] };
}

const POWERSHELL_ARGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"] as const;
export const POWERSHELL_UTF8_OUTPUT_PREFIX =
	"try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n";

/** Resolve PowerShell on Windows, preferring PowerShell 7 when available. */
export function getPowerShellConfig(): ShellConfig {
	if (process.platform !== "win32") {
		throw new Error("The powershell tool is only available on Windows.");
	}

	let shell = findExecutableOnPath("pwsh.exe");
	// Installation directories may be on any drive and need not be on PATH.
	const programFiles = process.env.ProgramFiles;
	if (!shell && programFiles) {
		const pwsh7 = win32.join(programFiles, "PowerShell", "7", "pwsh.exe");
		if (shellPathExists(pwsh7)) shell = pwsh7;
	}

	shell ??= findExecutableOnPath("powershell.exe");
	const systemRoot = process.env.SystemRoot;
	if (!shell && systemRoot) {
		const windowsPowerShell = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		if (shellPathExists(windowsPowerShell)) shell = windowsPowerShell;
	}

	if (!shell) {
		throw new Error("No PowerShell executable found. Install PowerShell or add powershell.exe/pwsh.exe to PATH.");
	}

	return { shell, args: [...POWERSHELL_ARGS] };
}

/** Candidates for a native Windows sandbox, in probe order. WSL launchers do not run inside MXC. */
export function getWindowsSandboxShells(customShellPath?: string) {
	const drive = process.env.SystemDrive ?? "C:";
	const systemRoot = process.env.SystemRoot ?? `${drive}\\Windows`;
	const path = (process.env.PATH ?? "").split(";").filter((dir) => win32.isAbsolute(dir));
	const programFiles = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter((dir) => dir !== undefined);
	const seen = new Set<string>();
	function installed(exe: string, root = win32.dirname(exe)) {
		const key = win32.normalize(exe).toLowerCase();
		if (!win32.isAbsolute(exe) || seen.has(key) || !shellPathExists(exe)) return [];
		seen.add(key);
		return [{ exe, root }];
	}
	const pathRoots = path.flatMap((dir) => [dir, win32.dirname(dir), win32.dirname(win32.dirname(dir))]);
	const gitRoots = [...programFiles.map((dir) => win32.join(dir, "Git")), ...pathRoots].filter((root) =>
		shellPathExists(win32.join(root, "cmd", "git.exe")),
	);
	const gitRootSet = new Set(gitRoots.map((root) => win32.normalize(root).toLowerCase()));
	const msys2 = [`${drive}\\msys64`, `${drive}\\msys32`, ...pathRoots].filter(
		(root) =>
			!gitRootSet.has(win32.normalize(root).toLowerCase()) &&
			shellPathExists(win32.join(root, "usr", "bin", "msys-2.0.dll")),
	);
	const cygwin = [`${drive}\\cygwin64`, `${drive}\\cygwin`, ...pathRoots].filter((root) =>
		shellPathExists(win32.join(root, "bin", "cygwin1.dll")),
	);
	const mingw = [`${drive}\\MinGW\\msys\\1.0\\bin`, ...path].filter((dir) =>
		shellPathExists(win32.join(dir, "msys-1.0.dll")),
	);
	const bashCandidates = [
		...msys2.flatMap((root) => installed(win32.join(root, "usr", "bin", "bash.exe"), root)),
		...cygwin.flatMap((root) => installed(win32.join(root, "bin", "bash.exe"), root)),
		...mingw.flatMap((dir) => installed(win32.join(dir, "bash.exe"), win32.dirname(dir))),
		...gitRoots.flatMap((root) => installed(win32.join(root, "bin", "bash.exe"), root)),
	];
	let bash = bashCandidates;
	if (customShellPath) {
		const candidate = bashCandidates.find(({ exe }) => !win32.relative(exe, customShellPath));
		bash = isLegacyWslBashPath(customShellPath) ? [] : candidate ? [candidate] : installed(customShellPath);
	}
	const powershell = [
		...path.flatMap((dir) => installed(win32.join(dir, "pwsh.exe"))),
		...programFiles.flatMap((dir) => installed(win32.join(dir, "PowerShell", "7", "pwsh.exe"))),
		...path.flatMap((dir) => installed(win32.join(dir, "powershell.exe"))),
		...installed(win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")),
	];
	return { bash, powershell };
}

export function getShellEnv(): NodeJS.ProcessEnv {
	const binDir = getBinDir();
	const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const currentPath = process.env[pathKey] ?? "";
	const pathEntries = currentPath.split(delimiter).filter(Boolean);
	const hasBinDir = pathEntries.includes(binDir);
	const updatedPath = hasBinDir ? currentPath : [binDir, currentPath].filter(Boolean).join(delimiter);

	// A shell child starts from the inherited environment minus this session's own
	// variables: the editor channel URL (`NANOPI_IDE_ENDPOINT`, whose token is the
	// whole check the editor shell makes) and the session metadata the shell tool
	// re-adds when the tool exposes it.
	return {
		...withoutSessionEnv(),
		[pathKey]: updatedPath,
	};
}

/**
 * Sanitize binary output for display/storage.
 * Removes characters that crash string-width or cause display issues:
 * - Control characters (except tab, newline, carriage return)
 * - Unicode interlinear annotation characters U+FFF9..U+FFFB (crash string-width due to a bug)
 */
export function sanitizeBinaryOutput(str: string): string {
	// All removed characters are single UTF-16 code units, so surrogate pairs are never split.
	return str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "");
}

/**
 * Detached child processes must be tracked so they can be killed on parent
 * shutdown signals (SIGHUP/SIGTERM).
 */
const trackedDetachedChildPids = new Set<number>();

function trackDetachedChildPid(pid: number): void {
	trackedDetachedChildPids.add(pid);
}

function untrackDetachedChildPid(pid: number): void {
	trackedDetachedChildPids.delete(pid);
}

function killTrackedDetachedChildren(): void {
	for (const pid of trackedDetachedChildPids) {
		killProcessTree(pid);
	}
	trackedDetachedChildPids.clear();
}

/**
 * Kill a process and all its children (cross-platform).
 *
 * `signal` applies on POSIX only; Windows keeps using `taskkill /F`, which has no
 * graceful variant. A group kill is what reaps the grandchildren, so a caller that
 * spawns with `detached: true` gets the whole tree, not just the direct child.
 */
export function killProcessTree(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
	// Negating 1 targets every signalable process on POSIX. Only accept child PIDs.
	if (!Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff) return;
	if (process.platform === "win32") {
		// Use the trusted System32 executable so cleanup does not depend on PATH.
		try {
			const child = spawn(
				join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
				["/F", "/T", "/PID", String(pid)],
				{
					stdio: "ignore",
					detached: true,
					windowsHide: true,
				},
			);
			// A failed spawn emits "error" asynchronously; consume it to avoid crashing Node.
			child.once("error", () => {});
		} catch {
			// Ignore errors if taskkill fails.
		}
	} else {
		// Signal the whole process group on Unix/Linux/Mac.
		try {
			process.kill(-pid, signal);
		} catch {
			// Fallback to killing just the child if process group kill fails
			try {
				process.kill(pid, signal);
			} catch {
				// Process already dead
			}
		}
	}
}

// Package-internal: the detached-child registry that `killProcessTree` and the bash tool keep in
// step (a caller kills one pid, not the registry), and the argv a Windows PowerShell invocation is
// built from. Public shape is `ShellConfig` / `getShellConfig()` / `getPowerShellConfig()`.
export { killTrackedDetachedChildren, POWERSHELL_ARGS, trackDetachedChildPid, untrackDetachedChildPid };
