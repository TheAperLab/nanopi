import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import { loginGitHubDevice } from "@nanopi/pi-ai/utils/github-device-login";
import { expandTildePath } from "../config.ts";
import { readStoredCredential } from "../core/auth-storage.ts";
import { CloudError, type CloudSession, GitHubCloud, type RelayCredentials } from "./github.ts";

const run = promisify(execFile);
const provider = "github-copilot";
const tokenNames = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] as const;
const githubTokenPattern = /^(?:(?:gh[opurs]_|github_pat_)[\w]+|[a-f\d]{40})$/iu;

function token(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed && /^[A-Za-z0-9_.-]+$/u.test(trimmed) ? trimmed : undefined;
}

async function ghToken(signal: AbortSignal): Promise<string | undefined> {
	const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: "1" };
	// gh honors these variables before its login store. They belong to the final fallback.
	for (const key of [...tokenNames, "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_DEBUG", "DEBUG"])
		delete env[key];
	try {
		const { stdout } = await run("gh", ["auth", "token", "--hostname", "github.com"], {
			env,
			signal,
			encoding: "utf8",
			timeout: 5000,
			maxBuffer: 16_384,
			windowsHide: true,
		});
		return token(stdout);
	} catch {
		signal.throwIfAborted();
		return undefined;
	}
}

async function deviceToken(signal: AbortSignal): Promise<string | undefined> {
	if (!process.stdin.isTTY || !process.stderr.isTTY) return undefined;
	const prompt = createInterface({ input: process.stdin, output: process.stderr });
	let answer: string;
	try {
		answer = await prompt.question("Sign in to GitHub with a device code? [Y/n] ", { signal });
	} catch {
		signal.throwIfAborted();
		return undefined;
	} finally {
		prompt.close();
	}
	if (!/^(?:y(?:es)?)?$/iu.test(answer.trim())) return undefined;
	try {
		return token(
			await loginGitHubDevice(signal, (userCode) => {
				process.stderr.write(`Open https://github.com/login/device and enter ${userCode}.\n`);
			}),
		);
	} catch {
		signal.throwIfAborted();
		process.stderr.write("GitHub device sign-in failed. Checking other configured credentials.\n");
		return undefined;
	}
}

export function readNetrcToken(contents: string): string | undefined {
	// Macros are terminated by a blank line. Their contents are never credentials.
	const body = contents.replace(/^[\t ]*macdef\b[^\r\n]*(?:\r?\n(?![\t ]*\r?\n)[^\r\n]*)*/gmu, "");
	const fields = [...body.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#[^\r\n]*|[^\s]+/gu)]
		.map(([field]) => field)
		.filter((field) => !field.startsWith("#"))
		.map((field) => (/^["']/u.test(field) ? field.slice(1, -1).replace(/\\(.)/gu, "$1") : field));
	let github = false;
	let loginToken: string | undefined;
	for (let i = 0; i < fields.length; i++) {
		const field = fields[i];
		if (field === "machine" || field === "default") {
			if (loginToken) return loginToken;
			github = field === "machine" && ["github.com", "api.github.com"].includes(fields[++i]?.toLowerCase());
		} else if (field === "login" || field === "password" || field === "account") {
			const value = fields[++i];
			if (!github) continue;
			if (!githubTokenPattern.test(value ?? "")) continue;
			if (field === "password") return value;
			if (field === "login") loginToken = value;
		}
	}
	return loginToken;
}

async function netrcToken(signal: AbortSignal): Promise<string | undefined> {
	const filename = process.env.NETRC
		? expandTildePath(process.env.NETRC)
		: join(homedir(), process.platform === "win32" ? "_netrc" : ".netrc");
	try {
		return readNetrcToken(await readFile(filename, { encoding: "utf8", signal }));
	} catch {
		signal.throwIfAborted();
		return undefined;
	}
}

/** One place a GitHub.com user token can come from, in the order it is preferred. */
export type GitHubTokenReader = () => Promise<string | undefined> | string | undefined;

/**
 * Ordered token sources for a GitHub.com user credential: the `gh` login, a
 * previously stored Copilot OAuth credential, the device sign-in (only when the
 * caller allows prompts and stdin is a terminal), the documented environment
 * variables, then `.netrc`. Callers walk the list until one candidate works;
 * `authenticateCloud` verifies each against GitHub, the Copilot completions
 * client takes the first.
 */
export function githubTokenReaders(signal: AbortSignal, options: { deviceSignIn?: boolean } = {}): GitHubTokenReader[] {
	const readers: GitHubTokenReader[] = [
		() => ghToken(signal),
		() => {
			const stored = readStoredCredential(provider);
			return stored?.type === "oauth" && !stored.enterpriseUrl ? token(stored.refresh) : undefined;
		},
	];
	if (options.deviceSignIn !== false) readers.push(() => deviceToken(signal));
	readers.push(...tokenNames.map((name) => () => token(process.env[name])), () => netrcToken(signal));
	return readers;
}

/** The first resolvable GitHub.com user token, without prompting. */
export async function firstGitHubToken(signal: AbortSignal): Promise<string | undefined> {
	for (const read of githubTokenReaders(signal, { deviceSignIn: false })) {
		signal.throwIfAborted();
		const candidate = await read();
		if (candidate) return candidate;
	}
	return undefined;
}

export async function authenticateCloud(
	options: { repo?: string; resume?: string },
	signal: AbortSignal,
): Promise<{ github: GitHubCloud; session: CloudSession; credentials?: RelayCredentials }> {
	const tried = new Set<string>();
	let lastRejection: CloudError | undefined;
	const sources = githubTokenReaders(signal);
	for (const read of sources) {
		signal.throwIfAborted();
		const candidate = await read();
		if (!candidate || tried.has(candidate)) continue;
		tried.add(candidate);
		const github = new GitHubCloud(candidate);
		try {
			if (!options.resume) return { github, session: await github.create(options.repo, signal) };
			const session = await github.resume(options.resume, signal);
			return { github, session, credentials: await github.connect(session, signal) };
		} catch (error) {
			if (!(error instanceof CloudError) || !(error.rejectedCredential || (options.resume && error.status === 404)))
				throw error;
			lastRejection = error;
		}
	}
	throw lastRejection ?? new CloudError("GitHub sign-in is required. Run gh auth login or use GitHub device sign-in.");
}
