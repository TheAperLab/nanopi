# Development Rules

## Conversational Style

- Keep answers short and concise
- No emojis in commits, issues, PR comments, or code
- No fluff or cheerful filler text (e.g., "Thanks @user" not "Thanks so much @user!")
- Technical prose only, be direct
- Use concise, clear, simple language. Define unavoidable jargon before using it.
- Explain non-trivial designs and problems as: problem, concrete example or short trace, then solution. State why the solution is necessary and distinguish it from optional complexity.
- Prefer concrete behavior and small illustrations over abstract summaries, dense terminology, or unexplained lists of changes.
- When the user asks a question, answer it first before making edits or running implementation commands.
- When responding to user feedback or an analysis, explicitly say whether you agree or disagree before saying what you changed.

## Code Quality

- Read files in full before wide-ranging changes, before editing files you have not fully inspected, and when asked to investigate or audit. Do not rely on search snippets for broad changes.
- No `any` unless absolutely necessary.
- Inline single-line helpers that have only one call site.
- A comment that argues a workaround is acceptable means the design is wrong: find the simpler approach instead of a longer justification. Comments may explain why the simple approach is correct; they may not be the only thing making a workaround defensible.
- Check node_modules for external API types; don't guess.
- **No inline imports** (`await import()`, `import("pkg").Type`, dynamic type imports). Top-level imports only.
  The exception is a lazily loaded dependency, where the deferral is the point: `jiti` (`core/modules/jiti-loader.ts`), `@silvia-odwyer/photon-node` (`utils/photon.ts`), the vendored modules under `packages/coding-agent/src/modules/<name>/`, and the non-eager highlight.js grammars (`utils/syntax-highlight.ts`: a static import per grammar costs ~160 ms of require work and, once one grammar is deferred, they all have to be). Write the reason in a comment next to the import.
