# Agent Note: Devin OAuth belongs to Cloud

Status: implemented

## Problem

Saving a [Devin Cloud](../feature/2026-12-18-devin-cloud-acp.md) credential also enabled local Devin chat and model selection.

## Decision

Only the Cloud connection and explicit cloud login register the Devin provider in their private runtime. The shared credential key stays `devin` so existing users can connect and remove their sign-in through /logout.

OpenAI and Devin Cloud print the browser URL and wait for the OAuth callback when saved OAuth resolution fails. OpenAI retries once on a subscription check returning 401. A plan rejection ends the attempt because another login cannot grant the same account access. GitHub uses its [device flow](../feature/2026-12-13-github-copilot-cloud.md).

## Alternatives considered

Hiding the login option alone leaves local models available after cloud login. A second credential store isolates accounts but breaks existing sessions and the shared logout list.

## Consequences

Local sessions must choose another provider. The low-level adapter remains available for explicit registration. packages/coding-agent/test/cloud-devin.test.ts checks that a stored credential leaves the local provider absent.
