/**
 * Filesystem/network containment for the built-in `bash` tool, delegated to
 * an external sandbox launcher:
 *
 * - Linux: `bubblewrap` (bwrap), which starts from an empty root and mounts
 *   read-only system directories plus only the writable directories allowed.
 * - macOS: `sandbox-exec`, which applies a Seatbelt profile.
 * - Windows: MXC ProcessContainer, which applies a policy for each command.
 *
 * The extra owns the policy and launcher. `AgentSession` routes model shell
 * calls through `registerBashOperations`, including PowerShell under MXC.
 * File tools and user `!` commands use their own runners.
 *
 * This is containment, not a permission prompt: it does not decide whether a
 * command may run, and it does not protect credentials inside writable roots or
 * passed in environment variables.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { findExecutable } from "./executables.ts";
import { detectMxc, type MxcAvailability, type MxcShells } from "./mxc.ts";

export const SANDBOX_KINDS = ["bwrap", "sandbox-exec", "mxc"] as const;
export type SandboxKind = (typeof SANDBOX_KINDS)[number];

/** Loose (file-sourced) sandbox configuration; invalid entries are dropped. */
export interface SandboxConfig {
	/** Launcher to use. Unset detects one for the platform. */
	engine?: SandboxKind;
	/** Directory that replaces the user's home inside the sandbox. Default: `<agentDir>/sandbox`. */
	home?: string;
	/** Extra writable directories (absolute, or relative to cwd). */
	writable: string[];
	/** Keep the network reachable from sandboxed commands. Default: false. */
	allowNetwork: boolean;
}

export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
	writable: [],
	allowNetwork: false,
};

export type SandboxAvailability =
	| { available: true; kind: "bwrap" | "sandbox-exec"; launcher: string }
	| MxcAvailability
	| { available: false; kind?: SandboxKind; reason: string };

export function asSandboxKind(value: unknown): SandboxKind | undefined {
	return SANDBOX_KINDS.find((kind) => kind === value);
}

export function normalizeSandboxConfig(value: unknown): SandboxConfig {
	const record = value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
	const writable = Array.isArray(record?.writable)
		? record.writable.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
		: [];
	return {
		engine: asSandboxKind(record?.engine),
		home: typeof record?.home === "string" && record.home.trim() ? record.home.trim() : undefined,
		writable,
		allowNetwork: record?.allowNetwork === true,
	};
}

function detectKind(): SandboxKind {
	if (process.platform === "win32") return "mxc";
	return process.platform === "darwin" ? "sandbox-exec" : "bwrap";
}

/**
 * Check the launcher and platform. MXC also verifies the Windows build, policy
 * support, and shell startup. Bubblewrap checks its namespaces at runtime.
 */
export function detectSandbox(
	config: SandboxConfig,
	env: NodeJS.ProcessEnv = process.env,
	cwd = process.cwd(),
	resolveMxcShells?: () => MxcShells,
): SandboxAvailability {
	const kind = config.engine ?? detectKind();
	if (kind === "mxc") {
		return detectMxc(config, { cwd, home: resolveSandboxHome(config, env) }, env, resolveMxcShells);
	}
	if (kind === "bwrap" && process.platform !== "linux") {
		return { available: false, kind, reason: "bubblewrap is Linux-only" };
	}
	if (kind === "sandbox-exec" && process.platform !== "darwin") {
		return { available: false, kind, reason: "sandbox-exec is macOS-only" };
	}
	const launcher = findExecutable(kind, env);
	if (!launcher) {
		return {
			available: false,
			kind,
			reason:
				kind === "bwrap"
					? "bubblewrap not found; install it (for example `apt install bubblewrap`)"
					: "sandbox-exec not found; it ships with macOS",
		};
	}
	return { available: true, kind, launcher };
}

/** Resolve the sandbox home directory, creating nothing. Default `<agentDir>/sandbox`. */
export function resolveSandboxHome(config: SandboxConfig, env: NodeJS.ProcessEnv = process.env): string {
	if (config.home) return isAbsolute(config.home) ? config.home : join(process.cwd(), config.home);
	const agentDir = env.NANOPI_CODING_AGENT_DIR ?? join(homedir(), ".nanopi", "agent");
	return join(agentDir, "sandbox");
}

