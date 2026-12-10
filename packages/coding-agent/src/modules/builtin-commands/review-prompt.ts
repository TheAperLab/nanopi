/**
 * Review targets and prompts, ported from Codex (openai/codex, codex-rs/prompts).
 *
 * `/review` opens a separate, read-only reviewer call. The rubric is its system
 * prompt and the diff plus target instructions are its user message. Keeping
 * git resolution here makes the contract testable without a session.
 */

import { execFileSync } from "node:child_process";

export type ReviewTarget =
	| { kind: "uncommitted" }
	| { kind: "branch"; branch: string }
	| { kind: "commit"; sha: string; title?: string }
	| { kind: "custom"; instructions: string };

/** Codex's rubric, trimmed to the parts a single-message reviewer needs. */
export const REVIEW_RUBRIC = `You are a reviewer for a proposed code change made by another engineer. Apply the project's AGENTS.md and any scoped instruction files; they override these defaults where they conflict.

Flag an issue only when all hold:
1. It meaningfully affects correctness, security, performance, or maintainability.
2. It is discrete and actionable, with the affected scenario visible in the code.
3. The change introduced it; pre-existing bugs and speculative risks do not qualify.
4. The author would likely fix it once told.

Ignore style nits unless they obscure meaning or break a documented rule. Keep looking after the first finding; one comment per issue. Use \`\`\`suggestion blocks only for concrete replacement lines, preserving their exact indentation.

Title each finding "[P0..P3] Imperative title" (P0 release blocker, P1 urgent, P2 normal, P3 low) and cite a short line range that overlaps the diff. Describe the scenario and why the behavior is wrong in one short paragraph, in a matter-of-fact tone. Do not include chunks of code longer than three lines.

End with "No findings." when nothing qualifies, or a one-sentence overall verdict when it does. Review only; do not edit files.`;

/** Provider diff limits vary; this keeps a review prompt in a predictable range. */
export const MAX_DIFF_CHARS = 60_000;

const UNCOMMITTED_PROMPT =
	"Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings.";

const BASE_BRANCH_PROMPT = (branch: string, mergeBase: string): string =>
	`Review the code changes against the base branch '${branch}'. The merge base is ${mergeBase}. The diff below is \`git diff ${mergeBase}\`. Provide prioritized, actionable findings.`;

const BASE_BRANCH_BACKUP_PROMPT = (branch: string): string =>
	`Review the code changes against the base branch '${branch}'. Find the merge base between the current branch and ${branch}'s upstream (for example \`git merge-base HEAD "$(git rev-parse --abbrev-ref "${branch}@{upstream}")"\`), then diff against that SHA. Provide prioritized, actionable findings.`;

const COMMIT_PROMPT = (sha: string, title?: string): string =>
	title
		? `Review the code changes introduced by commit ${sha} ("${title}"). Provide prioritized, actionable findings.`
		: `Review the code changes introduced by commit ${sha}. Provide prioritized, actionable findings.`;

/** One-line label for the transcript row. */
export function reviewLabel(target: ReviewTarget): string {
	switch (target.kind) {
		case "uncommitted":
			return "current changes";
		case "branch":
			return `changes against '${target.branch}'`;
		case "commit":
			return `commit ${target.sha.slice(0, 7)}${target.title ? `: ${target.title}` : ""}`;
		case "custom":
			return target.instructions.trim();
	}
}

/** Prompt describing the target; git lookups happen in `reviewDiffArgs`. */
function targetPrompt(target: ReviewTarget, cwd: string): string {
	switch (target.kind) {
		case "uncommitted":
			return UNCOMMITTED_PROMPT;
		case "branch": {
			const base = mergeBase(cwd, target.branch);
			return base ? BASE_BRANCH_PROMPT(target.branch, base) : BASE_BRANCH_BACKUP_PROMPT(target.branch);
		}
		case "commit":
			return COMMIT_PROMPT(target.sha, target.title);
		case "custom":
			return target.instructions.trim();
	}
}

