import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { win32 } from "node:path";
import { findExecutable } from "./executables.ts";
import type { SandboxCommandOptions, SandboxConfig } from "./sandbox.ts";

export interface MxcShell {
	exe: string;
	root: string;
}

export interface MxcShells {
	bash: MxcShell[];
	powershell: MxcShell[];
}

export interface MxcAvailability {
	available: true;
	kind: "mxc";
	launcher: string;
	shells: { bash?: MxcShell; powershell?: MxcShell };
}

type MxcTool = keyof MxcShells;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_MARKER = "nanopi-mxc-ready";
const WINDOWS_PROCESS_STRING_LIMIT = 32_767;
const POWERSHELL_SCRIPT_NAME = "command.ps1";
const SESSION_VARIABLES = [
	"NANOPI_SESSION_ID",
	"NANOPI_SESSION_FILE",
	"NANOPI_PROVIDER",
	"NANOPI_MODEL",
	"NANOPI_REASONING_LEVEL",
];
const activeExecutors = new Set<ChildProcess>();

function killActiveExecutors(): void {
	for (const child of activeExecutors) child.kill();
}

/** Microsoft lists the minimum native ProcessContainer build for each Windows release. */
export function windowsSupportsMxc(version: string): boolean {
	const match = /^10\.0\.(\d+)(?:\.(\d+))?$/.exec(version);
	if (!match) return false;
	const build = Number(match[1]);
	const revision = match[2] === undefined ? undefined : Number(match[2]);
	const minimumRevision = new Map([
		[26100, 9278],
		[26200, 9278],
		[26300, 9550],
		[28000, 2804],
	]).get(build);
	// Node's os.release() gives the build without its revision on Windows. The
	// native probe checks whether the actual update and PSEC features are present.
	return build >= 26100 && (revision === undefined || minimumRevision === undefined || revision >= minimumRevision);
}

function quoteWindowsArgument(value: string): string {
	return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&")}"`;
}

function powerShellCommandLine(exe: string, script: string): string {
	const encoded = Buffer.from(script, "utf16le").toString("base64");
	return `${quoteWindowsArgument(exe)} -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
}

function getEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
	return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
}

function existingDirectory(path: string): string | undefined {
	try {
		return statSync(path).isDirectory() ? realpathSync.native(path) : undefined;
	} catch (error) {
		if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? ""))
			return undefined;
		throw error;
	}
}

function inside(path: string, parent: string): boolean {
	const relative = win32.relative(parent, path);
	return relative !== ".." && !relative.startsWith("..\\") && !win32.isAbsolute(relative);
}

