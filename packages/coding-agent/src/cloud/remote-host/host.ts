import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { createUnixSocketDispatcher } from "../../core/http-dispatcher.ts";
import { type BashOperations, resolveTimeoutMs, ShellTimeoutError } from "../../core/tools/bash.ts";
import type { ToolsOptions } from "../../core/tools/index.ts";
import { waitForChildProcess, withoutSessionEnv } from "../../utils/child-process.ts";
import { copyLinuxFileAttributes } from "../../utils/linux-file-attributes.ts";
import { createRemoteTools } from "./tools.ts";

const MAX_DOWNLOAD = 4 * 1024 * 1024;
const FILE_TIMEOUT_MS = 30_000;
const MAX_COMMAND_OUTPUT = 4 * 1024 * 1024;
const PROCESS_CLOSE_TIMEOUT_MS = 2000;
const PROCESS_EOF_GRACE_MS = 500;
const OUTSIDE_PROJECT_EXIT_CODE = 77;

// The relay owns the FIFO writer. On SSH EOF it closes the writer first,
// then stops the process group if the command ignores EOF.
const processSupervisor = `
stopOnExit=$1
scratch=$2
shift 2
if [ -n "$scratch" ]; then
	(umask 077; mkdir -- "$scratch") || exit 1
	stop="$scratch/stop"
else
	scratch=$(mktemp -d) || exit 1
	stop=
fi
worker=
workerFinished=no
relay=
watcher=
cleanup() {
	if [ -n "$worker" ] && { [ "$stopOnExit" = yes ] || [ -e "$scratch/closed" ]; }; then
		if ! kill -KILL -- "-$worker" 2>/dev/null && [ "$workerFinished" = no ]; then
			kill -KILL "$worker" 2>/dev/null || true
		fi
		wait "$worker" 2>/dev/null || true
	fi
	if [ -n "$watcher" ]; then
		kill "$watcher" 2>/dev/null || true
		wait "$watcher" 2>/dev/null || true
	fi
	if [ -n "$relay" ]; then
		kill -KILL -- "-$relay" 2>/dev/null || kill -KILL "$relay" 2>/dev/null || true
		wait "$relay" 2>/dev/null || true
	fi
	rm -f -- "$scratch/input" "$scratch/closed" "$scratch/stop"
	rmdir -- "$scratch"
}
trap cleanup EXIT
trap 'stopOnExit=yes; exit 143' TERM
trap 'stopOnExit=yes; exit 129' HUP
mkfifo -- "$scratch/input" || exit 1
exec 3<&0
setsid -- "$@" < "$scratch/input" 3<&- &
worker=$!
setsid -- bash -c '
	cat
	: > "$2"
	exec >&-
	sleep 0.25
	kill -TERM -- "-$1" 2>/dev/null || kill -TERM "$1" 2>/dev/null
	sleep 0.25
	kill -KILL -- "-$1" 2>/dev/null || kill -KILL "$1" 2>/dev/null
' nanopi-relay "$worker" "$scratch/closed" <&3 > "$scratch/input" 3<&- &
relay=$!
exec 3<&-
if [ -n "$stop" ]; then
	mkfifo -- "$stop" || exit 1
	supervisor=$BASHPID
	(if IFS= read -r _ < "$stop"; then kill -TERM "$supervisor"; fi) &
	watcher=$!
fi
wait "$worker"
status=$?
workerFinished=yes
exit "$status"
`;

// Read exactly the environment frame, then exec with an explicit environment. The worker's
// protocol bytes stay on stdin and the environment values stay out of process arguments.
const loadProcessEnvironment = `
import errno
import json
import os
import signal
import sys

remaining = int(sys.argv[1])
payload = bytearray()
while remaining:
    chunk = os.read(0, min(remaining, 65536))
    if not chunk:
        sys.exit("Incomplete SSH process environment")
    payload.extend(chunk)
    remaining -= len(chunk)

environment = os.environb.copy()
for name, value in json.loads(payload).items():
    environment[name.encode("ascii")] = value.encode("utf-8")
for name in ("SIGPIPE", "SIGXFZ", "SIGXFSZ"):
    if hasattr(signal, name):
        signal.signal(getattr(signal, name), signal.SIG_DFL)
command = os.fsencode(sys.argv[2])
args = sys.argv[2:]
candidates = [command] if b"/" in command else [
    os.path.join(os.fsencode(directory or "."), command)
    for directory in os.get_exec_path(environment)
]
first_error = None
for candidate in candidates:
    try:
        os.execve(candidate, args, environment)
    except OSError as error:
        if error.errno == errno.ENOEXEC:
            os.execve("/bin/sh", ["sh", "--", candidate, *args[1:]], environment)
        if first_error is None and error.errno not in (errno.ENOENT, errno.ENOTDIR):
            first_error = error
        last_error = error
raise first_error or last_error
`;

