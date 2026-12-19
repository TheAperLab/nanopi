# Agent Note: Subagent CLI target and a smaller declaration

Status: implemented

## Problem

The `subagent` declaration was the most expensive tool in a request: 850 tokens of name, description, and a sixteen-field action router, plus 264 tokens of `<rules>` bullets. Two of those fields were never used by the model. `model` duplicates what the settings already decide, and no caller passes it; `modules` duplicates the module set the child inherits, and no caller passes it either. The `cli` override listed only `nanopi|claude|codex` after [Remove antigravity/agy support](../simplification/2026-12-19-remove-antigravity.md) dropped `agy` from `parsePreferredCli`, and `subagents.preferredCli` was read from the extra package's own store (`<agentDir>/extra/settings.json`), which the main `settings.json` never saw. The nanopi child model lived somewhere else again, in `modelRouting.worker`, so one feature had two keys in two shapes.

## Decision

The declared schema drops `model` and `modules`. `execute` still reads them, typed as an intersection over the declared params, because the argument validator accepts undeclared properties: a nested or SDK call that passes them keeps working, and the model simply cannot set them.

`agy` is a `cli` value again. The adapter from before the antigravity removal is restored as it was: `--add-dir <cwd>`, `--model` when a model is resolved, `--mode plan`, `--conversation <id>` for a resume token matching `^[A-Za-z0-9_-]+$`, and the brief as `-p`; its output is raw text, not JSONL. `parsePreferredCli` accepts `antigravity` as an alias. This is the CLI target only; no provider, model, or OAuth flow comes back with it.

`codebuddy-code` and `devin` join the list. codebuddy-code reuses claude's print mode (`-p --output-format stream-json --verbose --allowedTools Read,Grep,Glob,LS`), takes the brief as the trailing positional its help text documents, and emits the same Claude-shaped `type: "result"` events, so the JSONL reader is unchanged; `cbc` and `codebuddy` are aliases. devin takes `-p`, an optional `--model`, an optional `--resume <id>`, and the brief after `--`; its print mode writes the answer as raw text, so it is read the way agy is.

A live run against the installed devin CLI showed two more things. Its `-p` mode still writes terminal control sequences to stdout (a bracketed-paste reset), so the raw-text branch strips ANSI before the report leaves the adapter. That branch also never sees a session id, so a continue round on devin asks for the most recent conversation with `-c` instead of a specific id.

`subagents` in `settings.json` (`.nanopi/settings.json`, then `<agentDir>/settings.json`) carries both halves, and they are mutually exclusive: `preferredCli` picks the CLI (`nanopi` by default), `modelInNanoPi` names the model a nanopi child runs. A spawn or continue whose effective CLI is not nanopi while `modelInNanoPi` is set is refused with a message naming both keys. `modelRouting.worker` is gone; `modelInNanoPi` replaces it, and the child is still started with `--model`.

## Alternatives considered

- **Keep `model` and `modules` declared.** Rejected: they cost tokens on every request for a capability no caller uses, and the settings already own both decisions.
- **Detect the CLI from the environment instead of settings.** Rejected: a machine with `claude` on PATH would silently switch every child to an external CLI whose tool semantics differ from a nanopi child. Settings keep the choice explicit.
- **Keep reading `<agentDir>/extra/settings.json` as a fallback.** Rejected: the extra store is the package's private storage, and the setting is user-facing configuration; two locations for one value is the drift this change removes.
- **Let `preferredCli` win silently when both keys are set.** Rejected: the two describe different children, and a silent winner hides the misconfiguration until a report comes back from the wrong runtime.

## Consequences

- The declaration loses 63 tokens (`model` 24, `modules` 37) on every request; the child still receives `--model`.
- Breaking: `modelRouting.worker` no longer exists, and `subagents.preferredCli` in `<agentDir>/extra/settings.json` or `.nanopi/extra/settings.json` is no longer read.
- `agy` is spawnable again. It needs the `agy` binary on PATH; a missing binary surfaces as a spawn failure on the job.
- A settings file that sets `modelInNanoPi` together with an external `preferredCli` fails every spawn until one is removed. Writing `preferredCli: "nanopi"` next to `modelInNanoPi` is fine: the effective child is still a nanopi one.

## Verification

- `pnpm run check`
- `node ./test.mjs`
