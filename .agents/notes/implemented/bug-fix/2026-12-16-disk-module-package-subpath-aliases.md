# Agent Note: Disk module hosts resolve workspace package subpaths

Status: implemented

## Problem

Loading a disk module that imports the host package failed in a source checkout:

```
Failed to load extension "/workspace/nanopi/.agents/extensions/prompt-url-widget.ts":
Cannot find module '/workspace/nanopi/packages/ai/src/index.ts/utils/retry'
```

The module imports `@nanopi/pi-coding-agent`, whose root graph reaches
`@nanopi/pi-ai/utils/retry` from `packages/coding-agent/src/core/settings-defaults.ts`.
`jitiAliases()` mapped `@nanopi/pi-ai` to the entry file
`packages/ai/src/index.ts`. jiti matches alias keys by package prefix and joins
the remainder onto the target, so the subpath became
`packages/ai/src/index.ts/utils/retry` instead of
`packages/ai/src/utils/retry.ts`. The same mismatch affects every workspace
package subpath imported through a disk module, including `@nanopi/pi-ai/compat`,
`@nanopi/pi-ai/providers/all`, and `@nanopi/pi-tui/layout-node`.

## Decision

For each sibling workspace package (`agent`, `ai`, `tui`), `jitiAliases()`
keeps the exact package alias to its entry file and adds a trailing-slash alias
from the package name to the directory containing that entry:

- `@nanopi/pi-ai` -> `packages/ai/src/index.ts` (or `dist/index.js`)
- `@nanopi/pi-ai/` -> `packages/ai/src` (or `dist`)

jiti strips the trailing slash when matching, sees the remaining subpath after
the package name, and joins it onto the tree directory. The directory comes
from `dirname(entry)`, so it follows the same source, built-sibling, or
installed-package entry that the exact alias chose.

The coding-agent package's own narrow subpaths (`modules`, `ui`) stay explicit
aliases: their exported filenames (`modules-api.ts`, `ui.ts`) do not mirror a
directory prefix in built layouts.

`packages/coding-agent/test/disk-modules.test.ts` loads a module file (not just
an extension entry) that imports `@nanopi/pi-ai/utils/retry` and asserts that
the value exists.

## Alternatives considered

- **Enable jiti's `tsconfigPaths`.** The root tsconfig paths resolve the
  subpaths correctly in a source checkout, but a compiled checkout and an
  installed package have no repository tsconfig; the loader would still need
  path aliases for the two shipped layouts.
- **Add an explicit alias for each known subpath.** Package exports include
  wildcards (`providers/*`, `api/*`, `utils/*`), so the list would drift as
  files and importers move. A prefix alias covers every subpath in the same
  tree.
- **Change host source imports to root-only imports.** This would avoid the
  path through jiti only for the host's own imports, while any disk module
  importing a documented subpath would still hit the same alias bug.

## Consequences

- Disk modules resolve workspace package entry points and subpaths in source
  checkouts, built siblings, and unbundled installs.
- The bundled runtime is unchanged: it answers bare imports from
  `virtual-modules.ts` and does not use the path alias table. See
  [the npm bundle note](./2026-11-07-npm-bundle-loads-disk-modules.md).
- A workspace package with a layout where subpaths do not mirror the entry
  directory needs its own explicit aliases, like coding-agent's `modules` and
  `ui`.
