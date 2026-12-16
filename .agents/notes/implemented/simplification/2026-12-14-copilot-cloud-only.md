# Agent Note: GitHub Copilot through cloud sessions

Status: implemented

## Problem

After the hosted Copilot session shipped, local model selection still offered the Copilot catalog and Auto router. Local OAuth also exchanged a GitHub credential for a model token and could update account model policies. A hosted session needs the GitHub user credential for provisioning and delegates model access to GitHub.

## Decision

GitHub Copilot sign-in belongs to `nanopi cloud`. The standalone device-code flow obtains a GitHub.com user token using the existing OAuth client and shared polling helper. Cloud also reads an existing GitHub.com user credential from the previous Copilot login when available. Both paths use the credential order described in [the cloud session note](../feature/2026-12-13-github-copilot-cloud.md).

The built-in provider registry, model data generator, and model OAuth registry omit Copilot. The local CLI and WebUI derive their login and model selectors from that registry. GitHub owns model routing and session state in the terminal-only cloud chat.

This replaces the [local Auto model](../feature/2026-10-13-copilot-auto-model.md), [account model policy fallback](../bug-fix/2026-12-06-copilot-auto-account-policy-fallback.md), and [local discovery of Auto pool models](../bug-fix/2026-12-07-copilot-auto-routes-unknown-pool-models.md).

## Alternatives considered

- Hiding the model provider from the CLI picker keeps the device login accessible for cloud. The OAuth registry and WebUI would still offer local sign-in, and the model API would still carry the built-in provider.
- Asking users to sign in with `gh` simplifies OAuth in nanopi. Keeping the GitHub device flow lets terminal users sign in from Cloud when `gh` has no saved login.

## Consequences

Existing local model settings that select `github-copilot/*` require another model. Stored GitHub.com user credentials remain available to Cloud. The low-level request adapters still cover Copilot-format messages and endpoints supplied by callers.

## Verification

`packages/coding-agent/test/model-registry.test.ts` verifies that a saved credential does not restore the provider or its models. `packages/coding-agent/test/cloud-github.test.ts` covers cloud credential order, including previously saved user credentials and device sign-in.
