/**
 * Preferred-CLI adapter for pi-subagent-mini.
 *
 * When `subagents.preferredCli` names claude, codex, agy, codebuddy-code, devin,
 * opencode, or atomcode, a spawn starts that CLI instead of nanopi. The brief goes
 * to the CLI the way that CLI expects it: stdin for claude, a trailing positional
 * for codebuddy-code, a trailing positional after `--` for codex, agy, devin, and
 * atomcode, and a positional after `opencode run`.
 * Only the final answer text is relayed back; intermediate JSONL events are
 * consumed here, never shown to the parent.
 *
 * Model resolution stays with the harness: pass the current session model id
 * through where the CLI accepts `--model`, and leave the CLI's own default in
 * charge otherwise. No separate model map is invented.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { stripAnsi } from "../../../utils/ansi.ts";
import { withoutSessionEnv } from "../../../utils/child-process.ts";
import { killProcessTree } from "../../../utils/shell.ts";

export type PreferredCli = "nanopi" | "claude" | "codex" | "agy" | "codebuddy-code" | "devin" | "opencode" | "atomcode";
const CLI_NAMES: readonly PreferredCli[] = ["nanopi", "claude", "codex", "agy", "codebuddy-code", "devin", "opencode", "atomcode"];

export interface CliLaunch {
	cmd: string;
	args: string[];
	/** Brief is written to stdin instead of appearing in argv. */
	stdin: boolean;
}

/** Resolve a short CLI id, tolerating `claude-code`, `antigravity`, `cbc`, and `codebuddy` aliases. */
export function parsePreferredCli(value: unknown): PreferredCli | undefined {
	if (typeof value !== "string") return undefined;
	const key = value.trim().toLowerCase();
	if (CLI_NAMES.includes(key as PreferredCli)) return key as PreferredCli;
	if (key === "claude-code") return "claude";
	if (key === "antigravity") return "agy";
	if (key === "cbc" || key === "codebuddy") return "codebuddy-code";
	return undefined;
}

/**
 * CLI argv for a spawn. No CLI keeps a session: a delegated run is one shot, the
 * way a nanopi child runs with `--no-session`, so nothing here resumes or persists
 * a conversation. codebuddy-code is told so explicitly; the others get no session
 * flag because they expose none.
 */
export function buildCliArgs(
	cli: PreferredCli,
	options: { brief: string; model?: string; cwd: string },
): CliLaunch {
	switch (cli) {
		case "nanopi":
			return { cmd: process.execPath, args: [], stdin: false };
		case "claude": {
			const args = ["-p", "--output-format", "stream-json", "--verbose", "--allowedTools", "Read,Grep,Glob,LS"];
			if (options.model) args.push("--model", options.model);
			return { cmd: "claude", args, stdin: true };
		}
		case "codex": {
			const args = ["exec", "--json", "--skip-git-repo-check"];
			if (options.model) args.push("-m", options.model);
			args.push("-C", options.cwd, "-s", "read-only");
			args.push("--", options.brief);
			return { cmd: "codex", args, stdin: false };
		}
		case "agy": {
			const args = ["--add-dir", options.cwd];
			if (options.model) args.push("--model", options.model);
			args.push("--mode", "plan");
			args.push("-p", options.brief);
			return { cmd: "agy", args, stdin: false };
		}
		case "codebuddy-code": {
			// Same print mode and Claude-shaped events as claude; the help text documents
			// the prompt as a positional, so the brief is the last argument.
			const args = [
				"-p",
				"--output-format",
				"stream-json",
				"--verbose",
				"--allowedTools",
				"Read,Grep,Glob,LS",
				"--no-session-persistence",
			];
			if (options.model) args.push("--model", options.model);
			args.push(options.brief);
			return { cmd: "codebuddy", args, stdin: false };
		}
		case "devin": {
			const args = ["-p"];
			if (options.model) args.push("--model", options.model);
			args.push("--", options.brief);
			return { cmd: "devin", args, stdin: false };
		}
		case "opencode": {
			// `opencode run` is the non-interactive mode; `--format json` emits
			// raw JSON events on stdout. A delegated run is one shot, so no
			// `--continue` / `--session` is passed. Model ids are already
			// provider/model-shaped, which is exactly what `--model` expects.
			const args = ["run", "--format", "json"];
			if (options.model) args.push("--model", options.model);
			args.push("--dir", options.cwd, "--", options.brief);
			return { cmd: "opencode", args, stdin: false };
		}
		case "atomcode": {
			// AtomCode's print mode follows devin's: `-p`, an optional `--model`,
			// then the brief after `--`. Its answer is raw text, not JSONL.
			const args = ["-p"];
			if (options.model) args.push("--model", options.model);
			args.push("--", options.brief);
			return { cmd: "atomcode", args, stdin: false };
		}
	}
}

export interface CliOutcome {
	text: string;
	usage?: { input: number; output: number };
	error?: string;
	killed?: boolean;
}

/**
 * Consume a CLI's output and resolve when it closes. Claude and codex emit
 * JSONL, and so does codebuddy-code; OpenCode emits its own JSON event stream;
 * the answer is the result/agent_message event or the last assistant text. agy,
 * devin, and atomcode emit raw text. A signal-ended process is reported as killed
 * so the caller never publishes a partial answer as a completed one.
 */
