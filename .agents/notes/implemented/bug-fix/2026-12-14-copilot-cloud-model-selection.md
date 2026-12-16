# Agent Note: Copilot Cloud model selection and turn errors

Status: implemented

## Problem

The Copilot account catalog can mark models as enabled while hiding them from the picker. The hosted agent rejected explicit selection of `gpt-5.6-luna` and `gpt-4.1` on the tested account. After a rejection, sending the next turn without a model kept the rejected selection. The terminal rendered the same generic failure for both turns.

## Decision

The picker uses the model catalog advertised by the hosted agent, with a fallback to entries explicitly marked selectable by GitHub. Every chat turn carries its selected model. `/model default` sends `auto`, and when the host reports the active model is unavailable, the terminal selects Auto for the next user submission.

The transcript passes the GitHub error type and redacted message to the shared assistant message component for live updates and resumed history. It also uses the local composer, user messages, shell output, and working indicator. The remote session remains the source of the messages and tool results. See [the cloud session note](../feature/2026-12-13-github-copilot-cloud.md).

## Alternatives considered

- Show every account-enabled model to give users the full catalog. GitHub can reserve these models for automatic routing and reject explicit selection in its hosted agent.
- Omit the model to return to Auto. The hosted agent preserves the model from the earlier turn, including when the request failed.
- Replay the failed prompt with Auto. A second submission can run work again, so the client retains the failed turn and applies Auto when the user submits a new message.

## Consequences

Accounts whose host and picker expose no explicit model choices see Auto. An unavailable model remains visible in the error for the failed turn. Reconnection loads that error from the provider's snapshot.

## Verification

A temporary GitHub chat rejected explicit `gpt-5.6-luna` and `gpt-4.1` with error type `query`. Omitting a model preserved the failure and explicit `auto` completed a turn. `packages/coding-agent/test/cloud-chat.test.ts` covers the model payload and error, and `packages/coding-agent/test/cloud-command.test.ts` covers the rendered transcript and composer.
