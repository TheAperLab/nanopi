# Agent Note: settings.json module switches

Status: implemented

Ref: shinytale/agent/nanopi#952

## Problem

The CLI already had two ways to drop a component: build flavors remove a
module's code, and `--modules` narrows the set for one run. Neither lets a user
keep a full binary but leave LSP, MCP, todo, subagents, or any other module out
of every session. The extra module's `subsystems` switches only hide tools that
were already registered, so their flags, commands, prompts, and event handlers
still ran.

## Decision

`modules.disabled` in `settings.json` is a list of module names. A named
module is skipped before its factory runs, for built-in and disk modules alike;
an unlisted module stays enabled. Each loader reads the current runtime's
`SettingsManager`, so a resumed session or a WebUI workspace change uses the
destination project's trusted settings. See
[WebUI workspace module settings](../bug-fix/2026-12-10-webui-workspace-module-settings.md).
`--modules` still narrows the build's set and cannot re-enable a disabled name.

The filter lives in `DefaultResourceLoader.loadModulesOnce` and
`withDiskModules`, at the point where module objects enter the registry. The
pre-trust bootstrap has its own load pass; see
[modules.disabled before project trust](../bug-fix/2026-12-02-modules-disabled-pretrust-bootstrap.md).
Doing it before `loadModules()` keeps a disabled factory from registering tools,
commands, flags, or handlers, and keeps the module out of `getModuleNames()`,
which subagents inherit.

## Alternatives considered

- **Reuse the extra module's `subsystems` switches.** Rejected: those switches
  are applied after registration and only alter the active tool list. They
  cannot drop a module's prompt guidelines, slash commands, or process-wide
  hooks, and they live in a different settings file from the one the issue
  names.
- **Filter only the built-in list in `main()`.** Rejected: disk modules would
  still load, and SDK callers using `DefaultResourceLoader` directly would get
  no switch at all. Putting the filter in the loader covers both sources and
  every runtime the CLI creates.
- **Add a third value to the build flavors.** Rejected: a flavor changes the
  shipped artifact. The request is for a user-level setting on an existing
  binary, including mixed cases where a project only wants some components off.

## Consequences

- A disabled module contributes no tools, commands, flags, event handlers, or
  provider registrations to a session; a typo in a name is ignored.
- Project settings can disable a module only after the project is trusted, as
  with other project settings. Global settings apply before trust.
- `modules.disabled` is additive to `modules.hotReload` and to `--modules`.
- `packages/coding-agent/test/builtin-modules-startup.test.ts` pins a throwing
  factory being skipped, `--modules` not overriding a disabled name, and disk
  modules being skipped too.
