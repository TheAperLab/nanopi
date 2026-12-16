# Agent Note: Editor inline completion is a directory with a shared FIM request

Status: implemented

Ref #1128

## Problem

Issue #1128 asked where "AI editing" should live: `packages/extra/src/inline-edit`,
`plugins/vsc`, or `packages/coding-agent`. The answer settled in the issue thread
is that the split already runs along the HTTP boundary — the editor layer in
`plugins/vsc`, the policy layer behind `POST /completions` — and the policy layer
stays in coding-agent.

But that policy layer was one 634-line file,
`packages/coding-agent/src/core/inline-completion.ts`, that held four kinds of
piece with nothing saying which was which:

- the source selection (`auto` → Copilot → OAuth adapters, or one named model),
- the Copilot GitHub-token → Copilot-token exchange and its two caches,
- two provider adapters, each assembling an OpenAI-shaped fill-in-the-middle
  request itself, plus the generic `<provider>/<modelId>` branch that assembled
  the same body a third time,
- and the prompt/suggestion trimming, which is the only part a caller reads
  about in any other context.

The three copies of the same request body were the concrete cost: the Copilot
engine and the DeepSeek adapter differed only in URL, auth headers and whether
`model` goes in the body, and the generic branch matched them again.

## Decision

`src/core/inline-completion.ts` becomes `src/inline-completion/`, a directory
with a README:

| File | Role |
| --- | --- |
| `index.ts` | `completeInline`, source selection, the barrel the component stub mirrors |
| `types.ts` | `CompletionRequest` / `CompletionResult` / `CompletionDeps` / `CompletionSource` |
| `prompt.ts` | `trimPrompt`, `trimSuggestion` |
| `source.ts` | `openAiFimSource`, `authHeaders`, `completionsEndpoint`, `completeViaSource` |
| `copilot.ts` | the GitHub token exchange and its caches |
| `providers.ts` | `PROVIDER_COMPLETIONS`: DeepSeek FIM and Kiro/CodeWhisperer |
| `parse.ts` | SSE / JSON and CodeWhisperer answer parsing |
| `index-disabled.ts` | the stand-in a build without the component links |

`source.ts` holds the one POST every source shares: `completeViaSource` sends it,
and `openAiFimSource({ source, url, headers, model })` builds a `CompletionSource`
for the three callers that send the same OpenAI-shaped body (Copilot's engine,
the DeepSeek adapter, the generic `POST {baseUrl}/completions` branch). `model`
is optional because Copilot's engine takes its id from the URL and its body
never carried one. `authHeaders` stays separate from the body builder because
only the runtime-resolved providers have an auth object to read — Copilot brings
its own bearer token.

`build-components.mjs` resolves the component at
`src/inline-completion/index.ts` / `index-disabled.ts`, and its
`exportedNames` scan now reads `export { ... } from` blocks as well as
declarations: a barrel names its surface that way, and the number of names is
what `validateComponentStubExports` compares. Without that the barrel would have
looked like a module exporting nothing and any stub would have passed.

The README documents the request and response contract, the source table, how
to add a provider adapter, the layout, the component, and the tests.

## Alternatives considered

- **Move the policy layer into `packages/extra/src/inline-edit`.** Rejected in
  the issue thread: `extra` is on in `base` while completion is `full`-only, so
  the code would either ship in `base` or need a second component wiring across
  packages; and `extra` deliberately has no type dependency on coding-agent (its
  API is structural slices), while `completeInline` takes a `ModelRuntime` and
  `SettingsManager.getCompletionSettings()`. Restating those as structural
  interfaces trades type safety for hand-written mirrors.
- **Move it into `plugins/vsc`.** Rejected for the same reason the note on the
  VS Code shell rejects running the agent in the extension host: that Node is
  below the repo's `>=24` floor, the extension bundle would pull `@nanopi/pi-ai`
  in, and it would need a second copy of the credential readers (`.netrc`,
  `gh`, `auth.json`). The HTTP boundary is the sharing point for a second editor.
- **Lift a fill-in-the-middle `ModelType`/API into `packages/ai`.** Still the
  right home once a second consumer exists (TUI ghost text, a `nanopi complete`
  CLI); with one consumer it is a change to the catalog generator, the provider
  composer and `Models` for no user-visible gain. The trigger is unchanged from
  [the inline completion note](../feature/2026-12-15-inline-completion.md).
- **Keep one file and only add a README.** Rejected: the three copies of the
  OpenAI FIM body would have stayed, and the README would be describing a file
  where "the Copilot token cache" and "the Kiro language aliases" sit in the
  same 600 lines as the source selection.
- **Extract the shared logic by parameterising one adapter over all providers.**
  Rejected: Copilot authenticates differently (a bearer token from an exchange,
  not a runtime auth object) and differs again in not sending `model`. A config
  object with three optional knobs would be harder to read than the adapters it
  replaces; sharing the body builder covers the actual duplication.

## Consequences

- `completeInline`'s behaviour is unchanged: same source order, same bodies, same
  error strings, same caches. The import path moves from
  `src/core/inline-completion.ts` to `src/inline-completion/index.ts` (webui
  server, four tests, `scripts/build-components.mjs`, `buildconfig.json`'s
  description, the two docs, and the two notes that named the old path).
- `index.ts` is a barrel: `export { ... } from "./copilot.ts"` and friends. That
  makes its namespace object's value properties writable where the stub's own
  `export const` / `export function` declarations type them readonly, so
  `component-stub-types.test.ts` compares the value exports one by one plus the
  two key sets instead of the whole namespace twice.
- `scripts/build-components.test.mjs` gains a case that a barrel module's
  re-exported names are counted, so a stub cannot silently lose one.
- The unsaved work this replaces: `resetCompletionCaches` is still the test hook
  and still clears both the GitHub token and the Copilot tokens.

## Verification

`pnpm run check` (typecheck covers `component-stub-types.test.ts`'s
signature assertions), `node --test scripts/build-components.test.mjs`, and
`packages/coding-agent/test/inline-completion.test.ts`,
`webui-completions.test.ts`, `component-stub-types.test.ts`,
`full-only-components.test.ts` under vitest — 31 tests across those four files.
