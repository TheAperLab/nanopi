/**
 * Built-in `/review` command, modeled on Codex's review mode.
 *
 * Codex opens a preset picker (base branch, uncommitted changes, a commit, or
 * custom instructions), then runs a separate reviewer conversation with a
 * defect-first rubric. nanopi's command layer has no second conversation mode,
 * but it can call the current model directly, the same way `/btw` does. That is
 * a better fit here than the `subagent` tool: the reviewer gets one message
 * with the diff and the rubric, has no tools at all, and cannot change the tree.
 *
 * The report is appended as a `review-complete` message. Its codec projects to
 * nothing, so the findings stay in the transcript but never become instructions
 * for the next turn.
 */

import type { AgentMessage } from "@nanopi/pi-agent-core";
import { Markdown } from "@nanopi/pi-tui";
import type { ModuleApi, ModuleCommandContext } from "../../core/modules/types.ts";
import { getMarkdownTheme } from "../../modes/interactive/theme/theme.ts";
import {
	collectReviewDiff,
	localBranches,
	REVIEW_RUBRIC,
	type ReviewTarget,
	recentCommits,
	reviewLabel,
} from "./review-prompt.ts";

const COMMAND = "review";
const MESSAGE_TYPE = "review-complete";
const DESCRIPTION = "Read-only reviewer for defects (no edits; branch, uncommitted, commit, custom)";

/** Text blocks of a model response; tool calls carry no review findings. */
function textOf(message: AgentMessage): string {
	if (!("content" in message)) return "";
	if (typeof message.content === "string") return message.content.trim();
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter(
			(block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string",
		)
		.map((block) => block.text)
		.join("\n")
		.trim();
}

export function registerReview(pi: ModuleApi): void {
	pi.registerMessageType({ kind: "custom", customType: MESSAGE_TYPE, toLlm: () => [] });
	pi.registerMessageRenderer<{ target?: unknown }>(MESSAGE_TYPE, (message, _options, theme) => {
		const body = textOf(message as unknown as AgentMessage);
		if (!body) return undefined;
		const target = typeof message.details?.target === "string" ? message.details.target : "changes";
		return new Markdown(`**review · ${target}**\n\n${body}`, 0, 0, getMarkdownTheme(), {
			color: (text: string) => theme.fg("customMessageText", text),
		});
	});

	pi.registerCommand(COMMAND, {
		description: DESCRIPTION,
		handler: async (args, ctx) => {
			try {
				const target = await chooseTarget(args.trim(), ctx);
				if (target) await startReview(pi, ctx, target);
			} catch (error) {
				ctx.ui.notify(`Review failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
			}
		},
	});
}

/** Bare `/review` opens Codex's preset picker; inline args are custom instructions. */
async function chooseTarget(args: string, ctx: ModuleCommandContext): Promise<ReviewTarget | undefined> {
	if (args.length > 0) return { kind: "custom", instructions: args };
	// Dialogs do not exist in print/RPC mode; fall back to the most common target.
	if (!ctx.hasUI) return { kind: "uncommitted" };
	const preset = await ctx.ui.select("Select a review target", [
		"Review against a base branch",
		"Review uncommitted changes",
		"Review a commit",
		"Custom review instructions",
	]);
	if (!preset) return undefined;
	if (preset.includes("uncommitted")) return { kind: "uncommitted" };
	if (preset.includes("base branch")) {
		const branches = await localBranches(ctx.cwd, ctx.remoteHost);
		if (branches.length === 0) {
			ctx.ui.notify("No local branches found to review against.", "warning");
			return undefined;
		}
		const branch = await ctx.ui.select("Select a base branch", branches);
		return branch ? { kind: "branch", branch } : undefined;
	}
	if (preset.includes("commit")) {
		const commits = await recentCommits(ctx.cwd, 100, ctx.remoteHost);
		if (commits.length === 0) {
			ctx.ui.notify("No commits found to review.", "warning");
			return undefined;
		}
		const choice = await ctx.ui.select(
			"Select a commit to review",
			commits.map((commit) => `${commit.sha.slice(0, 8)}  ${commit.title}`),
		);
		if (!choice) return undefined;
		const commit = commits.find((item) => choice.startsWith(item.sha.slice(0, 8)));
		return commit ? { kind: "commit", sha: commit.sha, title: commit.title } : undefined;
	}
	const instructions = await ctx.ui.input("Custom review instructions", "What should the reviewer focus on?");
	return instructions?.trim() ? { kind: "custom", instructions: instructions.trim() } : undefined;
}

/** One reviewer call, then a transcript row that stays out of future requests. */
async function startReview(pi: ModuleApi, ctx: ModuleCommandContext, target: ReviewTarget): Promise<void> {
	const model = ctx.model;
	if (!model) {
		ctx.ui.notify("No model selected, so /review has nothing to review with.", "warning");
		return;
	}
	const label = reviewLabel(target);
	try {
		const diff = await collectReviewDiff(ctx.cwd, target, ctx.remoteHost);
		if (!diff) {
			ctx.ui.notify("No code changes found to review.", "info");
			return;
		}
		ctx.ui.setWorkingMessage(`review: ${label}`);
		const response = await ctx.modelRegistry.complete(model, {
			systemPrompt: REVIEW_RUBRIC,
			messages: [{ role: "user", content: [{ type: "text", text: diff }], timestamp: Date.now() }],
		});
		if (response.stopReason === "error") {
			ctx.ui.notify(`Review failed: ${response.errorMessage ?? "unknown error"}`, "warning");
			return;
		}
		const report = textOf(response);
		if (!report) {
			ctx.ui.notify("Review returned nothing readable.", "warning");
			return;
		}
		// No triggerTurn: the findings are a report, not a request for another turn.
		pi.sendMessage({ customType: MESSAGE_TYPE, content: report, display: true, details: { target: label } });
	} finally {
		ctx.ui.setWorkingMessage();
	}
}
