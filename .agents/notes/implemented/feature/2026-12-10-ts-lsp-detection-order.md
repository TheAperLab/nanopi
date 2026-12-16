# Agent Note: TypeScript LSP detection prefers tsgo, then tsrs

Status: implemented

## Problem

`pi-lsp-mini` probed `typescript-language-server --stdio` before every other
TypeScript LSP. A machine with several candidates installed always started the
same one, even when the user considered another one the preferred server. The
built-in order is the default selection; users who need a different order have
to override `servers[].command` in `~/.nanopi/agent/lsp.json`.

## Decision

The `typescript` server in `DEFAULT_SERVERS` now probes:

```
tsgo --stdio
tsrs --stdio
typescript-language-server --stdio
vtsls --stdio
```

`LspManager` already picks the first candidate on PATH in both `listServers()`
and `getClient()`, so the array order is the selection order. The README table
and TypeScript note state the same four commands.

## Consequences

- A machine with both `tsgo` and `typescript-language-server` installed now
  starts `tsgo`; removing it from PATH falls through to `tsrs`, then the old
  choices. Sessions with only the old servers are unaffected.
- A user who wants a different order can still set `command` for `id:
  "typescript"` in `~/.nanopi/agent/lsp.json`; the note in the README about
  explicit configuration remains accurate.
- This changes which process answers LSP requests. It does not change tool
  names, request shapes, diagnostics handling, or the existing `tsserver`
  warning: raw `tsserver --stdio` is still not LSP.

## Alternatives considered

**Keep `typescript-language-server` first for compatibility.** No: the default
is a preference, and the requested order fixes it globally. Users needing the
old default keep using the config override.

**Add a separate setting for candidate order.** No: `servers[].command` already
supports an ordered list, and a second setting would create two sources of
truth for the same choice.