export function collectCliOutput(
	proc: ChildProcess,
	cli: PreferredCli,
	timeoutMs?: number,
): Promise<CliOutcome> {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		let finalText = "";
		let assistantText = "";
		let usage: { input: number; output: number } | undefined;
		let timedOut = false;

		const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
			timedOut = true;
			if (proc.pid !== undefined) killProcessTree(proc.pid, "SIGTERM");
		}, timeoutMs);
		timer?.unref?.();

		const finish = (signal: NodeJS.Signals | null, code: number | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (signal && code === null) {
				resolve({ text: "", usage, killed: true, error: `terminated by ${signal}` });
				return;
			}
			if (timedOut && timeoutMs !== undefined) {
				resolve({ text: "", usage, error: `timed out after ${Math.round(timeoutMs / 1000)}s` });
				return;
			}
			let resultError: string | undefined;
			if (cli === "agy" || cli === "devin" || cli === "atomcode") {
				// These print the answer as raw text, terminal control sequences included:
				// devin writes a bracketed-paste reset even in `-p` mode.
				finalText = stripAnsi(stdout).trim();
			} else if (cli === "opencode") {
				// `opencode run --format json` emits one JSON event per line. The final
				// text lives in part events with type "text"; error events carry a
				// message and turn a clean-looking exit into a failed job.
				let opencodeError = "";
				for (const line of stdout.split("\n")) {
					if (!line.trim()) continue;
					try {
						const event = JSON.parse(line) as {
							type?: string;
							error?: { name?: string; data?: { message?: string }; message?: string };
							part?: {
								type?: string;
								text?: string;
								tokens?: { input?: number; output?: number };
							};
						};
						if (event.type === "error" && event.error) {
							const detail = event.error.data?.message ?? event.error.message ?? event.error.name ?? "";
							opencodeError = `opencode: ${detail || "unknown error"}`;
							continue;
						}
						if (event.type === "text" && event.part?.type === "text" && typeof event.part.text === "string") {
							finalText = event.part.text;
						}
						const tokens = event.part?.tokens;
						if (tokens) {
							usage = { input: tokens.input ?? 0, output: tokens.output ?? 0 };
						}
					} catch {
						// Skip non-JSON progress lines.
					}
				}
				if (opencodeError) {
					resolve({ text: finalText.trim(), usage, error: opencodeError });
					return;
				}
			} else {
				for (const line of stdout.split("\n")) {
					if (!line.trim()) continue;
					try {
						const event = JSON.parse(line) as {
							type?: string;
							subtype?: string;
							session_id?: string;
							thread_id?: string;
							result?: string;
							is_error?: boolean;
							message?: { content?: Array<{ type?: string; text?: string }> };
							usage?: { input_tokens?: number; output_tokens?: number };
						};
						if (event.type === "result") {
							if (typeof event.result === "string") finalText = event.result;
							if (event.is_error === true) {
								resultError = (typeof event.result === "string" && event.result.trim()) || event.subtype || "CLI reported an error";
							}
						}
						if (event.type === "agent_message" && typeof (event as { message?: string }).message === "string") {
							finalText = (event as { message: string }).message;
						}
						if (event.type === "assistant") {
							const text = (event.message?.content ?? [])
								.filter((b) => b.type === "text")
								.map((b) => b.text ?? "")
								.join("\n");
							if (text) assistantText = text;
						}
						if (event.usage) {
							usage = {
								input: event.usage.input_tokens ?? 0,
								output: event.usage.output_tokens ?? 0,
							};
						}
					} catch {
						// Skip non-JSON progress lines.
					}
				}
			}
			const text = (finalText || assistantText).trim();
			const error = resultError ?? (code !== 0 ? (stderr.trim() || `exit ${code}`) : undefined);
			resolve({ text, usage, error: error ?? (text ? undefined : "no answer from CLI") });
		};

		proc.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
		});
		proc.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
			stderr = `${stderr}${chunk}`.slice(-1500);
		});
		proc.on("error", (error: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ text: "", error: `spawn failed: ${error.message}` });
		});
		// `close` drains the pipes; `exit` would race the last result event.
		// `close` hands over (code, signal); `finish` reads (signal, code).
		proc.on("close", (code, signal) => finish(signal, code));
	});
}

/** Spawn a preferred CLI with stdin handled per CLI and an owned process group. */
export function spawnCli(launch: CliLaunch, cwd: string, brief: string): ChildProcess {
	const proc = spawn(launch.cmd, launch.args, {
		cwd,
		// Same rule as the nanopi child: the parent's editor channel does not
		// travel into a CLI this session delegates work to.
		env: withoutSessionEnv(),
		stdio: [launch.stdin ? "pipe" : "ignore", "pipe", "pipe"],
		detached: process.platform !== "win32",
	});
	if (launch.stdin) {
		proc.stdin?.on("error", () => undefined);
		proc.stdin?.write(brief);
		proc.stdin?.end();
	}
	return proc;
}
