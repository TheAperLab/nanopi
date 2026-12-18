# Agent Note: `cloud` and editor inline completion are full-flavor components

Status: implemented

Ref #1120

> 2026-12-18 update: the plugin SKU split moved `inline-completion` out of
> `full`: the new `plugin` flavor enables both `inline-completion` and the new
> `plugin` component, while `full`, `base` and `minimal` disable them. `cloud`
> remains full-only. The `plugin` component gates editor plugin integration in
> coding-agent (permission preview/change and content endpoints) and webui
> (host bridge, editor context cards, `@terminal`, open-in-editor).
> The npm CLI defaults to `plugin`; the standalone default stays `full`.

## Problem

Issue #1120 asks for the cloud chat and the editor inline completion to be
limited to the `full` flavor ("把 cloud shell 和 ai 补全功能限定在 full sdk").

Both reached every flavor, because nothing in `buildconfig.json` named them:

- `nanopi cloud` is dispatched from `main.ts` before any session exists, and it
  statically imports the cloud chat: the GitHub relay, the OpenAI cloud gRPC
  client, the GitHub device sign-in and credential readers. `base` and
  `minimal` ship none of the services that code talks to, and the CLI has no
  cloud session to offer.
- Editor inline completion is the webui server's `POST /completions` route
  (`packages/coding-agent/src/inline-completion/index.ts`). The source also
  imports `cloud/github-auth.ts` for the GitHub credential order, so the whole
  completion source and the cloud half's credential reader rode in every
  bundle that carries the webui server.

Two facts decide the shape of the fix. `main.ts` imports the cloud command and
the webui server imports the completion source statically, so a runtime check
alone leaves the code in the bundle (the same lesson as the narrow `openai`
client in [the minimal OpenAI client note](2026-11-06-narrow-openai-client-for-minimal.md)).
And the two files import `cloud/github-auth.ts` even when the feature is never
called, so a flavor that drops one still ships the credential readers.

## Decision

Two new boolean build components, declared in `buildconfig.json`, off in `base`
and `minimal`, on in `full` through its `*: true`:

- `cloud`: the `nanopi cloud` subcommand, its `auth login --provider openai
  --cloud` entry point, the cloud chat source, and the GitHub credential
  readers it shares with editor inline completion.
- `inline-completion`: the editor completion source behind `POST /completions`.

Both are read the way `export-markdown` and `jiti-modules` are:

- `scripts/build-components.mjs` aliases the module to a stand-in beside it,
  the same resolve-time swap `syntax-highlight` and `export-markdown` use:
  `src/cli/cloud-command-disabled.ts` and
  `src/inline-completion/index-disabled.ts`. The stand-ins keep the export
  names of their modules (`validateComponentStubExports` compares the two name
  sets and fails the build when the stub is missing one), so the importers
  compile and link unchanged, and the real module — and the cloud credential
  readers behind it — stays out of the bundle. Signatures are the other half:
  `packages/coding-agent/test/component-stub-types.test.ts` asserts
  `Same<typeof stub, typeof module>` per stub and `Same<StubType, ModuleType>`
  per redeclared type, so a signature change on either side fails `tsc --noEmit`
  under `pnpm run check` instead of a `base` / `minimal` bundle at run time.
- `cloud-command-disabled.ts` throws "cloud chat is not included in this
  build"; `inline-completion-disabled.ts` throws "inline completion is not
  included in this build". Only `trimPrompt` keeps its real body (it is pure);
  `trimSuggestion` returns its input, `parseCompletionStream` and
  `parseCodeWhispererCompletion` return the empty string, and `completeInline`
  answers.
- `main.ts` checks `isBuildComponentEnabled("cloud")` before it dispatches the
  `cloud` subcommand and before it accepts `auth login --cloud`. Both then
  print the component error and exit 1, like the `webui` subcommand does; a
  silent stub throw would have been an unhandled rejection at the CLI top
  level.
- The webui server does not need its own gate: the `POST /completions` route
  already turns any thrown error into a 200 `{ text: "", error }` answer, so a
  build without the component reports the missing component there instead of
  an empty suggestion.

Source execution has no build define. The npm CLI bundle enables editor
integration through its selected build flavor.

## Alternatives considered

- **A runtime guard only (`isBuildComponentEnabled` in `main.ts` and the
  `/completions` route).** The smallest diff, and it would refuse the command.
  Rejected: both modules are imported statically, so esbuild keeps the cloud
  chat, the relay client, and the GitHub credential readers in every trimmed
  bundle. That is the failure [the build-flavors note](../process/2026-10-11-build-flavors-buildconfig.md)
  documents for `syntax-highlight`.
- **Gate only `cloud`, leave inline completion in every flavor.** The
  completion source is what pulls `cloud/github-auth.ts` into a build without
  the cloud chat, and the route is served only by the webui server, which
  `base` and `minimal` already drop. Rejected: the leftover code would be
  reachable only through a server the flavor does not carry, and the issue
  names both features.
- **Delete the cloud chat and inline completion from the tree.** Out of scope:
  the issue asks to limit them to `full`, not to remove them; `full` keeps
  both.
- **Group them under one `cloud` component.** They differ in where they are
  reached (a CLI subcommand, a webui route) and in what a flavor could want:
  a flavor without cloud might keep completion. Two switches cost one
  `buildconfig.json` entry and let either be re-enabled on its own.

## Consequences

- `base` and `minimal` lose the cloud chat, its relay and gRPC clients, and
  the GitHub credential readers; `full` is byte-for-byte unaffected. Measured on
  the base bundle: 12,915,203 B with the two components on, 12,845,009 B with
  them off, so 70,194 B (~69 KiB) leave the artifact.
- `nanopi cloud` and `nanopi auth login --provider openai --cloud` print a
  "not included in this build" error on a trimmed build. `POST /completions`
  answers 200 with the same message in `error` instead of an empty suggestion,
  so the VS Code extension logs the reason (its normal failure shape).
- A new module that a trimmed flavor should drop needs both a component entry
  and a stub: `validateComponentStubExports` catches a stub that loses an
  export, but not a component that a flavor's map forgets.
- The stubs are hand-written copies of their modules, guarded by two checks that
  do not overlap. `validateComponentStubExports` scans both files with a regex
  for `export` declarations and fails any build when a stub has lost an export
  name; `scripts/build-components.test.mjs` runs it against the checked-in stubs,
  so a name added to a module fails the test run too (main added
  `parseCodeWhispererCompletion` to `inline-completion.ts` after this branch
  forked, and nothing before the bundle build noticed). It compares names, not
  types. `packages/coding-agent/test/component-stub-types.test.ts` covers the
  types with mutual `Same<A, B>` assertions (value exports via `typeof`, the four
  redeclared completion types one by one) under `pnpm run check`. Neither guard
  reaches the stub bodies, and the hole is not specific to these two components:
  `syntax-highlight`, `jiti-loader`, and `export-markdown` have the same
  hand-written stubs and no type assertion. The bodies for the helper exports
  (`trimSuggestion`, `parseCompletionStream`, `parseCodeWhispererCompletion`)
  are placeholders, so a trimmed build answers those differently.
- Verification: `scripts/buildconfig.test.mjs` pins the flavor matrix,
  `scripts/build-components.test.mjs` that the aliasing picks the stand-ins and
  the checked-in stubs still export every module name,
  `packages/coding-agent/test/component-stub-types.test.ts` that the stand-ins
  type-check against their modules, and
  `packages/coding-agent/test/full-only-components.test.ts` the `main.ts` gates
  and the stub errors. Building `base` and checking the artifact for the cloud
  and completion strings is the end-to-end check.
