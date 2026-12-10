# Agent Note: WebUI workspace module settings

Status: implemented

## Problem

On startup the CLI copied the effective `modules.disabled` list into the
loader's explicit overrides. WebUI carries loader options across a workspace
change. A destination project with `modules.disabled: []` therefore kept the
launch workspace's disabled modules. The MCP settings panel also showed
configured servers when the workspace had skipped `mcp-lite`.

## Decision

The resource loader reads `modules.disabled` from the destination runtime's
`SettingsManager`. The CLI passes the module candidates, and explicit SDK
`disabledModules` overrides still apply when callers supply them. This keeps
the [module switch](../feature/2026-12-01-settings-json-module-switches.md) and
its [pre-trust load](2026-12-02-modules-disabled-pretrust-bootstrap.md) under
the same loader.

`GET /mcp/status` lists the configured servers when the current workspace
loaded `mcp-lite`. The unavailable reason distinguishes a build without the
module from a workspace runtime that has not loaded it. This extends the
[configuration-only status endpoint](2026-11-08-webui-dead-endpoints-and-cd-semantics.md).
The panel requests a fresh snapshot when opened or after a workspace change.

## Alternatives considered

- **Clear the previous loader's override during `/cd`.** This would fix the
  CLI trace locally. An SDK host can pass an intentional override in that
  same option, and WebUI needs to carry it to the next workspace.
- **Check the settings list in the MCP status handler.** This could report
  config-disabled modules without consulting the registry. The loaded modules
  also account for `--modules` and initialization failures, so their names
  are a better source for availability.

## Consequences

- A destination workspace can replace the inherited settings list. The CLI's
  module selection and any explicit SDK overrides still determine which
  factories are eligible.
- The settings page makes another local request when reopened. The snapshot
  describes configuration and module availability, and never opens an MCP
  connection.
- `packages/coding-agent/test/webui-cd-and-mcp-status.test.ts` drives the CLI
  launch and `/cd` over HTTP, checking the disabled response before the move
  and server visibility after the destination settings allow the module.
