import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseGitUrl } from "../utils/git.ts";

const run = promisify(execFile);

export function isGitHubRepository(repo: string): boolean {
	return /^[a-z\d][a-z\d-]*\/(?!\.{1,2}$)[a-z\d_.-]+$/iu.test(repo);
}

export function githubRepositoryFromRemote(url: string): string | undefined {
	const source = parseGitUrl(`git:${url}`);
	const repo = source?.path.replace(/\/$/u, "");
	return source?.host.toLowerCase() === "github.com" && repo && isGitHubRepository(repo) ? repo : undefined;
}

export async function detectGitHubRepository(cwd: string, signal: AbortSignal): Promise<string | undefined> {
	const git = async (...args: string[]): Promise<string> => {
		try {
			const { stdout } = await run("git", args, {
				cwd,
				signal,
				encoding: "utf8",
				timeout: 3000,
				maxBuffer: 65_536,
				windowsHide: true,
			});
			return stdout.trim();
		} catch {
			signal.throwIfAborted();
			return "";
		}
	};
	const remotes = (await git("remote"))
		.split("\n")
		.map((name) => name.trim())
		.filter(Boolean);
	if (remotes.length === 0) return undefined;
	let remote = remotes.length === 1 ? remotes[0] : undefined;
	if (!remote) {
		const branch = await git("symbolic-ref", "--quiet", "--short", "HEAD");
		const trackedRemote = branch ? await git("config", "--get", `branch.${branch}.remote`) : "";
		remote = remotes.includes(trackedRemote) ? trackedRemote : remotes.find((name) => name === "origin");
	}
	return remote ? githubRepositoryFromRemote(await git("remote", "get-url", "--", remote)) : undefined;
}
