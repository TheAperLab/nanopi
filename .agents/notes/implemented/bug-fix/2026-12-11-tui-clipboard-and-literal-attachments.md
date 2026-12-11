# Agent Note: TUI clipboard prebuild and literal attachment completion

Status: implemented

## Problem

On Linux ARM64 the shipped clipboard add-on referenced `xcb_connect` without
declaring its shared library. The first native clipboard read exited in the
dynamic loader. Separately, `@[` submitted an
unterminated character class to `fd`, so users could not complete `[slug]`.

## Decision

The Linux ARM64 prebuild is regenerated with the existing linker flags. Both
Linux prebuilds declare `libxcb.so.1`. The worker test uses the allocator hooks
in the shared clipboard header to count both the normal completion and the
late timeout cleanup paths. Attachment search escapes a one-segment query
using the same literal matching rule as a multi-segment path.

## Alternatives considered

- Preload libxcb in the launcher. It can supply the symbol, but other package
  entry points load the add-on too. The dependency belongs to the artifact.
- Pass `--fixed-strings` for every `fd` query. It makes a one-segment query
  literal, but full paths use a separator pattern that accepts both slash
  styles. Escaping the segments lets the same invocation handle both inputs.

## Consequences

The ARM64 add-on was built with Debian GCC 16.2.0-5 and libxcb headers 1.17.0.
Its SHA-256 is `7b0ce6f310c9ea97a74be02312be502a192862dd2f06e14d8051a7cafce6e423`.
The loader test inspects the linked library on Linux when `readelf` is present.
The X11 fixture separately exercises the loaded add-on. The tests are
`packages/tui/test/native-clipboard-linux.test.ts` and
`packages/tui/test/autocomplete.test.ts`.