/** Quote one shell word, so the model sees its own command inside the launcher call. */
export function shellQuote(word: string): string {
	return `'${word.replace(/'/g, `'\\''`)}'`;
}

/** An existing source directory for a mount point, following merged-/usr (`/bin` -> `/usr/bin`). */
function sandboxPath(dir: string): string | undefined {
	if (existsSync(dir)) return dir;
	const merged = `/usr${dir}`;
	return existsSync(merged) ? merged : undefined;
}

/** Paths every sandboxed command needs to run at all. */
const READ_ONLY_DIRS = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/etc", "/opt", "/nix/store"];
const SHARED_DEVICES = ["/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom", "/dev/tty"];

export interface SandboxCommandOptions {
	cwd: string;
	home: string;
}

export interface SandboxCommand {
	/** Launcher argv prefix; the wrapped shell command is appended quoted. */
	argv: string[];
}

function bwrapCommand(config: SandboxConfig, options: SandboxCommandOptions, launcher: string): SandboxCommand {
	const argv = [launcher, "--die-with-parent", "--unshare-pid", "--new-session", "--proc", "/proc", "--dev", "/dev"];
	if (!config.allowNetwork) argv.push("--unshare-net");
	for (const dir of READ_ONLY_DIRS) {
		const source = sandboxPath(dir);
		if (source) argv.push("--ro-bind", source, dir);
	}
	for (const device of SHARED_DEVICES) {
		if (existsSync(device)) argv.push("--dev-bind", device, device);
	}
	argv.push("--ro-bind", options.cwd, options.cwd);
	// Only existing directories can be bound; an uncreated default home is skipped.
	// Host /tmp is not bound unless `writable` (or cwd/home) puts it in this list.
	const writable = [options.cwd, options.home, ...config.writable.map((dir) => absolutize(dir, options.cwd))];
	for (const dir of new Set(writable)) {
		if (existsSync(dir)) argv.push("--bind", dir, dir);
	}
	argv.push("--chdir", options.cwd, "--setenv", "HOME", options.home);
	return { argv };
}

/** Escape a value for the literal part of a Seatbelt profile. */
function profileString(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function seatbeltProfile(config: SandboxConfig, options: SandboxCommandOptions): string {
	// Seatbelt subpath filters only constrain absolute paths; relative-path
	// writes outside cwd are a documented limit (docs/containerization.md).
	const writable = [
		...new Set([options.cwd, options.home, ...config.writable.map((dir) => absolutize(dir, options.cwd))]),
	]
		.filter((dir) => existsSync(dir))
		.map((dir) => `(subpath "${profileString(dir)}")`)
		.join(" ");
	// `(allow default)` allows every operation, network included, so dropping the
	// `(allow network*)` line was not a cut: it has to be denied explicitly, or
	// `describeSandboxCall` promised a blocked network that stayed reachable.
	const network = config.allowNetwork ? "" : "(deny network*)";
	return `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath "/private/tmp") (subpath "/private/var/tmp") (subpath "/tmp") ${writable})
${network}`.trim();
}

function sandboxExecCommand(config: SandboxConfig, options: SandboxCommandOptions, launcher: string): SandboxCommand {
	return { argv: [launcher, "-p", seatbeltProfile(config, options)] };
}

function absolutize(dir: string, cwd: string): string {
	return isAbsolute(dir) ? dir : join(cwd, dir);
}

/** Launcher invocation for one command, or a reason it cannot be built. */
export function buildSandboxCommand(
	config: SandboxConfig,
	options: SandboxCommandOptions,
	availability: SandboxAvailability,
): SandboxCommand {
	if (!availability.available) throw new Error(availability.reason);
	if (availability.kind === "mxc") throw new Error("MXC commands require a ProcessContainer policy");
	return availability.kind === "bwrap"
		? bwrapCommand(config, options, availability.launcher)
		: sandboxExecCommand(config, options, availability.launcher);
}

/**
 * UI notice for a model shell call whose backend restricts network access.
 */
export function describeSandboxCall(config: SandboxConfig, toolName: string, kind?: SandboxKind): string | undefined {
	if (config.allowNetwork) return undefined;
	if (kind === "mxc" && (toolName === "bash" || toolName === "powershell")) return "direct network blocked by MXC";
	return toolName === "bash" ? "network blocked by sandbox" : undefined;
}

/**
 * Whether a session is unattended: no terminal/web UI to read a warning in.
 * A configured sandbox whose launcher is missing must fail closed here, or a
 * `print`/`json`/`rpc` run silently executes commands without containment.
 */
export function sandboxIsUnattended(mode: string | undefined, hasUI: boolean | undefined): boolean {
	return hasUI !== true && mode !== "tui" && mode !== "webui";
}

export interface SandboxRunnerOptions {
	config: SandboxConfig;
	availability: SandboxAvailability;
	/** Runs the quoted launcher call on the host; `timeout` is only enforced if this callback implements it. */
	exec: (
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer) => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
		},
	) => Promise<{ exitCode: number | null }>;
	home: string;
}

/**
 * A `BashOperations`-shaped backend that delegates to `exec` through the
 * launcher. Structurally identical to the coding-agent's interface, which is
 * all the registry needs; pi-extra keeps no type-level dependency on it.
 *
 * The host shell spawned by `exec` runs the quoted launcher call, so a launcher
 * that fails to start exits non-zero instead of falling back. `exec` also gets
 * `env` with `HOME` set to `home`: bwrap additionally applies `--setenv HOME`,
 * whereas `sandbox-exec` has no such flag and Seatbelt profiles cannot set
 * environment variables, so macOS relies on this inherited `HOME`. Timeout
 * enforcement depends on `exec`; the extension's `execInLocalShell` does not
 * implement `timeout` (see `executables.ts`).
 */
export function createSandboxedBashOperations(options: SandboxRunnerOptions): {
	exec: (
		command: string,
		cwd: string,
		call: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv },
	) => Promise<{ exitCode: number | null }>;
} {
	const { config, availability, exec, home } = options;
	return {
		exec: async (command, cwd, call) => {
			let built: SandboxCommand;
			try {
				built = buildSandboxCommand(config, { cwd, home }, availability);
			} catch (error) {
				call.onData(
					Buffer.from(`sandbox unavailable: ${error instanceof Error ? error.message : String(error)}\n`),
				);
				return { exitCode: 1 };
			}
			// Each launcher argument is one quoted shell word; the command itself is
			// passed as a single shell-quoted string to `/bin/sh -c`.
			const wrapped = [...built.argv.map(shellQuote), "/bin/sh", "-c", shellQuote(command)].join(" ");
			return exec(wrapped, cwd, { ...call, env: { ...call.env, HOME: home } });
		},
	};
}
