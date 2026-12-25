/**
 * Review targets and prompts, ported from Codex (openai/codex, codex-rs/prompts).
 *
 * `/review` opens a separate, read-only reviewer call. The rubric is its system
 * prompt and the diff plus target instructions are its user message. Keeping
 * git resolution here makes the contract testable without a session.
 */

import { execFileSync } from "node:child_process";
import { quoteRemoteArgument, RemoteCommandOutputLimitError, type RemoteHost } from "../../cloud/remote-host/host.ts";
import { ShellTimeoutError } from "../../core/tools/bash.ts";

type ReviewWorkspace = Pick<RemoteHost, "cwd" | "run">;
type ReviewGit = (args: string[], allowed?: readonly number[]) => Promise<string>;

function reviewGit(cwd: string, remote?: ReviewWorkspace): ReviewGit {
	return async (args, allowed = [0]) => {
		if (remote) {
			const command = ["git", ...args].map(quoteRemoteArgument).join(" ");
			return remote.run(`cd -- ${quoteRemoteArgument(remote.cwd)} && ${command}`, {}, allowed);
		}
		try {
			return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		} catch (error) {
			if (error && typeof error === "object" && "code" in error && error.code === "ENOBUFS") {
				throw new Error("Git output exceeded the review buffer limit.", { cause: error });
			}
			// git diff --no-index exits 1 when it has a diff.
			return error &&
				typeof error === "object" &&
				"status" in error &&
				typeof error.status === "number" &&
				allowed.includes(error.status) &&
				"stdout" in error
				? String(error.stdout ?? "")
				: "";
		}
	};
}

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
function targetPrompt(target: ReviewTarget, base: string | undefined): string {
	switch (target.kind) {
		case "uncommitted":
			return UNCOMMITTED_PROMPT;
		case "branch": {
			return base ? BASE_BRANCH_PROMPT(target.branch, base) : BASE_BRANCH_BACKUP_PROMPT(target.branch);
		}
		case "commit":
			return COMMIT_PROMPT(target.sha, target.title);
		case "custom":
			return target.instructions.trim();
	}
}

async function resolveRevision(git: ReviewGit, revision: string): Promise<string> {
	return (await git(["rev-parse", "--verify", "--quiet", "--end-of-options", revision], [0, 1])).trim();
}

/** Resolve the ref a base-branch review should actually compare against. */
async function mergeBase(git: ReviewGit, branch: string): Promise<string | undefined> {
	const head = await resolveRevision(git, "HEAD");
	let comparison = await resolveRevision(git, branch);
	if (!head || !comparison) return undefined;
	// Codex prefers the upstream when the remote branch is ahead: the diff that
	// matters is what merging would bring in, not the local snapshot.
	const upstream = (await git(["for-each-ref", "--format=%(upstream)", "--", `refs/heads/${branch}`])).trim();
	const upstreamRevision = upstream ? await resolveRevision(git, upstream) : "";
	if (upstreamRevision) {
		const counts = (await git(["rev-list", "--left-right", "--count", `${comparison}...${upstreamRevision}`])).trim();
		const ahead = Number(counts.split(/\s+/)[1] ?? 0);
		if (ahead > 0) comparison = upstreamRevision;
	}
	return (await git(["merge-base", head, comparison], [0, 1])).trim() || undefined;
}

/** Git arguments for the tracked portion of the review diff. */
function diffArgs(target: ReviewTarget, base: string | undefined): { args: string[]; label: string } | undefined {
	switch (target.kind) {
		case "uncommitted":
			return { args: ["diff", "HEAD"], label: "staged and unstaged changes" };
		case "branch": {
			return base ? { args: ["diff", base], label: `changes against ${target.branch}` } : undefined;
		}
		case "commit":
			return { args: ["show", "--format=fuller", target.sha], label: `commit ${target.sha.slice(0, 7)}` };
		case "custom":
			return { args: ["diff", "HEAD"], label: "current code changes" };
	}
}

