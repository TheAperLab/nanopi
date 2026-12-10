import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createNewSessionWorktree } from "../src/core/new-worktree.ts";

function git(cwd: string, args: string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
	return (result.stdout ?? "").trim();
}

function createRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "nanopi-newtree-"));
	git(dir, ["init", "-q"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	git(dir, ["config", "commit.gpgsign", "false"]);
	writeFileSync(join(dir, "AGENTS.md"), "# repo\n");
	git(dir, ["add", "AGENTS.md"]);
	git(dir, ["commit", "-qm", "init"]);
	return dir;
}

describe("createNewSessionWorktree", () => {
	const cleanups: string[] = [];
	afterEach(() => {
		for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("creates a detached worktree beside the repo with a unique path", () => {
		const repo = createRepo();
		cleanups.push(repo);
		const first = createNewSessionWorktree(repo);
		const second = createNewSessionWorktree(repo);
		cleanups.push(first.path, second.path);

		expect(dirname(first.path)).toBe(dirname(repo));
		expect(basename(first.path)).toMatch(new RegExp(`^\\.${basename(repo)}-new-[0-9a-f]{8}$`));
		expect(first.path).not.toBe(second.path);
		expect(git(first.path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
		expect(readFileSync(join(first.path, "AGENTS.md"), "utf8")).toBe("# repo\n");
		expect(git(repo, ["worktree", "list"])).toContain(first.path);
		expect(git(repo, ["worktree", "list"])).toContain(second.path);
	});

	it("throws without leaving a worktree when the cwd is not a git repo", () => {
		const dir = mkdtempSync(join(tmpdir(), "nanopi-newtree-no-git-"));
		cleanups.push(dir);
		expect(() => createNewSessionWorktree(dir)).toThrow(/not a git repository/);
		expect(existsSync(dir)).toBe(true);
	});
});
