# Agent Note: Remove the contributor approval and auto-close gate

Status: implemented

## Problem

New issues and PRs were closed by `issue-gate.yml` and `pr-gate.yml` unless the author was a collaborator or listed in `.github/APPROVED_CONTRIBUTORS`. Approval was granted when a maintainer replied with `lgtm` or `lgtmi`, and `approve-contributor.yml` wrote that list back to the default branch from a comment trigger. Issue templates and `AGENTS.md` documented the auto-close behavior. `remove-inprogress-on-close.yml` is deleted too, but it only listened for `issues: [closed]`; the `inprogress` cleanup that actually runs lives in `issue-triage-labels.yml`'s `last-read` batch-close flow and is untouched.

## Decision

The four workflows and `.github/APPROVED_CONTRIBUTORS` are removed. No workflow gates issue or PR authors by approval state, so the author-based auto-close gate is gone. The issue templates no longer warn new contributors that their issues will be auto-closed, and `AGENTS.md` no longer points to the removed gate. Batch-closing stale untriaged issues and removing their `inprogress` label is still done by `issue-triage-labels.yml`. Triage labels, `inprogress` assignment by agent prompts, and manual issue closing are unchanged.

## Alternatives considered

- Keep the gate but drop only the auto-close action. This leaves the approval list and the `lgtm`/`lgtmi` comment parser in place, so contributors still need a maintainer to grant a capability before they can submit normally.
- Keep `approve-contributor.yml` to maintain the approval list for other checks. No remaining check reads that list after the two gates are removed, so the file would only accumulate state.

## Consequences

Submissions are no longer auto-closed by author approval state. Batch triage in `issue-triage-labels.yml` still closes stale untriaged issues. Maintainers lose the automatic `untriaged` label and auto-close comment that the issue gate produced. Contributors no longer need `lgtm`/`lgtmi` approval before opening a PR. If the repo later needs a submission gate again, this note describes the removed mechanism and the files it touched.

## Verification

`rg` finds no remaining references to `APPROVED_CONTRIBUTORS`, `approve-contributor`, `remove-inprogress-on-close`, `lgtmi`, or auto-close wording outside notes. Workflow lint and the agent-note verification scripts pass.
