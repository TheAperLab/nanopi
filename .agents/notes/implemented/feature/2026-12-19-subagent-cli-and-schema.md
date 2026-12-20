# Agent Note: Subagent CLI target and a smaller declaration

Status: implemented

## Problem

The `subagent` declaration was the most expensive tool in a request: 850 tokens of name, description, and a sixteen-field action router, plus 264 tokens of `<rules>` bullets. Two of those fields were never used by the model. `model` duplicates what the settings already decide, and no caller passes it; `modules` duplicates the module set the child inherits, and no caller passes it either. The `cli` override listed only `nanopi|claude|codex` after [Remove antigravity/agy support](../simplification/2026-12-19-remove-antigravity.md) dropped `agy` from `parsePreferredCli`, and `subagents.preferredCli` was read from the extra package's own store (`<agentDir>/extra/settings.json`), which the main `settings.json` never saw. The nanopi child model lived somewhere else again, in `modelRouting.worker`, so one feature had two keys in two shapes.

## Decision

The declared schema drops `model` and `modules`. `execute` still reads them, typed as an intersection over the declared params, because the argument validator accepts undeclared properties: a nested or SDK call that passes them keeps working, and the model simply cannot set them.

`agy` is a `cli` value again, with the argv it had before the antigravity removal (`--add-dir <cwd>`, `--model` when a model is resolved, `--mode plan`, the brief as `-p`) minus the conversation resume; its output is raw text, not JSONL. `parsePreferredCli` accepts `antigravity` as an alias. This is the CLI target only; no provider, model, or OAuth flow comes back with it.

`codebuddy-code` and `devin` join the list. codebuddy-code reuses claude's print mode (`-p --output-format stream-json --verbose --allowedTools Read,Grep,Glob,LS`), adds `--no-session-persistence`, takes the brief as the trailing positional its help text documents, and emits the same Claude-shaped `type: "result"` events, so the JSONL reader is unchanged; `cbc` and `codebuddy` are aliases. devin takes `-p`, an optional `--model`, and the brief after `--`; its print mode writes the answer as raw text, so it is read the way agy is.

`opencode` and `atomcode` join the list as one-shot print-mode CLIs; neither keeps a session for a delegated run. opencode uses `opencode run --format json`, passes the already provider/model-shaped session model through `--model`, sets `--dir` to the job's cwd, and puts the brief after `--`. Its JSON stream is not Claude-shaped: the answer is the last `type: "text"` event's `part.text`, usage is `part.tokens`, and a `type: "error"` event fails the job even on a zero exit code. atomcode follows devin's argv (`-p [--model M] -- <brief>`) and is read as raw text with ANSI stripped.

A live run against the installed devin CLI showed that its `-p` mode still writes terminal control sequences to stdout (a bracketed-paste reset), so the raw-text branch strips ANSI before the report leaves the adapter.

No delegated CLI keeps a local session, the way a nanopi child runs with `--no-session`. `buildCliArgs` therefore takes no session id and passes no resume argument, codebuddy-code is told not to persist one, `collectCliOutput` no longer reports a session id, and `cliSessionId` is gone from the job, its archive, and the restore path. A continue round on an external CLI was already refused (no job ever owns a child session id), so the resume plumbing was unreachable and nothing loses a capability.

`subagents` in `settings.json` (`.nanopi/settings.json`, then `<agentDir>/settings.json`) carries both halves, and they are mutually exclusive: `preferredCli` picks the CLI (`nanopi` by default), `modelInNanoPi` names the model a nanopi child runs. A spawn or continue whose effective CLI is not nanopi while `modelInNanoPi` is set is refused with a message naming both keys. `modelRouting.worker` is gone; `modelInNanoPi` replaces it, and the child is still started with `--model`.

## Alternatives considered

- **Keep `model` and `modules` declared.** Rejected: they cost tokens on every request for a capability no caller uses, and the settings already own both decisions.
- **Detect the CLI from the environment instead of settings.** Rejected: a machine with `claude` on PATH would silently switch every child to an external CLI whose tool semantics differ from a nanopi child. Settings keep the choice explicit.
- **Keep reading `<agentDir>/extra/settings.json` as a fallback.** Rejected: the extra store is the package's private storage, and the setting is user-facing configuration; two locations for one value is the drift this change removes.
- **Let `preferredCli` win silently when both keys are set.** Rejected: the two describe different children, and a silent winner hides the misconfiguration until a report comes back from the wrong runtime.
- **Send opencode's brief over stdin, and parse its output with the Claude JSONL reader.** Rejected: `opencode run` takes the prompt as a positional and its `--format json` events use a different shape (`type: "text"` with `part.text`, `type: "error"` with an error object); a shared reader would drop the answer and miss error events.

## Consequences

- The declaration loses 63 tokens (`model` 24, `modules` 37) on every request; the child still receives `--model`.
- Breaking: `modelRouting.worker` no longer exists, and `subagents.preferredCli` in `<agentDir>/extra/settings.json` or `.nanopi/extra/settings.json` is no longer read.
- `agy` is spawnable again. It needs the `agy` binary on PATH; a missing binary surfaces as a spawn failure on the job.
- External-CLI jobs are one-shot: `action: "continue"` on them stays refused, and a follow-up round spawns a new job with the previous report as CONTEXT. claude, codex, agy, and devin still write whatever session store they keep themselves; only codebuddy-code is told not to.
- A settings file that sets `modelInNanoPi` together with an external `preferredCli` fails every spawn until one is removed. Writing `preferredCli: "nanopi"` next to `modelInNanoPi` is fine: the effective child is still a nanopi one.

## Verification

- `pnpm run check`
- `node ./test.mjs`
