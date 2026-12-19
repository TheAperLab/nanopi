# Agent Note: CLI output reads the close arguments in the right order

Status: implemented

## Problem

`collectCliOutput` in `packages/coding-agent/src/modules/pi-subagent-mini/src/cli-adapter.ts` declares `finish(signal, code)` and registers it straight on the child's `close` event, which Node emits as `(code, signal)`. The exit code therefore landed in the `signal` parameter and the signal in `code`. A clean exit read `code !== 0` as true and produced `error: "exit null"`, so `launchCli` settled every external-CLI job as `failed` even when the CLI had answered; a process ended by a signal never reached the `killed` branch. A live run against `codebuddy` showed both halves: `text: "OK"` next to `error: "exit null"`.

## Decision

`close` is bound through an adapter that hands the arguments over in the order `finish` reads them: `proc.on("close", (code, signal) => finish(signal, code))`. Nothing else in the reader changes: a clean exit keeps the parsed answer with no error, a non-zero exit still reports `exit <code>` (or stderr), and a signal-terminated process reports `killed` with `terminated by <signal>`.

## Alternatives considered

- **Swap the parameters of `finish` itself.** Rejected: its body already reads `(signal, code)` in every branch; renaming the parameters to match `close` would move the mistake into the branches that are currently correct.
- **Read `proc.exitCode` / `proc.signalCode` inside `finish`.** Rejected: the event already carries both values, and reading them from the process object adds a second source that can disagree with the event that triggered the settle.

## Consequences

- External-CLI subagent jobs (`claude`, `codex`, `agy`, `codebuddy-code`, `devin`) settle as `completed` when the CLI answers and as `killed` when the process is ended by a signal. A job that reported `failed` with a usable answer in `finalOutput` before this fix now reports `completed`.
- The nanopi child path is untouched: it never goes through `collectCliOutput`.

## Testing

- `packages/coding-agent/test/subagent-cli-output.test.ts` spawns `node -e` children and asserts that a clean exit carries the answer with no error, that a `SIGKILL` process reports `killed`, and that a non-zero exit reports `exit 3`.