- In `packages/coding-agent`, resolve package assets through helpers in `src/config.ts`. Do not use `__dirname` directly; the helpers account for source checkouts, npm installations, and standalone binaries.
- Never remove or downgrade code to fix type errors from outdated deps; upgrade the dep instead.
- Use only erasable TypeScript syntax (Node strip-only mode) in code checked by the root config (`packages/*/src`, `packages/*/test`, `packages/coding-agent/examples`): no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`, or other constructs needing JS emit. Use explicit fields with constructor assignments.
- Always ask before removing functionality or code that appears intentional.
- Do not preserve backward compatibility unless the user asks for it.
- Never hardcode key checks (e.g. `matchesKey(keyData, "ctrl+x")`). Add defaults to `TUI_KEYBINDINGS` (`packages/tui/src/keybindings.ts`) or `APP_KEYBINDINGS` (`packages/coding-agent/src/core/keybindings.ts`) so they stay configurable.
- Name by what the call does to the world, not by what the caller wants. Imperative = a request that may be refused; past tense = a fact an adapter reports. Callers and readers can then tell "this can fail" from "this already happened" without reading the body.
  - Imperative request: `bash_bg`'s `action=kill` (`packages/extra/src/bash-bg.ts`) can refuse, and `terminateJob` reports that through `terminationFailure`.
  - Past-tense fact: the `bash-bg-complete` and `bash-bg-running` custom types are states the background job reached, not things anyone asked for.
  - Exception, do not "unify": `bash_bg`'s `action=status` is a noun, and it stays one. It is a read-only snapshot, not the counterpart of `kill`; renaming it `getStatus` would make it look refusable.
- `packages/ai/src/models.generated.ts` and the `*.models.ts` shards next to it are generated on every build and gitignored. Never edit them; change `packages/ai/scripts/generate-models.ts` instead and run `pnpm run generate:models`.
- Never run subagents. Do the work in the current session.

## Commands

- After code changes (not docs): `pnpm run check` (full output, no tail). Fix all errors, warnings, and infos before committing. Does not run tests.
- The model catalogs (`packages/ai/src/models.generated.ts`, the `*.models.ts` shards, and `packages/ai/src/providers/data/`) are generated and gitignored, so a fresh checkout must run `pnpm run generate:models` once before type checking. `pnpm run check` detects the missing data and prints the command.
- Run `pnpm run build` or `pnpm test` only when requested by the user and allowed by the testing restriction below.
- Never run a full Vitest suite for this repository or any of its packages. This applies to direct invocations and wrappers such as `pnpm test`, `pnpm -r run test`, and `node ./test.mjs`. Run only the specific test files needed for the task from the package root.
  - Vitest: `pnpm exec vitest --run test/specific.test.ts` from the package root
  - `packages/tui` (`node:test`): `node --test test/specific.test.ts`
- If you create or modify a test file, run it and iterate on test or implementation until it passes.
- For `packages/coding-agent/test/suite/`, use `test/suite/harness.ts` + the faux provider. No real provider APIs, keys, or paid tokens.
- When regressions tests for fixing a github issue, add a comment with the github issue number next to the test.
- For ad-hoc scripts, `write` them to a temp file (e.g. `/tmp`), run, edit if needed, remove when done. Don't embed multi-line scripts in `bash` commands.
- `node *.ts` entry points route through `ts-import.mjs` (an esbuild preload) because the local Node build lacks built-in type stripping. For ad-hoc TypeScript runs, use `node --import ./ts-import.mjs <script.ts> [args...]`.
- Never commit unless the user asks.

## Dependency and Install Security

- Treat dep and `pnpm-lock.yaml` changes as reviewed code. Direct external deps stay pinned to exact versions.
- When updating `undici`, you MUST read its changelog/release notes for the target version and evaluate whether any changes may affect functionality before applying the update.
- Hydrate/update locally with `pnpm install`; clean/CI-style with `pnpm install --frozen-lockfile --ignore-scripts`. Dependency build scripts are gated by `allowBuilds` in `pnpm-workspace.yaml`; never allow a new package's scripts without review.
- If dep metadata changes, refresh `pnpm-lock.yaml` with `pnpm install --lockfile-only`.

## Git

Multiple nanopi sessions may be running in this cwd at the same time, each modifying different files. Git operations that touch unstaged, staged, or untracked files outside your own changes will stomp on other sessions' work. Follow these rules:

Committing:

- Sync with the remote before every commit: `git fetch origin && git merge --ff-only origin/main`. A commit made on a stale branch is lost on the next pull, because the pull rewinds the branch onto the remote tip; the reflog is the only way back. The `.husky/pre-commit` hook rejects a commit while the branch is behind its upstream, but it cannot help when hooks are not installed, so run the sync yourself first. The `/sync` command in this repo does the fetch + fast-forward in one step.
- Only commit files YOU changed in THIS session.
- Stage explicit paths (`git add <path1> <path2>`); never `git add -A` / `git add .`.
- Before committing, run `git status` and verify you are only staging your files.
- Message format: `{feat,fix,docs}[(ai,tui,agent,coding-agent)]: <commit message> (optionally multiple lines)`. Message is informative and concise.
- Commit with `git commit -s`, or rely on the `.husky/commit-msg` hook: every commit carries a `Change-Id` and `Signed-off-by` trailer. CI cannot add them after the fact (CNB exposes no API to amend commit messages, and the GitHub mirror is fast-forward only), so a commit pushed without them stays without them.
- The hooks only become active after `pnpm install` (the `prepare` script runs `husky`, which sets `core.hooksPath`). Without it, `.git/hooks/` holds only samples and commits silently land without trailers. Fix before your first commit in a fresh checkout by pointing git at the `husky` dir directly: `git config core.hooksPath .husky/_` after one `pnpm prepare`, or run `pnpm exec husky`. `.husky/commit-msg` and `.husky/pre-commit` are shell stubs that exec the matching `.mjs` (husky 9 runs hooks with `sh -e`, so the hook file itself cannot be Node).

Never run (destroys other agents' work or bypasses checks):

- `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, `git add -A`, `git add .`, `git commit --no-verify`.
- `git push --force` to `main`, and any merge that drops a commit already on `main`. A lost tree leaves no trace in `git log` (the parent chain stays intact), so the damage surfaces later as unexplained reverted work: `b3ffe400` reverted `c897cdf2` that way and needed #241 to undo. Bring main in with `git merge origin/main` instead of reinstating an older tree.

