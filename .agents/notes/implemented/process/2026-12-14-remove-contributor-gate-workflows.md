# Agent Note: Remove the contributor approval and auto-close gate

Status: implemented

## Problem

New issues and PRs were closed by `issue-gate.yml` and `pr-gate.yml` unless the author was a collaborator or listed in `.github/APPROVED_CONTRIBUTORS`. Approval was granted when a maintainer replied with `lgtm` or `lgtmi`, and `approve-contributor.yml` wrote that list back to the default branch from a comment trigger. `remove-inprogress-on-close.yml` removed the `inprogress` label when an issue closed. Issue templates and `AGENTS.md` documented the auto-close behavior.

## Decision

The four workflows and `.github/APPROVED_CONTRIBUTORS` are removed. No workflow gates issue or PR authors by approval state, and no workflow auto-closes submissions. The issue templates no longer warn new contributors that their issues will be auto-closed, and `AGENTS.md` no longer points to the removed gate. Triage labels, `inprogress` assignment by agent prompts, and manual issue closing are unchanged.

## Alternatives considered

- Keep the gate but drop only the auto-close action. This leaves the approval list and the `lgtm`/`lgtmi` comment parser in place, so contributors still need a maintainer to grant a capability before they can submit normally.
- Keep `approve-contributor.yml` to maintain the approval list for other checks. No remaining check reads that list after the two gates are removed, so the file would only accumulate state.

## Consequences

All submissions now stay open for normal triage. Maintainers lose the automatic `untriaged` label and auto-close comment that the issue gate produced. Contributors no longer need `lgtm`/`lgtmi` approval before opening a PR. If the repo later needs a submission gate again, this note describes the removed mechanism and the files it touched.

## Verification

`rg` finds no remaining references to `APPROVED_CONTRIBUTORS`, `approve-contributor`, `remove-inprogress-on-close`, `lgtmi`, or auto-close wording outside notes. Workflow lint and the agent-note verification scripts pass.
