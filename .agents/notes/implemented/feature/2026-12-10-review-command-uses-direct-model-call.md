# Agent Note: `/review` uses a direct model call, not the subagent tool

Status: implemented

## Problem

Issue #1048 asked for a Codex-style `/review` command. Codex opened a preset picker (base branch, uncommitted changes, commit, custom instructions) and ran a separate reviewer conversation with its own rubric. nanopi's command layer has no second conversation mode; its closest primitive is the `subagent` tool, which runs a child session with a tool allowlist.

The reviewer must not mutate the tree, and its findings must not become instructions for the next turn. A child that gets `bash` can still write through shell redirection; a report appended as an ordinary user message would be treated as a new instruction by the next request.

## Decision

`/review` is registered as a built-in command in `packages/coding-agent/src/modules/builtin-commands/review.ts`. A bare invocation opens a TUI target picker matching Codex's presets; inline arguments are custom review instructions. Git resolution, diff collection, and prompt construction live in `review-prompt.ts` and follow Codex's `review_request.rs` and `rubric.md`: a base-branch review compares against the branch's upstream merge base, a commit review uses `git show`, and uncommitted review combines `git diff HEAD` with `git ls-files --others` content.

The reviewer is a single `modelRegistry.complete()` call with the Codex-derived rubric as system prompt and the diff plus target prompt as the only user message. It has no tools at all, so read-only is a property of the call rather than a tool allowlist. The report is appended as a `review-complete` custom message whose codec projects to nothing, keeping it in the transcript but out of every later request.

`git diff --no-index` exits 1 when files differ; `collectReviewDiff` accepts stdout from that specific failure so untracked files are not silently dropped.

## Alternatives considered

- **Delegate to `pi-subagent-mini`.** Codex uses a reviewer thread and the subagent tool already spawns isolated children. But `ModuleCommandContext` has no `executeTool`, so driving it from a command requires adding a new public action or registering a hidden tool and a one-shot turn. Passing `bash` to a child also makes "read-only" a convention instead of a guarantee. A direct model call is the smallest surface that satisfies the same contract.
- **Append the report as a user message.** That is how a normal subagent report reaches the model, but a review's findings would then steer the next turn even if the user never asked for a fix. The custom type with a no-op codec keeps the report visible without making it context.
- **Send the working tree text instead of a git diff.** That would include unchanged files and force the reviewer to find the change among noise. A diff bounds the review to the introduced change, which is also what Codex's target prompts do.
- **Let the model run git itself.** Giving the reviewer `bash`/`read` would handle large or unusual repositories, but it also lets the reviewer edit files and requires a tool loop for what is already a single deterministic command in the host.

## Consequences

- The reviewer shares the selected model and provider credentials with the main session; there is no separate `review_model` setting.
- Review output quality depends on the diff fitting in the model's context. `MAX_DIFF_CHARS` clips very large diffs from both ends and marks the gap.
- The command is registered through `builtin-commands`, so a build that disables `module/builtin-commands` loses `/review` along with the other built-ins. It does not depend on the `pi-subagent-mini` module.
- Built-in commands take precedence over prompt templates. A `~/.nanopi/agent/prompts/review.md` template can no longer own `/review`; `packages/coding-agent/docs/prompt-templates.md` uses `review-staged.md` as its example and states the shadowing rule. See [the report renderer fix](../../implemented/bug-fix/2026-12-10-review-report-string-content.md) for the custom-message content shape.
- Coverage: `packages/coding-agent/test/review-command.test.ts` exercises target diffs (staged/unstaged/untracked, branch merge base, commit, empty, clipped), command registration, the direct model call, the context-free report codec, and the renderer with a string-content report.