function createMxcExecutorEnv(
	config: SandboxConfig,
	options: SandboxCommandOptions,
	launcher: string,
	tool: MxcTool,
	shell: MxcShell,
	command: string,
	scratch: string,
	env: NodeJS.ProcessEnv,
	timeoutMs?: number,
) {
	const { cwd, home } = options;
	const systemRoot = getEnv(env, "SYSTEMROOT") ?? getEnv(process.env, "SYSTEMROOT");
	if (!systemRoot) throw new Error("SystemRoot is required for MXC");
	const readwritePaths = [cwd, home, scratch, ...config.writable.map((path) => win32.resolve(cwd, path))]
		.map(existingDirectory)
		.filter((path) => path !== undefined);
	const launcherRoot = win32.dirname(realpathSync.native(launcher));
	if (readwritePaths.some((path) => inside(launcherRoot, path))) {
		throw new Error("The MXC launcher directory must be outside every writable sandbox directory");
	}
	const hostHome = getEnv(process.env, "USERPROFILE");
	const path = [
		win32.dirname(shell.exe),
		win32.join(systemRoot, "System32"),
		...(getEnv(env, "PATH") ?? "").split(";"),
	]
		.filter((entry) => win32.isAbsolute(entry) && win32.parse(entry).root !== entry)
		.map(existingDirectory)
		.filter((entry): entry is string => entry !== undefined && (!hostHome || !inside(hostHome, entry)));
	const readonlyPaths = [shell.root, ...path].filter(
		(entry) => !readwritePaths.some((writable) => inside(entry, writable)),
	);
	const script =
		tool === "powershell" ? `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n${command}` : undefined;
	const commandLine =
		script === undefined
			? `${quoteWindowsArgument(shell.exe)} --noprofile --norc -c ${quoteWindowsArgument(command)}`
			: powerShellCommandLine(shell.exe, script);
	const network = config.allowNetwork ? "allow" : "deny";
	const shellHome = existingDirectory(home) ?? scratch;
	const policy = {
		version: "1.0.0",
		containment: "processcontainer",
		process: {
			commandLine,
			cwd,
			timeout: timeoutMs,
			env: [
				`SystemRoot=${systemRoot}`,
				`WINDIR=${systemRoot}`,
				`ComSpec=${win32.join(systemRoot, "System32", "cmd.exe")}`,
				`PATH=${[...new Set(path)].join(";")}`,
				`PATHEXT=${getEnv(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD"}`,
				`HOME=${shellHome}`,
				`USERPROFILE=${shellHome}`,
				`LOCALAPPDATA=${scratch}`,
				`APPDATA=${scratch}`,
				`TEMP=${scratch}`,
				`TMP=${scratch}`,
				`TMPDIR=${scratch.replaceAll("\\", "/")}`,
				...SESSION_VARIABLES.flatMap((name) => (env[name] === undefined ? [] : [`${name}=${env[name]}`])),
			],
		},
		filesystem: { readonlyPaths: [...new Set(readonlyPaths)], readwritePaths: [...new Set(readwritePaths)] },
		network: { egress: { default: network }, ingress: { default: network, hostLoopback: network } },
		// Tools such as PowerShell load Win32k during startup even when no window is shown.
		ui: { disable: false, clipboard: "none", injection: false },
	};
	let encodedPolicy = Buffer.from(JSON.stringify(policy)).toString("base64");
	// The encoded command uses space in both the child command line and the executor's config variable.
	if (script !== undefined && Math.max(commandLine.length, encodedPolicy.length) >= WINDOWS_PROCESS_STRING_LIMIT) {
		writeFileSync(win32.join(scratch, POWERSHELL_SCRIPT_NAME), script, "utf8");
		const loader = `. ([scriptblock]::Create([IO.File]::ReadAllText([IO.Path]::Combine($env:TEMP, '${POWERSHELL_SCRIPT_NAME}'))))`;
		policy.process.commandLine = powerShellCommandLine(shell.exe, loader);
		encodedPolicy = Buffer.from(JSON.stringify(policy)).toString("base64");
	}
	return { ...process.env, MXC_CONFIG_BASE64: encodedPolicy };
}