export interface RemoteHostOptions {
	host: string;
	cwd?: string;
	passwordOnly?: boolean;
}

export function quoteRemoteArgument(value: string): string {
	if (value.includes("\0")) throw new Error("SSH arguments cannot contain NUL bytes.");
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

const connectionOptions = [
	"-o",
	"ClearAllForwardings=yes",
	"-o",
	"ForwardAgent=no",
	"-o",
	"ForwardX11=no",
	"-o",
	"SendEnv=-*",
	"-o",
	"RemoteCommand=none",
	"-o",
	"PermitLocalCommand=no",
];

function removeCommandNewline(output: string): string {
	return output.endsWith("\n") ? output.slice(0, -1) : output;
}

function captureRemotePath(variable: "root" | "target" | "resolved", command: string, onError = "exit 1"): string {
	// The marker protects trailing newlines from command substitution. Remove it and the command's newline.
	return `${variable}=$(${command} && printf .) || ${onError}\n${variable}=\${${variable}%??}`;
}

function sshHost(host: string): string {
	return host.replace(/[[\]]/g, "");
}

export function validateRemoteHost(host: string): void {
	if (!/^(?:[a-zA-Z0-9_.-]+@)?(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*|\[[a-fA-F0-9:.%]+\])$/.test(host)) {
		throw new Error("--host requires an SSH host alias or a destination such as user@host.");
	}
}

interface RunOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	onData?: (data: Buffer) => void;
	stopViaStdin?: boolean;
	maxOutputBytes?: number;
}

interface UploadOptions {
	allowedRoots?: readonly string[];
	capturePrevious?: boolean;
}

interface RemoteIdentity {
	peer: string;
	hostKey: string;
	user: string;
}

class SshConnectionLostError extends Error {}

export class RemoteCommandOutputLimitError extends Error {}

export class RemotePublishOutcomeUnknownError extends Error {}

export class RemoteProjectScopeError extends Error {}

async function runProgram(program: string, args: string[], options: RunOptions = {}) {
	if (options.signal?.aborted) throw new Error("aborted");
	const child = spawn(program, args, {
		stdio: [options.stopViaStdin ? "pipe" : "ignore", "pipe", "pipe"],
		env: withoutSessionEnv(),
	});
	const stdout: Buffer[] = [];
	const stderr: Buffer[] = [];
	let size = 0;
	let exceeded = false;
	let timedOut = false;
	let killTimer: NodeJS.Timeout | undefined;
	const stop = () => {
		if (!options.stopViaStdin) {
			child.kill("SIGKILL");
		} else if (!killTimer) {
			child.stdin?.end();
			killTimer = setTimeout(() => child.kill("SIGKILL"), PROCESS_CLOSE_TIMEOUT_MS).unref();
		}
	};
	child.stdin?.on("error", () => child.kill("SIGKILL"));
	const receive = (chunks: Buffer[], data: Buffer) => {
		if (options.onData) {
			options.onData(data);
			return;
		}
		size += data.length;
		if (size > (options.maxOutputBytes ?? MAX_COMMAND_OUTPUT)) {
			exceeded = true;
			stop();
		} else {
			chunks.push(data);
		}
	};
	child.stdout?.on("data", (data: Buffer) => receive(stdout, data));
	child.stderr?.on("data", (data: Buffer) => receive(stderr, data));
	options.signal?.addEventListener("abort", stop, { once: true });
	const timer =
		options.timeoutMs === undefined
			? undefined
			: setTimeout(() => {
					timedOut = true;
					stop();
				}, options.timeoutMs);
	try {
		const code = await waitForChildProcess(child);
		if (options.stopViaStdin && killTimer && (code === null || code === 255)) {
			options.onData?.(Buffer.from("\nCould not confirm that the remote command stopped.\n"));
		}
		if (options.signal?.aborted) throw new Error("aborted");
		if (timedOut) throw new ShellTimeoutError(options.timeoutMs! / 1000, code);
		if (exceeded) throw new RemoteCommandOutputLimitError("SSH command output exceeded the transfer limit.");
		return { code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString("utf8") };
	} finally {
		clearTimeout(killTimer);
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", stop);
	}
}

