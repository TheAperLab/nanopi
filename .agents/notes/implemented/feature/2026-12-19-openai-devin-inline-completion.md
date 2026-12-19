# Agent Note: OpenAI and Devin OAuth inline completion

Status: implemented

## Problem

OpenAI and Devin subscriptions can generate text through nanopi's OAuth model
runtime. The Visual Studio and VS Code completion route has no way to select
those models. For example, `completion.model: "devin/swe-1.6"` previously
formed a generic FIM URL when Devin's callable model route was GetChatMessage.

## Decision

Both plugins default to `POST /completions`, which reads `completion.model`
from NanoPi settings. The editor settings can select Devin, OpenAI, or GitHub
Copilot through `POST /completions/{provider}`. The daemon validates the
provider and substitutes it for `completion.model` for that request. The
selection applies to inline completion while chat uses its own model.

The short names `openai` and `devin` use a lightweight model from the
account's available snapshot. In NanoPi settings, a qualified name selects an
exact model. A qualified name with `completion.baseUrl` selects the FIM route.
[Automatic selection](2026-12-15-inline-completion.md) uses dedicated completion endpoints.

`providers.ts` sends the capped prefix, suffix and language in a fresh model
request. It expects one JSON object with a string `text` member and only
offers an insertion after a successful stop. Resolving the OAuth requirement
inside `ModelRuntime.prepareRequest` uses the actual credential for this
request. A sign-out or an API-key override can change it after the account
snapshot was taken. The provider transports handle OAuth refresh and request
encoding. The request has no tools, continuation state or automatic retries.

## Alternatives considered

- Trying chat models in `auto` would surface a suggestion for users who have
  only one of these subscriptions. Explicit selection makes the user choose
  when to spend subscription quota on each typing pause.
- Calling the provider endpoints from each editor would allow editor-specific
  latency tuning. The daemon already owns credential resolution and provider
  transport, including OpenAI's OAuth request field restrictions and Devin's
  protobuf framing. Both editors use the same cancellation and response shape.
- A provider field in the default route's request body would keep one URL.
  An older custom daemon would ignore the field and could send the editor's
  code to its configured provider. The provider-specific URL gives that daemon
  an unknown route to reject before inference.

## Consequences

- Each request uses the selected subscription quota. OpenAI's OAuth endpoint
  receives the insertion budget as an instruction. Devin's transport sends
  the configured output-token limit on the wire.
- `packages/coding-agent/test/webui-completions.test.ts` exercises both model
  transports with fake upstream streams and checks that explicit Copilot
  selection stays with Copilot when its credentials are missing. It also
  verifies that Visual Studio can omit the language and that an API-key
  credential is rejected before inference. These fixtures run without live
  accounts or the Windows editor.
