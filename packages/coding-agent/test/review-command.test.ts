import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@nanopi/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { RemoteCommandOutputLimitError } from "../src/cloud/remote-host/host.ts";
import type { ModuleApi, ModuleCommandContext } from "../src/core/modules/types.ts";
import { ShellTimeoutError } from "../src/core/tools/bash.ts";
import { initTheme } from "../src/index.ts";
import { registerReview } from "../src/modules/builtin-commands/review.ts";
import {
	collectReviewDiff,
	localBranches,
	MAX_DIFF_CHARS,
	REVIEW_RUBRIC,
	type ReviewTarget,
	recentCommits,
	reviewLabel,
} from "../src/modules/builtin-commands/review-prompt.ts";

initTheme();

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

interface Repo {
	dir: string;
	cleanup(): void;
}

function makeRepo(initialCommit = true): Repo {
	const dir = mkdtempSync(join(tmpdir(), "nanopi-review-"));
	git(dir, ["init", "-q"]);
	if (initialCommit) {
		git(dir, ["config", "user.email", "review@example.com"]);
		git(dir, ["config", "user.name", "Reviewer"]);
		git(dir, ["config", "commit.gpgsign", "false"]);
		writeFileSync(join(dir, "app.ts"), "export const value = 1;\n");
		git(dir, ["add", "app.ts"]);
		git(dir, ["commit", "-qm", "initial"]);
	}
	return {
		dir,
		cleanup() {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

function sshWorkspace(cwd: string, localCwd: string, outputLimit = Infinity) {
	return {
		cwd,
		run: vi.fn(async (script: string, _options?: unknown, allowed: readonly number[] = [0]) => {
			const result = spawnSync("sh", ["-c", script], { cwd: localCwd, encoding: "utf8" });
			if (result.status === null || !allowed.includes(result.status)) throw new Error(result.stderr.trim());
			if (Buffer.byteLength(result.stdout) > outputLimit) throw new RemoteCommandOutputLimitError("Output limit");
			return result.stdout;
		}),
	};
}

describe("/review target diff", () => {
	it("includes staged, unstaged, and untracked changes", async () => {
		const repo = makeRepo();
		try {
			writeFileSync(join(repo.dir, "app.ts"), "export const value = 2;\n");
			git(repo.dir, ["add", "app.ts"]);
			writeFileSync(join(repo.dir, "app.ts"), "export const value = 3;\n");
			writeFileSync(join(repo.dir, "new.ts"), "export const extra = true;\n");

			const prompt = await collectReviewDiff(repo.dir, { kind: "uncommitted" });
			expect(prompt).toBeTruthy();
			expect(prompt).toContain("Review the current code changes");
			expect(prompt).toContain("-export const value = 1;");
			expect(prompt).toContain("+export const value = 3;");
			expect(prompt).toContain("new.ts");
		} finally {
			repo.cleanup();
		}
	});

	it("uses the merge base for a base-branch review", async () => {
		const repo = makeRepo();
		try {
			git(repo.dir, ["checkout", "-qb", "feature"]);
			writeFileSync(join(repo.dir, "app.ts"), "export const value = 4;\n");
			git(repo.dir, ["add", "app.ts"]);
			git(repo.dir, ["commit", "-qm", "feature change"]);
			const mergeBase = git(repo.dir, ["merge-base", "HEAD", "master"]);

			const prompt = await collectReviewDiff(repo.dir, { kind: "branch", branch: "master" });
			expect(prompt).toContain(`The merge base is ${mergeBase}`);
			expect(prompt).toContain("+export const value = 4;");
		} finally {
			repo.cleanup();
		}
	});

	it("reviews a commit by sha and title", async () => {
		const repo = makeRepo();
		try {
			writeFileSync(join(repo.dir, "app.ts"), "export const value = 5;\n");
			git(repo.dir, ["add", "app.ts"]);
			git(repo.dir, ["commit", "-qm", "bump value"]);
			const sha = git(repo.dir, ["rev-parse", "HEAD"]);
			const prompt = await collectReviewDiff(repo.dir, { kind: "commit", sha, title: "bump value" });
			expect(prompt).toContain(`commit ${sha} ("bump value")`);
			expect(prompt).toContain("+export const value = 5;");
		} finally {
			repo.cleanup();
		}
	});

	it("returns undefined when there is no diff", async () => {
		const repo = makeRepo();
		try {
			expect(await collectReviewDiff(repo.dir, { kind: "uncommitted" })).toBeUndefined();
		} finally {
			repo.cleanup();
		}
	});

	it("clips very large diffs while keeping the tail", async () => {
		const repo = makeRepo();
		try {
			const big = `export const big = "${"x".repeat(MAX_DIFF_CHARS + 500)}";\n`;
			writeFileSync(join(repo.dir, "app.ts"), big);
			const prompt = await collectReviewDiff(repo.dir, { kind: "uncommitted" });
			expect(prompt?.length).toBeLessThan(MAX_DIFF_CHARS + 2_000);
			expect(prompt).toContain("diff clipped");
		} finally {
			repo.cleanup();
		}
	});

	it("reports Git output exceeding the local buffer while reading an untracked file", async () => {
		// #89
		const repo = makeRepo();
		try {
			writeFileSync(join(repo.dir, "large.txt"), "x".repeat(2 * 1024 * 1024));
			await expect(collectReviewDiff(repo.dir, { kind: "uncommitted" })).rejects.toThrow("Git output exceeded");
		} finally {
			repo.cleanup();
		}
	});

	it.skipIf(process.platform === "win32")(
		"reviews staged, unstaged, and untracked changes before the first remote commit",
		async () => {
			// #89
			const remote = makeRepo(false);
			try {
				writeFileSync(join(remote.dir, "app.ts"), "staged change\n");
				git(remote.dir, ["add", "app.ts"]);
				writeFileSync(join(remote.dir, "app.ts"), "unstaged change\n");
				writeFileSync(join(remote.dir, "extra.ts"), "untracked change\n");
				const diff = await collectReviewDiff(tmpdir(), { kind: "uncommitted" }, sshWorkspace(remote.dir, tmpdir()));
				expect(diff).toContain("+staged change");
				expect(diff).toContain("+unstaged change");
				expect(diff).toContain("+untracked change");
			} finally {
				remote.cleanup();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"collects all untracked diffs in one SSH command and clips the combined diff",
		async () => {
			// #89
			const remote = makeRepo();
			try {
				const workspace = sshWorkspace(remote.dir, tmpdir());
				for (let index = 0; index < 100; index++) {
					const name = `file-${String(index).padStart(2, "0")} 'with spaces'\n.txt`;
					writeFileSync(join(remote.dir, name), `file ${index}\n${"x".repeat(700)}\n`);
				}
				const diff = await collectReviewDiff(tmpdir(), { kind: "uncommitted" }, workspace);
				expect(diff).toContain("+file 0\n");
				expect(diff).toContain("+file 99\n");
				expect(diff).toContain("diff clipped");
				expect(workspace.run.mock.calls.filter(([script]) => script.includes("--no-index"))).toHaveLength(1);
			} finally {
				remote.cleanup();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"splits oversized SSH review batches while preserving the diff order",
		async () => {
			// #89
			const remote = makeRepo();
			try {
				const workspace = sshWorkspace(remote.dir, tmpdir(), 1_700);
				for (let index = 0; index < 4; index++) {
					writeFileSync(join(remote.dir, `new-${index}.txt`), `${"x".repeat(600)}\n`);
				}
				const diff = await collectReviewDiff(tmpdir(), { kind: "uncommitted" }, workspace);
				expect(diff).toEqual(await collectReviewDiff(remote.dir, { kind: "uncommitted" }));
				expect(workspace.run.mock.calls.filter(([script]) => script.includes("--no-index"))).toHaveLength(3);
			} finally {
				remote.cleanup();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"splits timed-out SSH batches and stops on a single-file timeout",
		async () => {
			// PR #90
			const remote = makeRepo();
			try {
				writeFileSync(join(remote.dir, "a.txt"), "first\n");
				writeFileSync(join(remote.dir, "b.txt"), "second\n");
				const workspace = sshWorkspace(remote.dir, tmpdir());
				const run = workspace.run.getMockImplementation()!;
				const timeout = new ShellTimeoutError(30, null);
				workspace.run.mockImplementation(async (script, ...args) => {
					if (script.includes("set -- 'a.txt' 'b.txt'")) throw timeout;
					return run(script, ...args);
				});
				const target = { kind: "uncommitted" } as const;
				expect(await collectReviewDiff(tmpdir(), target, workspace)).toEqual(
					await collectReviewDiff(remote.dir, target),
				);
				expect(workspace.run.mock.calls.filter(([script]) => script.includes("--no-index"))).toHaveLength(3);

				workspace.run.mockClear().mockImplementation(async (script, ...args) => {
					if (script.includes("--no-index")) throw timeout;
					return run(script, ...args);
				});
				await expect(collectReviewDiff(tmpdir(), target, workspace)).rejects.toBe(timeout);
				expect(workspace.run.mock.calls.filter(([script]) => script.includes("--no-index"))).toHaveLength(2);
			} finally {
				remote.cleanup();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"runs diffs, branch lookup, and commit lookup in the SSH workspace",
		async () => {
			// #89
			const local = makeRepo();
			const remote = makeRepo();
			try {
				git(remote.dir, ["checkout", "-qb", "remote-branch"]);
				writeFileSync(join(local.dir, "local.ts"), "local change\n");
				writeFileSync(join(remote.dir, "remote file.ts"), "remote change\n");
				const workspace = sshWorkspace(remote.dir, local.dir);
				const diff = await collectReviewDiff(local.dir, { kind: "uncommitted" }, workspace);
				expect(diff).toContain("+remote change");
				expect(diff).not.toContain("+local change");
				expect(await localBranches(local.dir, workspace)).toContain("remote-branch");
				expect(await recentCommits(local.dir, 1, workspace)).toEqual([
					{ sha: git(remote.dir, ["rev-parse", "HEAD"]), title: "initial" },
				]);
				writeFileSync(join(remote.dir, "app.ts"), "tracked remote change\n");
				const branchDiff = await collectReviewDiff(
					local.dir,
					{ kind: "branch", branch: "remote-branch" },
					workspace,
				);
				expect(branchDiff).toContain("+tracked remote change");
				git(remote.dir, ["remote", "add", "origin", "https://example.invalid/repo"]);
				git(remote.dir, ["config", "branch.remote-branch.remote", "origin"]);
				git(remote.dir, ["config", "branch.remote-branch.merge", "refs/heads/remote-branch"]);
				git(remote.dir, ["update-ref", "refs/remotes/origin/remote-branch", "HEAD"]);
				git(remote.dir, ["update-ref", "-d", "refs/remotes/origin/remote-branch"]);
				expect(await collectReviewDiff(local.dir, { kind: "branch", branch: "remote-branch" }, workspace)).toBe(
					branchDiff,
				);
				writeFileSync(join(remote.dir, ".git", "index"), "bad-index");
				await expect(collectReviewDiff(local.dir, { kind: "uncommitted" }, workspace)).rejects.toThrow(/index/i);
			} finally {
				remote.cleanup();
				local.cleanup();
			}
		},
	);
});

describe("/review command", () => {
	it("registers a read-only reviewer that keeps its findings out of the context", async () => {
		const registrations: Array<{ name: string; options: Record<string, unknown> }> = [];
		const messageTypes: Array<Record<string, unknown>> = [];
		const sent: Array<Record<string, unknown>> = [];
		const pi = {
			registerCommand(name: string, options: Record<string, unknown>) {
				registrations.push({ name, options });
			},
			registerMessageType(options: Record<string, unknown>) {
				messageTypes.push(options);
			},
			registerMessageRenderer() {},
			sendMessage(message: Record<string, unknown>) {
				sent.push(message);
			},
		} as unknown as ModuleApi;
		registerReview(pi);
		expect(registrations.map((r) => r.name)).toEqual(["review"]);
		expect(messageTypes).toEqual([{ kind: "custom", customType: "review-complete", toLlm: expect.any(Function) }]);
		expect((messageTypes[0].toLlm as () => unknown[])()).toEqual([]);

		const repo = makeRepo();
		try {
			writeFileSync(join(repo.dir, "app.ts"), "export const value = 9;\n");
			const ctx = {
				cwd: repo.dir,
				hasUI: false,
				model: { provider: "faux", id: "faux" },
				modelRegistry: {
					complete: vi.fn(async () => fauxAssistantMessage("[P2] Off by one\n\nThe value changed.")),
				},
				ui: { notify: vi.fn(), setWorkingMessage: vi.fn() },
			} as unknown as ModuleCommandContext;
			const handler = registrations[0].options.handler as (args: string, ctx: ModuleCommandContext) => Promise<void>;
			await handler("check the value change", ctx);

			expect(ctx.modelRegistry.complete).toHaveBeenCalledTimes(1);
			const calls = (
				ctx.modelRegistry.complete as unknown as { mock: { calls: Array<[unknown, Record<string, unknown>]> } }
			).mock.calls;
			const context = calls[0][1];
			expect(context.systemPrompt).toBe(REVIEW_RUBRIC);
			const messages = context.messages as Array<{ content: Array<{ text?: string }> }>;
			expect(messages[0].content[0].text).toContain("check the value change");
			expect(sent).toHaveLength(1);
			expect(sent[0].content).toContain("[P2] Off by one");
			expect(sent[0].customType).toBe("review-complete");
		} finally {
			repo.cleanup();
		}
	});

	it("renders a string-content report from the custom renderer", () => {
		let renderer: ((message: Record<string, unknown>, options: unknown, theme: unknown) => unknown) | undefined;
		const pi = {
			registerCommand() {},
			registerMessageType() {},
			registerMessageRenderer(_type: string, fn: typeof renderer) {
				renderer = fn;
			},
			sendMessage() {},
		} as unknown as ModuleApi;
		registerReview(pi);
		expect(renderer).toBeTypeOf("function");

		const theme = { fg: (_color: string, text: string) => text } as never;
		const message = {
			customType: "review-complete",
			content: "[P2] Off by one\n\nThe value changed.",
			display: true,
			details: { target: "check the value change" },
			timestamp: Date.now(),
		};
		const component = renderer!(message, { expanded: false, outputPad: 0 }, theme);
		expect(component).toBeDefined();
		const lines = (component as { render(width: number): string[] }).render(80);
		expect(lines.join("\n")).toContain("[P2] Off by one");
		expect(lines.join("\n")).toContain("check the value change");
	});

	it("labels custom instructions", () => {
		const target: ReviewTarget = { kind: "custom", instructions: "  focus on races  " };
		expect(reviewLabel(target)).toBe("focus on races");
	});
});