export class RemoteHost {
	readonly host: string;
	readonly directory: string;
	readonly files: string;
	readonly socket: string;
	readonly home: string;
	readonly cwd: string;
	readonly passwordOnly: boolean;
	readonly identity?: RemoteIdentity;
	#closed = false;
	#httpSocketId = 0;
	#processes = new WeakMap<ChildProcessWithoutNullStreams, { scratch: string; stopping?: Promise<void> }>();

	private constructor(
		host: string,
		directory: string,
		home: string,
		cwd: string,
		passwordOnly: boolean,
		identity?: RemoteIdentity,
	) {
		this.host = host;
		this.directory = directory;
		this.files = join(directory, "files");
		this.socket = join(directory, "ssh");
		this.home = home;
		this.cwd = cwd;
		this.passwordOnly = passwordOnly;
		this.identity = identity;
	}

	static async connect(options: RemoteHostOptions, signal: AbortSignal): Promise<RemoteHost> {
		validateRemoteHost(options.host);
		if (process.platform === "win32")
			throw new Error("Remote host mode requires an OpenSSH client with ControlMaster support.");
		const version = spawnSync("ssh", ["-V"], { encoding: "utf8" });
		const major = /OpenSSH_(\d+)\./.exec(version.stderr ?? "")?.[1];
		if (!major || Number(major) < 9)
			throw new Error("SSH workspace mode requires OpenSSH 9.0 or newer for SFTP-backed SCP.");
		const directory = await mkdtemp(join(tmpdir(), "nanopi-session-"));
		const connectionLog = join(directory, "connection.log");
		const passwordOnly = options.passwordOnly ?? false;
		const pending = new RemoteHost(options.host, directory, "/", "/", passwordOnly);
		try {
			await mkdir(pending.files, { mode: 0o700 });
			signal.throwIfAborted();
			const child = spawn(
				"ssh",
				[
					...connectionOptions,
					"-v",
					"-E",
					connectionLog,
					"-fNTM",
					"-o",
					`ControlPath=${pending.socket}`,
					"-o",
					"ControlPersist=no",
					...(passwordOnly
						? [
								"-o",
								"PreferredAuthentications=password,keyboard-interactive",
								"-o",
								"PasswordAuthentication=yes",
								"-o",
								"KbdInteractiveAuthentication=yes",
							]
						: ["-o", "PreferredAuthentications=publickey,keyboard-interactive,password"]),
					"-o",
					"FingerprintHash=sha256",
					"-o",
					"ConnectTimeout=15",
					"-o",
					"ServerAliveInterval=15",
					"--",
					sshHost(options.host),
				],
				{ stdio: "inherit", env: withoutSessionEnv() },
			);
			const cancel = () => child.kill();
			signal.addEventListener("abort", cancel, { once: true });
			try {
				if ((await waitForChildProcess(child)) !== 0) {
					const diagnostics = (await readFile(connectionLog, "utf8").catch(() => ""))
						.split("\n")
						.filter((line) => line && !/^debug\d:/.test(line))
						.slice(-3)
						.join("\n");
					throw new Error(
						`Could not open an SSH connection to ${options.host}.${diagnostics ? `\n${diagnostics}` : ""}`,
					);
				}
			} finally {
				signal.removeEventListener("abort", cancel);
			}
			const log = await readFile(connectionLog, "utf8");
			const peer = /^debug1: Authenticating to (.+) as '.+'$/m.exec(log)?.[1];
			const hostKey = /^debug1: Server host (?:key|certificate): \S+ (SHA256:[\w+/]+)(?=[\s,]|$)/m.exec(log)?.[1];
			if (!peer || !hostKey) throw new Error("OpenSSH did not report the authenticated host identity.");
			const output = removeCommandNewline(await pending.run(`printf '%s\\n' "$HOME"; pwd -P; id -un`, { signal }));
			const [home, loginDirectory, user, ...extra] = output.split("\n");
			if (
				extra.length > 0 ||
				!user ||
				/[\x00-\x1f\x7f]/.test(user) ||
				![home, loginDirectory].every((path) => path && posix.isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path))
			)
				throw new Error("SSH did not report valid remote home and login directories.");
			let cwd = loginDirectory;
			if (options.cwd !== undefined) {
				// Anchor relative paths before cd so CDPATH and the special "-" operand cannot redirect the workspace.
				let requested = options.cwd;
				if (requested === "~") requested = home;
				else if (requested.startsWith("~/")) requested = home + requested.slice(1);
				else if (!posix.isAbsolute(requested)) requested = `${loginDirectory}/${requested}`;
				cwd = removeCommandNewline(
					await pending.run(`cd -P -- ${quoteRemoteArgument(requested)} && pwd -P`, { signal }),
				);
			}
			if (!posix.isAbsolute(cwd) || /[\x00-\x1f\x7f]/.test(cwd))
				throw new Error("SSH did not report a valid remote working directory.");
			const connected = new RemoteHost(options.host, directory, home, cwd, passwordOnly, { peer, hostKey, user });
			process.once("exit", connected.close);
			return connected;
		} catch (error) {
			pending.close();
			throw error;
		}
	}

	get destination(): string {
		return `${this.host}:${this.cwd}`;
	}

	get workspaceId(): string {
		const identity = this.identity;
		if (!identity) throw new Error("SSH workspace identity is unavailable.");
		return createHash("sha256")
			.update(JSON.stringify([this.host, identity.peer, identity.hostKey, identity.user, this.cwd]))
			.digest("hex");
	}

	resolve(path: string): string {
		if (path === "~") return this.home;
		if (path.startsWith("~/")) return posix.resolve(this.home, path.slice(2).replace(/^\/+/, ""));
		return posix.resolve(this.cwd, path);
	}

	createTools(options: ToolsOptions, names?: readonly string[]) {
		return createRemoteTools(this, options, names);
	}

	readonly close = (): void => {
		if (this.#closed) return;
		this.#closed = true;
		process.removeListener("exit", this.close);
		spawnSync("ssh", ["-S", this.socket, "-O", "exit", "--", sshHost(this.host)], {
			stdio: "ignore",
			timeout: 1000,
			env: withoutSessionEnv(),
		});
		rmSync(this.directory, { recursive: true, force: true });
	};

	private multiplexOptions(): string[] {
		if (this.#closed) throw new Error("The SSH connection is closed.");
		// OpenSSH normally falls back to a fresh connection if the socket disappears.
		// Here that would lose the session's authentication and execution boundary.
		return [
			"-o",
			`ControlPath=${this.socket}`,
			"-o",
			"ControlMaster=no",
			"-o",
			"BatchMode=yes",
			"-o",
			"ProxyCommand=false",
		];
	}

	private sshOptions(script: string): string[] {
		return [...this.multiplexOptions(), "-T", "--", sshHost(this.host), `sh -c ${quoteRemoteArgument(script)}`];
	}

	async run(script: string, options: RunOptions = {}, allowed: readonly number[] = [0]): Promise<string> {
		return (await this.runCommand(script, options, allowed)).toString("utf8");
	}

	private async runCommand(script: string, options: RunOptions, allowed: readonly number[] = [0]): Promise<Buffer> {
		const result = await runProgram("ssh", this.sshOptions(script), { timeoutMs: FILE_TIMEOUT_MS, ...options });
		if (result.code === 255 || result.code === null)
			throw new SshConnectionLostError(`SSH connection lost to ${this.host}. The outcome may be unknown.`);
		if (!allowed.includes(result.code))
			throw new Error(result.stderr.trim() || `Remote command exited with status ${result.code}.`);
		return result.stdout;
	}

	readonly bash: BashOperations = {
		exec: async (command, _cwd, options) => {
			const shellCommand = quoteRemoteArgument(`exec </dev/null\n${command}`);
			const script = `cd -- ${quoteRemoteArgument(this.cwd)} && exec bash -c ${quoteRemoteArgument(processSupervisor)} nanopi-bash no '' bash -c ${shellCommand}`;
			const result = await runProgram("ssh", this.sshOptions(script), {
				signal: options.signal,
				timeoutMs: resolveTimeoutMs(options.timeout),
				onData: options.onData,
				stopViaStdin: true,
			});
			if (result.code === 255 || result.code === null)
				throw new Error(`SSH connection lost to ${this.host}. The command outcome may be unknown.`);
			return { exitCode: result.code };
		},
	};

	spawn(
		command: string,
		args: string[],
		options: {
			cwd?: string;
			env?: Record<string, string>;
			unsetEnv?: readonly string[];
			stopOnInputClose?: boolean;
		} = {},
	): ChildProcessWithoutNullStreams {
		const configured = options.env ?? {};
		const unsetEnv = options.unsetEnv ?? [];
		for (const name of [...Object.keys(configured), ...unsetEnv]) {
			if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error(`Invalid remote environment variable: ${name}`);
		}
		const env = Object.entries(configured).map(([name, configuredValue]) => {
			const value = String(configuredValue).toWellFormed();
			if (value.includes("\0")) throw new Error(`Remote environment variable contains a NUL byte: ${name}`);
			return [name, value] as const;
		});
		const input = env.length > 0 ? Buffer.from(JSON.stringify(Object.fromEntries(env))) : undefined;
		const scratch = options.stopOnInputClose ? `"\${TMPDIR:-/tmp}/nanopi-process-${randomUUID()}"` : undefined;
		const loadEnvironment = input
			? `python3 -I -S -c ${quoteRemoteArgument(loadProcessEnvironment)} ${input.length} `
			: "";
		const invocation = [command, ...args].map(quoteRemoteArgument).join(" ");
		const prepareScratch = scratch
			? `scratch=${scratch}; case "$scratch" in /*) ;; *) scratch="$PWD/$scratch";; esac; `
			: "";
		const supervisor = scratch
			? `bash -c ${quoteRemoteArgument(processSupervisor)} nanopi-stdio yes "$scratch" `
			: "";
		const clearEnvironment = unsetEnv.length > 0 ? `unset -v ${unsetEnv.join(" ")} && ` : "";
		const script = `${prepareScratch}${clearEnvironment}cd -- ${quoteRemoteArgument(this.resolve(options.cwd ?? "."))} && exec ${supervisor}${loadEnvironment}${invocation}`;
		const child = spawn("ssh", this.sshOptions(script), { stdio: "pipe", env: withoutSessionEnv() });
		if (scratch) this.#processes.set(child, { scratch });
		child.stdin.on("error", () => child.kill());
		if (input) child.stdin.write(input);
		return child;
	}

	async stopProcess(child: ChildProcessWithoutNullStreams): Promise<void> {
		if (child.exitCode !== null || child.signalCode !== null) return;
		const process = this.#processes.get(child);
		if (process?.stopping) return process.stopping;
		const stopping = new Promise<void>((resolve) => {
			const finish = () => {
				clearTimeout(stop);
				child.removeListener("close", finish);
				resolve();
			};
			const stop = setTimeout(async () => {
				try {
					if (process) {
						// A full input FIFO can prevent EOF delivery. Use a separate SSH channel to stop the worker.
						await this.run(
							`stop=${process.scratch}/stop; for attempt in 1 2 3 4 5; do ` +
								`if [ -p "$stop" ]; then printf 'stop\\n' | timeout 1 dd of="$stop" conv=nocreat,notrunc status=none; exit $?; fi; sleep 0.1; done`,
							{ timeoutMs: PROCESS_CLOSE_TIMEOUT_MS },
						);
					}
				} catch {
					// The SSH connection may already have closed.
				} finally {
					child.kill();
					finish();
				}
			}, PROCESS_EOF_GRACE_MS).unref();
			child.once("close", finish);
			child.stdin.end();
		});
		if (process) process.stopping = stopping;
		return stopping;
	}

	async openHttpTransport(url: string) {
		const { protocol, hostname, port, username, password } = new URL(url);
		if ((protocol !== "http:" && protocol !== "https:") || username || password)
			throw new Error("Expected an HTTP(S) MCP URL without embedded credentials.");
		const destination = `${hostname}:${port || (protocol === "https:" ? 443 : 80)}`;
		const socketPath = join(this.directory, `mcp-${this.#httpSocketId++}`);
		const options = this.multiplexOptions();
		const sockets = new Set<Socket>();
		const server = createServer((socket) => {
			sockets.add(socket);
			const child = spawn("ssh", [...options, "-W", destination, "--", sshHost(this.host)], {
				stdio: "pipe",
				env: withoutSessionEnv(),
			});
			child.stderr.resume();
			child.once("error", () => socket.destroy());
			child.once("close", () => socket.destroy());
			child.stdin.on("error", () => socket.destroy());
			socket.once("error", () => child.kill());
			socket.once("close", () => {
				sockets.delete(socket);
				child.kill();
			});
			socket.pipe(child.stdin);
			child.stdout.pipe(socket);
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socketPath, resolve);
		});
		server.unref();
		const dispatcher = createUnixSocketDispatcher(socketPath);
		return {
			dispatcher,
			close: () => {
				for (const socket of sockets) socket.destroy();
				server.close();
				void dispatcher.destroy().catch(() => {});
			},
		};
	}

	private scpPath(path: string): string {
		if (/[\x00-\x1f\x7f\\*?[\]]/.test(path))
			throw new Error("The filename contains characters unsupported by remote SCP transfers.");
		return `${this.host}:${path}`;
	}

	async stat(
		path: string,
		signal?: AbortSignal,
	): Promise<{ size: number; isFile(): boolean; isDirectory(): boolean }> {
		const output = await this.run(`stat -Lc '%s %f' -- ${quoteRemoteArgument(this.resolve(path))}`, { signal });
		const match = /^(\d+) ([a-f0-9]+)\s*$/.exec(output);
		if (!match) throw new Error(`Could not read remote file metadata: ${path}`);
		const type = Number.parseInt(match[2], 16) & 0o170000;
		return { size: Number(match[1]), isFile: () => type === 0o100000, isDirectory: () => type === 0o040000 };
	}

	async listDirectory(
		path: string,
		signal?: AbortSignal,
	): Promise<Array<{ name: string; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }>> {
		const output = await this.run(
			`find -H ${quoteRemoteArgument(this.resolve(path))} -mindepth 1 -maxdepth 1 -printf '%y%Y%f\\0'`,
			{ signal },
		);
		return output
			.split("\0")
			.filter(Boolean)
			.map((entry) => ({
				name: entry.slice(2),
				isFile: () => entry[1] === "f",
				isDirectory: () => entry[1] === "d",
				isSymbolicLink: () => entry[0] === "l",
			}));
	}

	private checkProjectScope(allowedRoots?: readonly string[]): string {
		if (!allowedRoots) return "";
		return `
allowed=no
for project in ${allowedRoots.map((root) => quoteRemoteArgument(this.resolve(root))).join(" ")}; do
	${captureRemotePath("root", 'realpath -e -- "$project" 2>/dev/null', "continue")}
	case "$target" in "\${root%/}/"*) allowed=yes; break;; esac
done
[ "$allowed" = yes ] || { printf '%s\\n' 'The remote file is outside the LSP project.' >&2; exit ${OUTSIDE_PROJECT_EXIT_CODE}; }
`;
	}

	async download(path: string, signal?: AbortSignal, allowedRoots?: readonly string[]): Promise<Buffer> {
		const source = this.resolve(path);
		// A file can grow after stat. Read one extra byte to detect that without copying the rest.
		const requested = quoteRemoteArgument(source);
		const checkScope = this.checkProjectScope(allowedRoots);
		// Verify the open file as well as its path so a concurrent symlink change cannot redirect the read.
		const openTarget = allowedRoots
			? `
${captureRemotePath("target", `realpath -e -- ${requested}`)}
${checkScope}
test -f "$target" && test -r "$target" || exit 1
exec 9< "$target" || exit 1
input="/proc/$$/fd/9"
${captureRemotePath("target", 'readlink -- "$input"')}
${checkScope}
`
			: `input=${requested}`;
		const tooLarge = quoteRemoteArgument(
			`Remote file exceeds the ${MAX_DOWNLOAD / 1024 / 1024} MiB download limit: ${source}`,
		);
		const result = await runProgram(
			"ssh",
			this.sshOptions(`
${openTarget}
test -f "$input" && test -r "$input" || exit 1
size=$(stat -Lc %s -- "$input") || exit 1
[ "$size" -le ${MAX_DOWNLOAD} ] || { printf '%s\\n' ${tooLarge} >&2; exit 1; }
head -c ${MAX_DOWNLOAD + 1} -- "$input"
`),
			{ signal, timeoutMs: FILE_TIMEOUT_MS, maxOutputBytes: MAX_DOWNLOAD + 1 + 4096 },
		);
		if (allowedRoots && result.code === OUTSIDE_PROJECT_EXIT_CODE) {
			throw new RemoteProjectScopeError(result.stderr.trim());
		}
		if (result.code !== 0) throw new Error(result.stderr.trim() || `Could not download ${source}.`);
		if (result.stdout.length > MAX_DOWNLOAD) throw new Error(`Remote file grew past the download limit: ${source}`);
		return result.stdout;
	}

	async upload(
		path: string,
		bytes: Uint8Array | string,
		signal?: AbortSignal,
		version?: string | null,
		options: UploadOptions = {},
	): Promise<{ path: string; previousContent?: string }> {
		if (options === null || typeof options !== "object" || Array.isArray(options)) {
			throw new TypeError("SSH upload expects an options object. Pass project roots as { allowedRoots }.");
		}
		const { allowedRoots, capturePrevious } = options;
		if (
			allowedRoots !== undefined &&
			(!Array.isArray(allowedRoots) || allowedRoots.some((root) => typeof root !== "string"))
		) {
			throw new TypeError("SSH upload allowedRoots must be an array of directory paths.");
		}
		const destination = this.resolve(path);
		this.scpPath(destination);
		const requested = quoteRemoteArgument(destination);
		const checkScope = this.checkProjectScope(allowedRoots);
		const local = await mkdtemp(join(this.files, "write-"));
		const localFile = join(local, "content");
		let staged: string | undefined;
		try {
			await writeFile(localFile, bytes, { mode: 0o600, flag: "wx" });
			const canonical = removeCommandNewline(
				await this.run(
					`${captureRemotePath("target", `realpath -m -- ${requested}`)}\n${checkScope}\nprintf '%s\\n' "$target"`,
					{ signal },
				),
			);
			if (!posix.isAbsolute(canonical)) throw new Error("SSH did not report a valid destination path.");
			this.scpPath(canonical);
			const target = quoteRemoteArgument(canonical);
			const parent = quoteRemoteArgument(posix.dirname(canonical));
			const stage = (
				await this.run(
					`mkdir -p -- ${parent} && mktemp -d -- ${quoteRemoteArgument(posix.join(posix.dirname(canonical), ".nanopi-upload.XXXXXXXX"))}`,
					{ signal },
				)
			).trimEnd();
			if (
				posix.dirname(stage) !== posix.dirname(canonical) ||
				!/^\.nanopi-upload\.[a-zA-Z0-9]+$/.test(posix.basename(stage))
			) {
				throw new Error("SSH did not return a valid upload path.");
			}
			staged = stage;
			const remoteFile = posix.join(staged, "content");
			const result = await runProgram(
				"scp",
				[...this.multiplexOptions(), "-Bq", "--", localFile, this.scpPath(remoteFile)],
				{ signal, timeoutMs: FILE_TIMEOUT_MS },
			);
			if (result.code !== 0) throw new Error(result.stderr.trim() || `Could not upload ${destination}.`);
			const file = quoteRemoteArgument(remoteFile);
			const verifyVersion =
				version === undefined
					? ""
					: version === null
						? `test ! -e "$target" || fail 'The remote file appeared before the write.'`
						: `actual=$(sha256sum < "$target") || exit 1
[ "\${actual%% *}" = ${quoteRemoteArgument(version)} ] || fail 'The remote file changed before the write.'`;
			const metadataFormat = "%d:%i:%h:%f:%u:%g:%z";
			// A final newline marks a complete snapshot, including the empty snapshot for a new file.
			const snapshot = capturePrevious
				? `
if [ -z "$original" ] || timeout -k 1 2 sh -c ${quoteRemoteArgument(`
	exec 8< "$1" || exit 1
	input="/proc/$$/fd/8"
	[ "$(stat -Lc '${metadataFormat}' -- "$input")" = "$2" ] || exit 1
	size=$(stat -Lc %s -- "$input") || exit 1
	[ "$size" -le ${MAX_DOWNLOAD} ] || exit 1
	head -c ${MAX_DOWNLOAD + 1} <&8
`)} nanopi-write-snapshot "$target" "$original" 2>/dev/null; then
	printf '\\n'
else
	printf '%s' '-'
fi
`
				: "";
			signal?.throwIfAborted();
			let output: Buffer;
			try {
				output = await this.runCommand(
					// Lock the parent while checking the version and publishing across concurrent nanopi sessions.
					`
target=${target}
file=${file}
exec 9< ${parent} && flock -w 15 9 || exit 1
fail() { printf '%s\\n' "$1" >&2; exit 1; }
verify_destination() {
	${captureRemotePath("resolved", `realpath -m -- ${requested}`)}
	[ "$resolved" = "$target" ] || fail 'The remote destination changed before the write.'
}
label() {
	if value=$(LC_ALL=C stat -c %C -- "$1" 2>&1); then
		if [ -n "$value" ] && [ "$value" != '?' ]; then printf '%s' "$value"; fi
	else
		case "$value" in *': No data available'*) return 0;; *) printf '%s\\n' "$value" >&2; return 1;; esac
	fi
}
metadata() { stat -Lc '${metadataFormat}' -- "$target"; }
verify_destination
original=
if [ -e "$target" ]; then
	test -f "$target" && test -w "$target" && test "$(stat -c %h -- "$target")" = 1 || fail 'Cannot replace the remote file with its existing permissions.'
	original=$(metadata) && from=$(label "$target") && to=$(label "$file") || exit 1
	attributes=mode,ownership
	if [ -n "$from" ] && [ "$from" != "$to" ]; then attributes=$attributes,context; fi
	cp --attributes-only --preserve="$attributes" -- "$target" "$file" || exit 1
	command -v python3 >/dev/null || fail 'Replacing a remote file requires Python 3 to preserve its extended attributes.'
	python3 -I -S -c ${quoteRemoteArgument(copyLinuxFileAttributes)} "$target" "$file" || fail 'Could not preserve the remote file extended attributes.'
	to=$(label "$file") && [ "$from" = "$to" ] || fail 'Could not preserve the remote file security label.'
else
	mask=$(umask)
	chmod "$(printf '%o' "$((0666 & ~0$mask))")" "$file" || exit 1
fi
${snapshot}
${verifyVersion}
verify_destination
${checkScope}
if [ -n "$original" ]; then
	current_label=$(label "$target") && [ "$from" = "$current_label" ] || fail 'The remote file security label changed before the write.'
	[ "$(metadata)" = "$original" ] || fail 'The remote file changed before the write.'
else
	test ! -e "$target" || fail 'The remote file appeared before the write.'
fi
mv -fT -- "$file" "$target"
`,
					{ signal, maxOutputBytes: capturePrevious ? MAX_DOWNLOAD + 1 + 4096 : undefined },
				);
			} catch (error) {
				if (signal?.aborted || error instanceof SshConnectionLostError || error instanceof ShellTimeoutError) {
					throw new RemotePublishOutcomeUnknownError(`Could not confirm whether ${destination} was published.`, {
						cause: error,
					});
				}
				throw error;
			}
			const previousContent =
				capturePrevious && output.length <= MAX_DOWNLOAD + 1 && output.at(-1) === 0x0a
					? output.subarray(0, -1).toString("utf8")
					: undefined;
			return { path: destination, previousContent };
		} finally {
			if (staged) {
				await this.run(
					`rm -f -- ${quoteRemoteArgument(posix.join(staged, "content"))} && rmdir -- ${quoteRemoteArgument(staged)}`,
					{ timeoutMs: 1000 },
				).catch(() => {});
			}
			await rm(local, { recursive: true, force: true }).catch(() => {});
		}
	}
}
