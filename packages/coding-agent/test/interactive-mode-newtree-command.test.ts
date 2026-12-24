import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { builtinSlashCommands } from "../src/core/slash-commands.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

type NewTreeCommandContext = {
	runtimeHost: { cwd: string };
	session: { remoteHost?: { host: string } };
	startNewSession: (options?: { cwdOverride?: string; fatalOnError?: boolean }) => Promise<boolean>;
	showStatus: (message: string) => void;
	showError: (message: string) => void;
};

type InteractiveModePrototype = {
	handleNewTreeCommand(this: NewTreeCommandContext): Promise<void>;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrototype;

function git(cwd: string, args: string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
	return (result.stdout ?? "").trim();
}

function createRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "nanopi-newtree-command-"));
	git(dir, ["init", "-q"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	git(dir, ["config", "commit.gpgsign", "false"]);
	writeFileSync(join(dir, "README.md"), "# repo\n");
	git(dir, ["add", "README.md"]);
	git(dir, ["commit", "-qm", "init"]);
	return dir;
}

describe("InteractiveMode /newtree", () => {
	const cleanups: string[] = [];
	afterEach(() => {
		for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("is registered in the built-in command list", () => {
		expect(builtinSlashCommands().map((command) => command.name)).toContain("newtree");
	});

	it("rejects SSH workspaces before creating a local worktree", async () => {
		// #89
		const repo = createRepo();
		cleanups.push(repo);
		const before = git(repo, ["worktree", "list", "--porcelain"]);
		const context: NewTreeCommandContext = {
			runtimeHost: { cwd: repo },
			session: { remoteHost: { host: "fixture" } },
			startNewSession: vi.fn(async () => true),
			showStatus: vi.fn(),
			showError: vi.fn(),
		};

		await interactiveModePrototype.handleNewTreeCommand.call(context);

		expect(context.showError).toHaveBeenCalledWith("/newtree is unavailable in SSH workspaces.");
		expect(context.startNewSession).not.toHaveBeenCalled();
		expect(git(repo, ["worktree", "list", "--porcelain"])).toBe(before);
	});

	it("starts the new session in a worktree beside the repository", async () => {
		const repo = createRepo();
		cleanups.push(repo);
		const startNewSession = vi.fn(async (_options?: { cwdOverride?: string; fatalOnError?: boolean }) => true);
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: NewTreeCommandContext = {
			runtimeHost: { cwd: repo },
			session: {},
			startNewSession,
			showStatus,
			showError,
		};

		await interactiveModePrototype.handleNewTreeCommand.call(context);

		expect(startNewSession).toHaveBeenCalledTimes(1);
		expect(startNewSession).toHaveBeenCalledWith({ cwdOverride: expect.any(String), fatalOnError: false });
		const worktree = (startNewSession.mock.calls[0]![0] as { cwdOverride?: string }).cwdOverride!;
		cleanups.push(worktree);
		expect(dirname(worktree)).toBe(dirname(repo));
		expect(basename(worktree)).toMatch(new RegExp(`^\\.${basename(repo)}-new-[0-9a-f]{8}$`));
		expect(git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
		expect(showStatus).toHaveBeenCalledWith(`New session in ${worktree} (detached HEAD)`);
		expect(showError).not.toHaveBeenCalled();
		git(repo, ["worktree", "remove", "--force", worktree]);
	});

	it("reports a worktree creation failure without starting a session", async () => {
		const startNewSession = vi.fn(async (_options?: { cwdOverride?: string; fatalOnError?: boolean }) => true);
		const showError = vi.fn();
		const context: NewTreeCommandContext = {
			runtimeHost: { cwd: mkdtempSync(join(tmpdir(), "nanopi-newtree-not-git-")) },
			session: {},
			startNewSession,
			showStatus: vi.fn(),
			showError,
		};
		cleanups.push(context.runtimeHost.cwd);

		await interactiveModePrototype.handleNewTreeCommand.call(context);

		expect(startNewSession).not.toHaveBeenCalled();
		expect(showError).toHaveBeenCalledWith(expect.stringContaining("Failed to create worktree:"));
	});

	it("reports session switch failures with the worktree path", async () => {
		const repo = createRepo();
		cleanups.push(repo);
		const startNewSession = vi.fn(async (_options?: { cwdOverride?: string; fatalOnError?: boolean }) => {
			throw new Error("runtime offline");
		});
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: NewTreeCommandContext = {
			runtimeHost: { cwd: repo },
			session: {},
			startNewSession,
			showStatus,
			showError,
		};

		await interactiveModePrototype.handleNewTreeCommand.call(context);

		const worktree = (startNewSession.mock.calls[0]![0] as { cwdOverride?: string }).cwdOverride!;
		cleanups.push(worktree);
		expect(startNewSession).toHaveBeenCalledWith({ cwdOverride: worktree, fatalOnError: false });
		expect(showError).toHaveBeenCalledWith(`New worktree is at ${worktree}; session switch failed: runtime offline`);
		expect(showStatus).not.toHaveBeenCalled();
		expect(git(repo, ["worktree", "list"])).toContain(worktree);
		git(repo, ["worktree", "remove", "--force", worktree]);
	});

	it("leaves the worktree in place when the session start is cancelled", async () => {
		const repo = createRepo();
		cleanups.push(repo);
		const startNewSession = vi.fn(async (_options?: { cwdOverride?: string; fatalOnError?: boolean }) => false);
		const showStatus = vi.fn();
		const context: NewTreeCommandContext = {
			runtimeHost: { cwd: repo },
			session: {},
			startNewSession,
			showStatus,
			showError: vi.fn(),
		};

		await interactiveModePrototype.handleNewTreeCommand.call(context);

		const worktree = (startNewSession.mock.calls[0]![0] as { cwdOverride?: string }).cwdOverride!;
		cleanups.push(worktree);
		expect(git(repo, ["worktree", "list"])).toContain(worktree);
		expect(showStatus).not.toHaveBeenCalled();
		git(repo, ["worktree", "remove", "--force", worktree]);
	});
});