/** Resolve the ref a base-branch review should actually compare against. */
function mergeBase(cwd: string, branch: string): string | undefined {
	const git = (args: string[]): string | undefined => {
		try {
			return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		} catch {
			return undefined;
		}
	};
	const head = git(["rev-parse", "HEAD"]);
	let comparison = git(["rev-parse", "--verify", branch]);
	// Codex prefers the upstream when the remote branch is ahead: the diff that
	// matters is what merging would bring in, not the local snapshot.
	const upstream = git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branch}@{upstream}`]);
	if (upstream) {
		const counts = git(["rev-list", "--left-right", "--count", `${branch}...${upstream}`]);
		const ahead = Number(counts?.split(/\s+/)[1] ?? 0);
		if (ahead > 0) comparison = git(["rev-parse", "--verify", upstream]) ?? comparison;
	}
	if (!head || !comparison) return undefined;
	return git(["merge-base", head, comparison]);
}

/** Git arguments for the review diff; `untracked` needs a second command. */
function diffArgs(target: ReviewTarget, cwd: string): { args: string[]; label: string } | undefined {
	switch (target.kind) {
		case "uncommitted":
			return { args: ["diff", "HEAD"], label: "staged and unstaged changes" };
		case "branch": {
			const base = mergeBase(cwd, target.branch);
			return base ? { args: ["diff", base], label: `changes against ${target.branch}` } : undefined;
		}
		case "commit":
			return { args: ["show", "--format=fuller", target.sha], label: `commit ${target.sha.slice(0, 7)}` };
		case "custom":
			return { args: ["diff", "HEAD"], label: "current code changes" };
	}
}

/** Assemble the reviewer's user message, or undefined when there is nothing to review. */
export function collectReviewDiff(cwd: string, target: ReviewTarget): string | undefined {
	const chosen = diffArgs(target, cwd);
	if (!chosen) return undefined;
	const run = (args: string[], allowDiff = false): string => {
		try {
			return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		} catch (error) {
			// `git diff --no-index` exits 1 when files differ; its stdout is the diff.
			if (allowDiff && error && typeof error === "object" && "stdout" in error) {
				return String((error as { stdout: unknown }).stdout ?? "");
			}
			return "";
		}
	};
	try {
		let diff = run(chosen.args).trim();
		let untracked = "";
		if (target.kind === "uncommitted" || target.kind === "custom") {
			const paths = run(["ls-files", "--others", "--exclude-standard"]).trim().split("\n").filter(Boolean);
			for (const path of paths) {
				untracked += run(["diff", "--no-index", "--", "/dev/null", path], true);
			}
		}
		diff = `${diff}\n${untracked}`.trim();
		if (!diff) return undefined;
		if (diff.length > MAX_DIFF_CHARS) {
			const head = diff.slice(0, Math.floor(MAX_DIFF_CHARS * 0.6));
			const tail = diff.slice(-Math.floor(MAX_DIFF_CHARS * 0.4));
			diff = `${head}\n…(diff clipped)…\n${tail}`;
		}
		return `<review-target>\n${targetPrompt(target, cwd)}\n</review-target>\n\n<diff label="${chosen.label}">\n${diff}\n</diff>`;
	} catch {
		return undefined;
	}
}

/** Recent commits for the picker. Returns [] outside a git repository. */
export function recentCommits(cwd: string, limit = 100): Array<{ sha: string; title: string }> {
	try {
		const output = execFileSync("git", ["log", `--max-count=${limit}`, "--pretty=format:%H%x1f%s"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (!output) return [];
		return output.split("\n").map((line) => {
			const [sha, title] = line.split("\x1f");
			return { sha: sha ?? "", title: title ?? "" };
		});
	} catch {
		return [];
	}
}

/** Local branches for the base-branch picker. Returns [] outside a git repository. */
export function localBranches(cwd: string): string[] {
	try {
		return execFileSync("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads/"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		})
			.trim()
			.split("\n")
			.filter(Boolean);
	} catch {
		return [];
	}
}
