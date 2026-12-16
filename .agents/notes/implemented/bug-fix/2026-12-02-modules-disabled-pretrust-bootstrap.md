# Agent Note: modules.disabled before project trust

Status: implemented

Ref: shinytale/agent/nanopi#966

## Problem

`modules.disabled` appeared to do nothing for modules the CLI loads before the
project-trust decision. `DefaultResourceLoader.reload()` called
`loadModulesOnce()` to give `project_trust` handlers a module registry, and that
call cached its result. Trust was resolved afterwards, so the merged global and
project settings were never consulted by the loader. The CLI's own
`disabledModules` option also skipped that bootstrap load, but SDK and webui
callers that construct a loader directly had no such option at all. A throwing
factory therefore ran even when its name was in `modules.disabled`, producing a
`Failed to load extension` diagnostic on startup.

## Decision

`DefaultResourceLoader` now derives the disabled set from its own
`SettingsManager` on every load, merged with any explicit `disabledModules`
option. The pre-trust pass is a bootstrap: it reloads global settings, honours
only global disables (project settings are not trusted yet), and resolves
project trust. Its module instances are then disposed and the authoritative
load runs after trust with the merged settings. Because the bootstrap no longer
marks modules as loaded, disk modules join the final load as before.

## Alternatives considered

- **Pass the merged list into `loadModulesOnce()` before the bootstrap.** Rejected:
  project settings are deliberately invisible until the trust decision is made;
  reading them earlier would execute code from an untrusted project.
- **Keep the bootstrap result and unload only the disabled factories.** Rejected:
  the loader has no registry reconciliation at this point, and a factory that
  ran already produced side effects outside the registry. Discarding the whole
  bootstrap avoids replaying that class of bug.
- **Fix only `main.ts`.** Rejected: the same loader is used by SDK callers and
  the webui's cwd-bound services; the switch has to live in the loader.

## Consequences

- A project-level `modules.disabled` entry now prevents its module factory from
  running, including the pre-trust pass; global entries keep working before trust.
- SDK callers that pass a `SettingsManager` get the same switch without passing
  `disabledModules` themselves.
- Pre-trust factories run twice on an untrusted project with trust handlers:
  once as bootstrap, once for the real load. Modules with side effects outside
  their `dispose()` hook must tolerate that. This follows the existing rule
  that modules are code and trusted by construction.
- Regression tests live in `packages/coding-agent/test/builtin-modules-startup.test.ts`
  and cover the project-disabled pre-trust path and the SDK path.