async function collectRemoteUntrackedDiff(remote: ReviewWorkspace, paths: string[]): Promise<string> {
	const cwd = quoteRemoteArgument(remote.cwd);
	const runBatch = async (quotedPaths: string[]): Promise<string> => {
		try {
			return await remote.run(`cd -- ${cwd} || exit 1
set -- ${quotedPaths.join(" ")}
for file do
	printf '\\n'
	git diff --no-index -- /dev/null "$file" || {
		status=$?
		[ "$status" = 1 ] || exit "$status"
	}
done`);
		} catch (error) {
			if (
				quotedPaths.length === 1 ||
				!(error instanceof RemoteCommandOutputLimitError || error instanceof ShellTimeoutError)
			) {
				throw error;
			}
			const middle = Math.floor(quotedPaths.length / 2);
			return (await runBatch(quotedPaths.slice(0, middle))) + (await runBatch(quotedPaths.slice(middle)));
		}
	};
	let diff = "";
	let quotedPaths: string[] = [];
	let bytes = 0;
	for (const path of paths) {
		const quotedPath = quoteRemoteArgument(path);
		const size = Buffer.byteLength(quotedPath) + 1;
		// Bound both the number of git invocations and the SSH command argument size.
		if (quotedPaths.length >= 128 || (quotedPaths.length > 0 && bytes + size > 32 * 1024)) {
			diff += await runBatch(quotedPaths);
			quotedPaths = [];
			bytes = 0;
		}
		quotedPaths.push(quotedPath);
		bytes += size;
	}
	if (quotedPaths.length > 0) diff += await runBatch(quotedPaths);
	return diff;
}

/** Assemble the reviewer's user message, or undefined when there is nothing to review. */
export async function collectReviewDiff(
	cwd: string,
	target: ReviewTarget,
	remote?: ReviewWorkspace,
): Promise<string | undefined> {
	const git = reviewGit(cwd, remote);
	const base = target.kind === "branch" ? await mergeBase(git, target.branch) : undefined;
	const chosen = diffArgs(target, base);
	if (!chosen) return undefined;
	const workingTree = target.kind === "uncommitted" || target.kind === "custom";
	const unborn =
		workingTree &&
		!(await resolveRevision(git, "HEAD")) &&
		Boolean((await git(["symbolic-ref", "--quiet", "HEAD"], [0, 1])).trim());
	let diff = unborn ? `${await git(["diff", "--cached"])}\n${await git(["diff"])}` : await git(chosen.args);
	if (workingTree) {
		const paths = (await git(["ls-files", "-z", "--others", "--exclude-standard"])).split("\0").filter(Boolean);
		if (remote) {
			diff += await collectRemoteUntrackedDiff(remote, paths);
		} else {
			for (const path of paths) {
				diff += `\n${await git(["diff", "--no-index", "--", "/dev/null", path], [0, 1])}`;
			}
		}
	}
	diff = diff.trim();
	if (!diff) return undefined;
	if (diff.length > MAX_DIFF_CHARS) {
		const head = diff.slice(0, Math.floor(MAX_DIFF_CHARS * 0.6));
		const tail = diff.slice(-Math.floor(MAX_DIFF_CHARS * 0.4));
		diff = `${head}\n…(diff clipped)…\n${tail}`;
	}
	return `<review-target>\n${targetPrompt(target, base)}\n</review-target>\n\n<diff label="${chosen.label}">\n${diff}\n</diff>`;
}

/** Recent commits for the picker. */
export async function recentCommits(
	cwd: string,
	limit = 100,
	remote?: ReviewWorkspace,
): Promise<Array<{ sha: string; title: string }>> {
	const output = (await reviewGit(cwd, remote)(["log", `--max-count=${limit}`, "--pretty=format:%H%x1f%s"])).trim();
	return output
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [sha, title] = line.split("\x1f");
			return { sha: sha ?? "", title: title ?? "" };
		});
}

/** Local branches for the base-branch picker. Returns [] outside a git repository. */
export async function localBranches(cwd: string, remote?: ReviewWorkspace): Promise<string[]> {
	return (await reviewGit(cwd, remote)(["for-each-ref", "--format=%(refname:short)", "refs/heads/"]))
		.trim()
		.split("\n")
		.filter(Boolean);
}
