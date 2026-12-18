# Agent Note: trimmed flavors leaked component code

Status: implemented

## Problem

The resolved component maps in `buildconfig.json` were correct, but several
components had no build-time substitution, so trimmed flavors still shipped the
larger flavor's code:

- `webui` was checked only by the `webui` subcommand in `main.ts` and by the
  single-file asset packer; `modes/index.ts` statically re-exported
  `webui-server.ts`, so base and minimal still bundled the whole server.
- `export-html` was checked at runtime inside `export-html/index.ts`, and
  `main.ts`, `agent-session.ts`, and `tool-renderer.ts` imported it
  statically; minimal still bundled the renderer and tool renderer.
- `embedded-code` was guarded by a runtime constant in
  `shell-embedded-code.ts`; base and minimal still carried the scanner.
- `plugin` draft approval in `packages/extra` (`acceptContent`,
  revised-content handling and preview routes) and the
  coding-agent tool hooks were runtime-only or unguarded, so full/base still
  carried editable-draft code.

## Decision

Give every code-carrying component a build-time substitution or a foldable
boolean guard:

- `scripts/build-components.mjs` maps `webui` to
  `webui-server-disabled.ts`, `export-html` to both
  `export-html/index-disabled.ts` and `tool-renderer-disabled.ts`, and
  `embedded-code` to `shell-embedded-code-disabled.ts`. A component may now
  map to an array of module/stub pairs; `validateComponentStubExports` checks
  every pair.
- `scripts/esbuild-shared.mjs` injects `NANOPI_BUILD_PLUGIN` as a real boolean
  define (`"true"`/`"false"`). Extra and coding-agent guard editable-draft
  blocks with the inline expression
  `typeof NANOPI_BUILD_PLUGIN === "undefined" || NANOPI_BUILD_PLUGIN`; esbuild
  folds the condition and removes the draft methods/branches from full, base,
  and minimal single-file artifacts. Source execution leaves the define absent.
  The npm CLI selects the `plugin` flavor so its bundle defines the flag as true.
- The extra draft-staging methods are installed conditionally on the prototypes.
  Ordinary approvals in `full` carry the path and version of a supported file
  from the permission prompt. The write or edit checks that version inside the
  file's mutation queue. This path uses the bounded file read and hash without
  generating a diff.

## Alternatives considered

- **Only add runtime flags for the missing components.** Rejected: the static
  imports still keep the webui server, export-html renderer, embedded-code
  scanner, and draft methods in trimmed artifacts; this is the leak being fixed.
- **One shared `PLUGIN_ENABLED` top-level constant in extra.** Rejected: esbuild
  minification folded the value to `!1` but did not eliminate branches that
  referenced the top-level binding in the bundled extra chunks; the inline
  boolean expression is folded at each condition.
- **Strip the draft state with a whole extra-module stub.** Rejected: the extra
  module also owns run modes and permission gating that base keeps; only the
  draft methods and tool hooks are plugin-only.

## Consequences

- Full no longer bundles `inline-completion`, `plugin` draft methods/routes, or
  webui plugin helpers; base drops `webui`, plugin, cloud, OAuth, sidecars, and
  `embedded-code` code; minimal additionally drops `export-html` renderers,
  export-markdown, syntax highlighting, jiti, and the extra module.
- Source execution and default npm bundles keep the editor capabilities.
  Each CLI takes WebUI assets from its own flavor directory. Standalone and npm
  bundle packaging build the matching WebUI export when it is absent. The npm
  bundle replaces the installed WebUI before publishing the launcher for the
  selected flavor.
- A build without plugin support returns HTTP 409 for a permission answer with
  revised text. The associated permission remains pending for another answer.
- `scripts/build-components.test.mjs` still checks the real stubs against their
  modules; `scripts/buildconfig.test.mjs` pins the full/base/minimal isolation
  invariants and `scripts/esbuild-shared.test.mjs` pins the boolean define.

## Verification

`node --test scripts/build-components.test.mjs scripts/esbuild-shared.test.mjs`,
`node --import ./ts-import.mjs scripts/buildconfig.test.mjs`,
`packages/extra` 211 tests, `packages/coding-agent/test/webui-ide-context.test.ts`
and `packages/coding-agent/test/tools.test.ts` (133 tests), and `pnpm run check`. Built
`full`/`base`/`minimal`/`plugin` single-file artifacts and grepped for
`acceptContent`, `nanopi webui listening`,
`exportFromFile`, `splitShellCommand`, and `/chat/permission/change`: only the
plugin artifact keeps the plugin routes/helpers, while full/base/minimal keep
only the expected stubs' error text.

The PR #84 follow-up is covered by `scripts/webui-assets.test.mjs` and the
ordinary approval cases in `packages/coding-agent/test/webui-ide-context.test.ts`.
