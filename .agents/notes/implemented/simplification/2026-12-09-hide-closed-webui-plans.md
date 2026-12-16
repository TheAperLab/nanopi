# Agent Note: Hide closed WebUI plans from the composer

Status: implemented

## Problem

A completed plan can leave `3/3 steps` above the WebUI composer across later
replies, even though the TUI stops showing step text once there is no work left.
The composer dock is for progress on work that remains.

## Decision

`PlanCard` renders only if at least one step is `pending` or `in_progress`.
Finishing or cancelling the last open step hides the card even if the turn is
still writing its reply. An unfinished plan stays visible between turns.
The [plan mirror](../feature/2026-10-22-webui-plan-mirror.md) still retains the
session snapshot, so a later `todo` result can show the card again.

## Alternatives considered

- Keep the collapsible completion summary. It lets people inspect the last plan
  from the composer, but occupies that space when there is no remaining work.
- Hide the card when the reply finishes. This ties the change to the turn's
  visible end, but also hides unfinished plans when work spans several turns.

## Consequences

The composer no longer offers a shortcut to reopen a completed plan. If users
need to review closed plans, provide that in the transcript rather than keeping
stale progress in the composer. The plan data and transport do not change.

`packages/webui/test/plan-card.test.ts` checks that complete and cancelled plans
are hidden both during and after a reply, and that pending or in-progress steps
keep the card visible between replies.
