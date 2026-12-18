import { type ChildProcess, spawn } from "node:child_process";

// `nanopi webui` prints its launch URL and then stays up until it is killed.
// This module owns that child process: start it with an OS-assigned port,
// wait for the URL, and tear the whole group down on dispose.

const READY_URL = /(?:^|\n)Open: (http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]+)\r?\n/;
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const OUTPUT_TAIL_CHARS = 4_000;
const STOP_GRACE_MS = 3_000;

/** The launch URL from the `nanopi webui` banner, or undefined before it is printed. */
export function parseWebuiUrl(output: string): string | undefined {
	return READY_URL.exec(output)?.[1];
}

export interface WebuiOptions {
	command: string;
	/** Arguments inserted before `webui` (running a JS bundle through node). */
	commandArgs?: readonly string[];
	/** Extra arguments appended after `webui -p 0`. */
	args?: readonly string[];
	cwd: string;
	readyTimeoutMs?: number;
	env?: NodeJS.ProcessEnv;
}

export interface WebuiServer {
	readonly url: string;
	readonly pid: number | undefined;
	readonly running: boolean;
	readonly exited: Promise<void>;
	stop(): Promise<void>;
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
	const pid = child.pid;
	if (pid === undefined) return;
	if (process.platform === "win32") {
		spawn(joinSystem32("taskkill.exe"), ["/F", "/T", "/PID", String(pid)], {
			stdio: "ignore",
			detached: true,
			windowsHide: true,
		}).once("error", () => {});
		return;
	}
	try {
		process.kill(-pid, signal);
	} catch {
		try {
			process.kill(pid, signal);
		} catch {
			/* already gone */
		}
	}
}

function joinSystem32(executable: string): string {
	const root = process.env.SystemRoot || "C:\\Windows";
	return `${root}\\System32\\${executable}`;
}

// Plain tokens stay bare so the command line reads like what a user typed;
// anything else (a path with spaces, a `&` in a folder name) is quoted.
const CMD_SAFE_TOKEN = /^[A-Za-z0-9_\-.:\\/]+$/;

function quoteForCmd(token: string): string {
	return CMD_SAFE_TOKEN.test(token) ? token : `"${token}"`;
}

export interface SpawnSpec {
	file: string;
	args: string[];
	shell: boolean;
}

/**
 * How to spawn the CLI. POSIX takes an argv array. Windows has to go through a
 * shell to find the npm shim `nanopi.cmd`, which libuv does not look up by
 * name on `PATH`. There `cmd.exe` splits the command line itself, so a path
 * with spaces (`%APPDATA%\npm\nanopi.cmd` for a user whose name has one) would
 * be cut at the first space unless every such token is quoted.
 */
export function spawnSpec(
	command: string,
	args: readonly string[],
	platform: NodeJS.Platform = process.platform,
): SpawnSpec {
	if (platform !== "win32") return { file: command, args: [...args], shell: false };
	return { file: [command, ...args].map(quoteForCmd).join(" "), args: [], shell: true };
}

function tail(text: string): string {
	const trimmed = text.trim();
	return trimmed.length > OUTPUT_TAIL_CHARS ? trimmed.slice(-OUTPUT_TAIL_CHARS) : trimmed;
}

function stopChild(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	killTree(child, "SIGTERM");
	const escalate = setTimeout(() => killTree(child, "SIGKILL"), STOP_GRACE_MS);
	escalate.unref();
	// A child that ignores every signal must not hold the panel open.
	const done = new Promise<void>((resolve) => {
		const ceiling = setTimeout(resolve, STOP_GRACE_MS + 2_000);
		ceiling.unref();
		void exited.then(() => {
			clearTimeout(ceiling);
			resolve();
		});
	});
	return done.finally(() => clearTimeout(escalate));
}

/** Start `nanopi webui -p 0` and resolve once its token-protected URL is printed. */
export async function startWebui(options: WebuiOptions): Promise<WebuiServer> {
	const timeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
	const spec = spawnSpec(options.command, [
		...(options.commandArgs ?? []),
		"webui",
		"-p",
		"0",
		...(options.args ?? []),
	]);
	const child = spawn(spec.file, spec.args, {
		cwd: options.cwd,
		env: { ...process.env, ...options.env },
		// Piped so the banner is captured; stdin is not read by the webui mode.
		stdio: ["ignore", "pipe", "pipe"],
		shell: spec.shell,
		detached: process.platform !== "win32",
		windowsHide: true,
	});

	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	let output = "";
	let stdout = "";
	let stderr = "";
	const url = await new Promise<string>((resolve, reject) => {
		let settled = false;
		let timer: NodeJS.Timeout | undefined;
		const finish = (settle: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			settle();
		};
		timer = setTimeout(() => {
			finish(() => {
				void stopChild(child);
				reject(new Error(`nanopi webui did not print its URL within ${timeoutMs}ms.`));
			});
		}, timeoutMs);

		// The CLI rewrites its own stdout to stderr (takeOverStdout), so the banner
		// can arrive on either stream. Read both.
		const onData = (chunk: string, stream: "stdout" | "stderr") => {
			if (settled) return;
			output = (output + chunk).slice(-OUTPUT_TAIL_CHARS);
			const buffer = ((stream === "stdout" ? stdout : stderr) + chunk).slice(-OUTPUT_TAIL_CHARS);
			if (stream === "stdout") stdout = buffer;
			else stderr = buffer;
			const found = parseWebuiUrl(buffer);
			if (found !== undefined) finish(() => resolve(found));
		};
		child.stdout?.setEncoding("utf8").on("data", (chunk: string) => onData(chunk, "stdout"));
		child.stderr?.setEncoding("utf8").on("data", (chunk: string) => onData(chunk, "stderr"));
		child.once("error", (error) => {
			finish(() => reject(new Error(`Cannot start \`${options.command}\`: ${error.message}`)));
		});
		// `close`, not `exit`: `exit` fires as soon as the process is gone, while the
		// piped streams may still hold unread output — a child that writes its error
		// and exits at once would report an empty `detail`.
		child.once("close", (code, signal) => {
			finish(() => {
				const reason = signal !== null ? `signal ${signal}` : `code ${code}`;
				const detail = tail(output);
				reject(
					new Error(`nanopi webui exited with ${reason} before printing its URL.${detail ? `\n${detail}` : ""}`),
				);
			});
		});
	});

	return {
		url,
		pid: child.pid,
		get running() {
			return child.exitCode === null && child.signalCode === null;
		},
		exited,
		stop: () => stopChild(child),
	};
}