export function detectMxc(
	config: SandboxConfig,
	options: SandboxCommandOptions,
	env: NodeJS.ProcessEnv,
	resolveShells?: () => MxcShells,
): MxcAvailability | { available: false; kind: "mxc"; reason: string } {
	const unavailable = (reason: string) => ({ available: false, kind: "mxc", reason }) as const;
	if (process.platform !== "win32") return unavailable("MXC ProcessContainer is Windows-only");
	const version = release();
	if (!windowsSupportsMxc(version)) {
		return unavailable(`MXC requires an updated Windows 11 24H2 or later (detected ${version})`);
	}
	const launcher = findExecutable("wxc-exec.exe", env);
	if (!launcher || !win32.isAbsolute(launcher))
		return unavailable("wxc-exec.exe not found; install Microsoft MXC and add it to PATH");
	try {
		const resolvedLauncher = realpathSync.native(launcher);
		const launcherRoot = win32.dirname(resolvedLauncher);
		const roots = [options.cwd, options.home, ...config.writable.map((path) => win32.resolve(options.cwd, path))];
		if (roots.map(existingDirectory).some((root) => root && inside(launcherRoot, root))) {
			return unavailable("The MXC launcher directory must be outside every writable sandbox directory");
		}
		const probe = spawnSync(resolvedLauncher, ["--probe"], {
			cwd: launcherRoot,
			encoding: "utf8",
			timeout: PROBE_TIMEOUT_MS,
			windowsHide: true,
		});
		const info: unknown = probe.status === 0 ? JSON.parse(probe.stdout) : undefined;
		if (!info || typeof info !== "object" || !("tier" in info) || info.tier !== "base-container") {
			return unavailable(`Native MXC ProcessContainer is unavailable on Windows build ${version}`);
		}
		const candidates = resolveShells?.();
		if (!candidates) return unavailable("The host did not provide Windows shell discovery");
		const directory = mkdtempSync(win32.join(tmpdir(), "nanopi-mxc-"));
		try {
			const shells: MxcAvailability["shells"] = {};
			for (const tool of ["bash", "powershell"] as const) {
				const command =
					tool === "bash"
						? `printf '%s' "$( (printf '${PROBE_MARKER}') | cat )"`
						: `Write-Output '${PROBE_MARKER}'`;
				for (const shell of candidates[tool]) {
					const executorEnv = createMxcExecutorEnv(
						config,
						options,
						resolvedLauncher,
						tool,
						shell,
						command,
						directory,
						env,
						PROBE_TIMEOUT_MS,
					);
					const check = spawnSync(resolvedLauncher, ["--config-env"], {
						cwd: launcherRoot,
						encoding: "utf8",
						windowsHide: true,
						env: executorEnv,
						timeout: PROBE_TIMEOUT_MS,
					});
					if (check.status === 0 && check.stdout.trim() === PROBE_MARKER) {
						shells[tool] = shell;
						break;
					}
				}
			}
			if (!shells.bash && !shells.powershell) return unavailable("No Windows shell passed the MXC launch check");
			return { available: true, kind: "mxc", launcher: resolvedLauncher, shells };
		} finally {
			rmSync(directory, { recursive: true, force: true, maxRetries: 2 });
		}
	} catch (error) {
		return unavailable(`MXC preflight failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export function createMxcShellOperations(
	config: SandboxConfig,
	availability: MxcAvailability,
	home: string,
	tool: MxcTool,
) {
	return {
		async exec(
			command: string,
			cwd: string,
			call: {
				onData: (data: Buffer) => void;
				signal?: AbortSignal;
				timeout?: number;
				env?: NodeJS.ProcessEnv;
			},
		): Promise<{ exitCode: number | null }> {
			if (call.signal?.aborted) throw new Error("aborted");
			const timeoutMs = call.timeout === undefined ? undefined : Math.ceil(call.timeout * 1000);
			if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)) {
				throw new Error("Invalid timeout: must be a positive number of seconds within the process timer limit");
			}
			const shell = availability.shells[tool];
			if (!shell) {
				const other = tool === "bash" ? "powershell" : "bash";
				throw new Error(`No ${tool} shell passed the MXC launch check; use the ${other} tool.`);
			}
			const scratch = mkdtempSync(win32.join(tmpdir(), "nanopi-mxc-"));
			try {
				const executorEnv = createMxcExecutorEnv(
					config,
					{ cwd, home },
					availability.launcher,
					tool,
					shell,
					command,
					scratch,
					call.env ?? process.env,
					timeoutMs === undefined ? undefined : timeoutMs + 1000,
				);
				const child = spawn(availability.launcher, ["--config-env"], {
					cwd: win32.dirname(availability.launcher),
					env: executorEnv,
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
				});
				child.stdout.on("data", call.onData);
				child.stderr.on("data", call.onData);
				// Closing the executor releases its kill-on-close Job Object for the whole tree.
				const kill = () => {
					child.kill();
				};
				let timedOut = false;
				const timer =
					timeoutMs === undefined
						? undefined
						: setTimeout(() => {
								timedOut = true;
								kill();
							}, timeoutMs);
				const done = new Promise<number | null>((resolve, reject) => {
					child.once("error", reject);
					child.once("close", resolve);
				});
				if (activeExecutors.size === 0) process.once("exit", killActiveExecutors);
				activeExecutors.add(child);
				call.signal?.addEventListener("abort", kill, { once: true });
				if (call.signal?.aborted) kill();
				try {
					const exitCode = await done;
					if (call.signal?.aborted) throw new Error("aborted");
					if (timedOut) throw new Error(`timeout:${call.timeout}`);
					return { exitCode };
				} finally {
					clearTimeout(timer);
					activeExecutors.delete(child);
					if (activeExecutors.size === 0) process.off("exit", killActiveExecutors);
					call.signal?.removeEventListener("abort", kill);
				}
			} finally {
				rmSync(scratch, { recursive: true, force: true, maxRetries: 2 });
			}
		},
	};
}
