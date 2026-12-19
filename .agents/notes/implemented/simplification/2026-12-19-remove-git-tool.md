# Agent Note: Remove the git tool

Status: implemented

## Problem

The `git` tool from `pi-git-tools` was declared on every request in the `full` and `plugin` flavors: 411 tokens of name, description, and a nine-field action router, plus 21 tokens of prompt snippet, measured with `countTextTokens` over the real definition. That made it the second most expensive module tool after `subagent` (850). Every action it offered — `status`, `diff` in raw mode, `log`, `branch` — is a `git` invocation the `bash` tool already runs, with the same output truncation. Only `action=diff` with `mode=reading` was not replaceable: it spawns a subagent per chunk, has that subagent submit remove/fold/replace line coordinates, and compiles a faithful diff through the vendored `show-me-the-meat` port.

## Decision

`pi-git-tools` is deleted. The module directory, its `module/pi-git-tools` build component, its `moduleBundles` entry, the `base` and `minimal` flavor switches, the registry import and `BUILTIN_MODULES` entry, and the vendored-path exclusions in `biome.json`, `tsconfig.json`, `packages/coding-agent/tsconfig.build.json`, `packages/coding-agent/vitest.config.ts`, and `scripts/check-ts-relative-imports.mjs` go with it. `packages/coding-agent/test/tool-merge.test.ts` keeps only its `web` cases, and `packages/coding-agent/test/pi-extensions-port.test.ts` drops the git-log and diff-chunking cases that imported `parseGitLog`, `sizeOk`, and `splitForChunking`. A session that remembered the tool sees only the current tool list; no alias is kept.

This note supersedes the git half of [Git and web research use one name each](2026-11-27-git-and-web-tool-merge.md) and all of [Meat is a git diff mode, not a second tool](2026-11-28-meat-merged-into-git.md). The web half of the first still holds.

## Alternatives considered

- **`defaultActive: false` on the tool**, the pattern `mcp-lite` uses for raw MCP tools. Rejected: it keeps the module, its build component, the vendored compiler, and the reading diff's dependency on `pi-subagent-mini` alive for a tool that is only occasionally worth activating, and the declaration leaves the prompt only while nothing activates it.
- **Trim the schema to `action`, `target`, and `mode`.** Rejected: it roughly halves the cost but keeps paying it on every request, and what remains is still a router over `git` subcommands that `bash` already reaches.
- **Fold `mode=reading` into the `read` tool.** Rejected: the compiler lives under `src/modules/pi-git-tools/src/vendor/`, so `core/tools/read.ts` would import a module while every existing import runs the other way; `read`'s `execute` receives `ModuleContext`, which has no `executeTool` to spawn the subagent, and a built-in tool created without a context factory gets no context at all; and `read` ships in every flavor while the reading diff needs `pi-subagent-mini`, which `base` and `minimal` drop.

## Consequences

- Breaking: the `git` tool and `git action=diff mode=reading` are gone. The faithful reading diff has no replacement; raw diffs come from `bash`.
- Every request in `full` and `plugin` stops carrying about 411 declaration tokens and 21 prompt tokens.
- No other module called the tool: the `ctx.executeTool` callers are `batch`, `mcp-lite`, and the reading diff's own `subagent` spawn. `review-prompt`, `pi-simplify`, `footer-data-provider`, `pi-rewind`, `pi-subagent-mini`, and `build-version` spawn `git` themselves and are unaffected.
- The vendored port (`compiler.ts`, `diff.ts`, `imports.ts`, `rubric.ts`, `string-enum.ts`) is deleted with the module; it stays recoverable from history, not as a maintained copy.

## Verification

- `validateFlavorModules` from `scripts/buildconfig.mjs` passes against `readBuiltinModuleNames`, so the components, `moduleBundles`, and `BUILTIN_MODULES` stay in sync after the removal.
- `pnpm run check` and the vitest suites were not run: this checkout has no `node_modules` and no `pnpm`.
