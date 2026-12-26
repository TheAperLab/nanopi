# Agent Note: Show pending prompts in the Web UI dock

Status: implemented

## Problem

A short browser or VS Code panel may show only the top of the dock's status
cards. An approval or question beneath a long [plan](../feature/2026-10-22-webui-plan-mirror.md)
can arrive out of view while the agent is waiting for an answer.

## Decision

The dock renders approval and question cards before notices, subagent progress,
and the plan. When a pending request ID changes, the card area returns to the
top. Status updates use the same scroll area and leave its scroll position
alone, so users can read long cards and reach the answer controls.

## Alternatives considered

- Scroll to a prompt below the status cards. That reveals the prompt when it
  arrives, but the natural reading and tab order still lead through status cards
  first.
- Give requests their own scroll area. That keeps a request visible while the
  user scrolls through status cards, but a short panel would have two stacked
  scroll regions competing for space above the composer.

## Consequences

The request appears first and can displace status information until answered.
Long cards may still need scrolling in short panels. The transcript and its
scroll position are independent of the cards.

`packages/webui/test/composer-usage.test.ts` checks that both request types
precede notices and plan content in the scrollable dock.