If rebase conflicts occur:

- Resolve conflicts only in files you modified.
- If a conflict is in a file you did not modify, abort and ask the user.
- Never force push.

## Issues and PRs

- Run `gh` commands one at a time. Wait for each invocation to exit before starting the next.

When reviewing PRs:

- Do not run `gh pr checkout`, `git switch`, or otherwise move the worktree to the PR branch unless the user explicitly asks.
- Use `gh pr view`, `gh pr diff`, `gh api`, and local `git show`/`git diff` against fetched refs to inspect PR metadata, commits, and patches without changing branches.
- If you need PR file contents, fetch/read them into temporary files or use `git show <ref>:<path>` without switching branches.

When creating issues:

- Add `pkg:*` labels for affected packages (`pkg:agent`, `pkg:ai`, `pkg:coding-agent`, `pkg:tui`); use all that apply.

When posting issue/PR comments:

- Write the comment to a temp file and post with `gh issue/pr comment --body-file` (never multi-line markdown via `--body`).
- Keep comments concise, technical, in the user's tone.
- End every AI-posted comment with the AI-generated disclaimer line specified by the originating prompt (e.g. `This comment is AI-generated by `/wr``).

When closing issues via commit:

- Include `fixes #<number>` or `closes #<number>` in the message so merging auto-closes the issue. For multiple issues, repeat the keyword per issue (`closes #1, closes #2`); a shared keyword (`closes #1, #2`) only closes the first.

## Agent Notes

Decisions, rejected options, and cross-file contracts live in `.agents/notes/`; the workflow is [.agents/skills/write-notes-like-deepseek/SKILL.md](.agents/skills/write-notes-like-deepseek/SKILL.md). Read that skill before writing or updating one.

When to write: answer the four questions in SKILL section 4 against your diff. Any "no" with diff evidence means write. Three triggers need no judgment:

- The commit adds a regression test for a defect you just fixed → `implemented/bug-fix/`.
- You answered the same "why" question a second time, in a PR or issue thread → write it down.
- The PR description needed sections to stay readable → re-run the four questions.

Prefer updating the note that already owns the decision over creating a new one. Code and note land in the same commit.

`pnpm run check:agent-notes` prints a reminder when a diff is large and touches no note. It never fails, so a silent run means "nothing to see", not "noted".

## Testing nanopi Interactive Mode with tmux

For testing nanopi's interactive mode, load and follow [.agents/skills/interactive-testing.md](.agents/skills/interactive-testing.md).

## Changelog

Location: `packages/*/CHANGELOG.md` (one per package).

Sections under `## [Unreleased]`: `### Breaking Changes` (API changes requiring migration), `### Added`, `### Changed`, `### Fixed`, `### Removed`.

Rules:

- All new entries go under `## [Unreleased]`. Read the full section first and append to existing subsections; never duplicate them.
- Released version sections (e.g. `## [0.12.2]`) are immutable; never modify them.
- Do not create changelog entries when working on a branch other than `main` or pull request

Attribution:

- Internal (from issues): `Fixed foo bar ([#123](https://github.com/NekoSekaiMoe/nanopi/issues/123))`
- External contributions: `Added feature X ([#456](https://github.com/NekoSekaiMoe/nanopi/pull/456) by [@username](https://github.com/username))`

## Releasing

For release preparation, publishing, verification, or recovery, load and follow [.agents/skills/release.md](.agents/skills/release.md).

## User Override

If the user's instructions conflict with any rule in this document, ask for explicit confirmation before overriding. Only then execute their instructions.
