# Agent Note: WebUI workspace module settings

Status: implemented

## Problem

On startup the CLI copied the effective `modules.disabled` list into the
loader's explicit overrides. WebUI carries loader options across a workspace
change. A destination project with `modules.disabled: []` therefore kept the
launch workspace's disabled modules. The MCP settings panel also showed
configured servers when the workspace had skipped `mcp-lite`. The workspace
hop also treated each new directory as trusted by default. A saved session
link changes the browser's workspace independently of the server's default
session. A model catalog error at startup can leave the browser without
workspace metadata. MCP startup and status also read project files after a
trust rejection. An in-memory browser session has no saved metadata, so its
MCP settings become unreachable after the default workspace moves.

## Decision

The resource loader reads `modules.disabled` from the destination runtime's
`SettingsManager`. The CLI passes the module candidates, and explicit SDK
`disabledModules` overrides still apply when callers supply them. This keeps
the [module switch](../feature/2026-12-01-settings-json-module-switches.md) and
its [pre-trust load](2026-12-02-modules-disabled-pretrust-bootstrap.md) under
the same loader.

When WebUI opens a different workspace, the CLI's approval override, the
destination trust store entry, and the normal headless trust policy determine
whether project settings apply. The resource loader runs its trust pass before
merging those settings and loading the session modules. A project with only
MCP config still requires a trust decision. Session startup and the WebUI
snapshot pass the workspace's trust decision to the same MCP config reader.
An untrusted workspace keeps user-level servers and absolute includes from
the user's file. Project overrides and workspace-relative discovery require
trust. The CLI can still inspect project config without opening connections.

`GET /mcp/status` accepts the browser's `project_hash`. The server checks the
current workspace and pooled runtimes before scanning saved session metadata.
The pool stores the workspace hash alongside the pending runtime so a status
request can skip sessions opening in other workspaces. The endpoint reads the
matching runtime's loaded modules. For a saved session with no runtime, it
checks the module candidates and trusted settings without starting modules or
running trust hooks. This extends the
[configuration-only status endpoint](2026-11-08-webui-dead-endpoints-and-cd-semantics.md).
The panel requests a fresh snapshot when opened or after a workspace change.
If startup leaves the project unset, it requests the default workspace's status.

## Alternatives considered

- **Clear the previous loader's override during `/cd`.** This would fix the
  CLI trace locally. An SDK host can pass an intentional override in that
  same option, and WebUI needs to carry it to the next workspace.
- **Check the settings list in the MCP status handler.** This could report
  config-disabled modules without consulting the registry. The loaded modules
  also account for `--modules` and initialization failures, so an existing
  runtime supplies availability from its registry.
- **Resume the saved session to inspect its registry.** This would give the
  same answer as a live session. Resuming runs module lifecycle hooks, which
  can open MCP connections while the user is only viewing settings.
- **Disable `mcp-lite` when trust is denied.** This would keep project servers
  from starting but would also block user-level servers. Filtering the config
  sources gives session startup and status the same list.

## Consequences

- A trusted destination can replace the inherited settings list. The CLI's
  module selection and explicit SDK overrides also determine factory eligibility.
- The settings page makes another local request when reopened. The snapshot
  describes configuration and module availability without opening an MCP
  connection. A saved workspace can require a metadata scan, and its snapshot
  can only reflect configuration until module initialization has run.
- `packages/coding-agent/test/webui-cd-and-mcp-status.test.ts` drives the CLI
  launch and `/cd` over HTTP for trusted and rejected destinations. It also
  checks saved workspace status without starting a runtime and finds an
  in-memory session after a workspace change.
- `packages/coding-agent/test/mcp-config-bom.test.ts` checks the config read
  paths with and without project trust.
- `packages/webui/test/settings-mcp.test.ts` checks the panel's requests with
  a workspace and with missing startup metadata.
