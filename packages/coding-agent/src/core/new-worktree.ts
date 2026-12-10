import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";

/**
 * Result of creating a linked worktree for `/newtree`.
 *
 * The directory and branch are returned so the caller can report where the new
 * session lives. A failure leaves no worktree or branch behind.
 */
export interface NewWorktree {
	path: string;
	branch: string;
}

/**
 * Run `git` in `cwd`, returning trimmed stdout or throwing with its stderr.
 */
function git(cwd: string, args: string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`);
	}
	return (result.stdout ?? "").trim();
}

/**
 * Create a detached-at-HEAD worktree beside the repository for a new session.
 *
 * The path is derived, never taken from user input: a name of our own avoids
 * colliding with a directory or branch the user already has. `git worktree add`
 * rejects an occupied path or branch, so we retry with a fresh short id instead
 * of guessing. No new branch is created — the worktree stays on a detached HEAD,
 * and the user decides whether to branch when they commit.
 */
export function createNewSessionWorktree(cwd: string): NewWorktree {
	const top = git(cwd, ["rev-parse", "--show-toplevel"]);
	for (let attempt = 0; attempt < 5; attempt++) {
		const id = randomUUID().slice(0, 8);
		const path = resolve(join(top, "..", `.${basename(top)}-new-${id}`));
		if (existsSync(path)) continue;
		git(top, ["worktree", "add", "--detach", path, "HEAD"]);
		return { path, branch: "detached HEAD" };
	}
	throw new Error("could not find a free directory for a new worktree");
}
