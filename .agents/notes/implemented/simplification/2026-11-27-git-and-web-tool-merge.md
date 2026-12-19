# Agent Note: Git and web research use one name each

Status: implemented

Ref: shinytale/nanopi#852

> The `git` half of this note was later superseded by [Remove the git tool](2026-12-19-remove-git-tool.md); the `web` half still holds.

## Problem

Issue #852 started from the size of `Tools definition` in `/context`. The default build exposed four git tools (`git_status`, `git_diff`, `git_log`, `git_current_branch`), two web tools (`web_search`, `read_page`), and two DeepWiki tools (`deepwiki_wiki_structure`, `deepwiki_ask_question`). The user asked to merge the git tools, merge the web tools, and fold DeepWiki into websearch.

These names are not just labels in the tool list. Each one carries a repeated name, description, and outer schema on every request. More importantly, the model has to choose between names that describe the same capability at a different granularity.

## Decision

`pi-git-tools` now registers one `git` tool. `action` selects `status` (default), `diff`, `log`, or `branch`; `cwd` stays at the top level, and the fields used by only one branch (`max_lines`, `target`/`base`/`max_bytes`/`mode`, `limit`) stay optional in the same object. `git` keeps every earlier output cap. Issue #870 later removed the separate `meat` tool: `git action=diff` takes `mode=raw|reading`, where `reading` compiles a faithful diff from a subagent's line-coordinate plan. The compiler, chunker, rubric and import mask moved into `src/modules/pi-git-tools/src/vendor/`, and the `pi-meat` module plus its build component were deleted.

`websearch` now registers one `web` tool. `action` selects `search` (default) or `fetch`. Search and fetch keep the engine chain, failover, and key cooldown. The `wiki_structure` and `ask_repo` actions, the DeepWiki JSON-RPC client, and `/deepwiki` were removed later by [Remove DeepWiki research](../simplification/2026-11-27-remove-deepwiki.md) (issue #861); the tool-merge decision of one name per capability still holds.

The `pi-deepwiki` module is gone. Its component, bundle entry, flavors, vendored-path exclusions, and import in `src/modules/index.ts` are removed with it, so `--modules pi-deepwiki` is no longer a valid selector. `full` still carries the web research tool through `module/websearch`; `base` and `minimal` still exclude it.

No aliases are kept. A session that remembered `git_diff` or `deepwiki_ask_question` sees only the current tool list.

## Alternatives considered

- **Keep the modules and tools, only trim descriptions.** Cheapest and zero behavior risk. Rejected: the earlier [LSP query merge](../feature/2026-10-27-lsp-query-merge.md) found that description trimming does not remove the model's choice between two names, which is the problem the user raised here.
- **Merge git and web into one `research` tool.** Fewer names still. Rejected: git is local, read-only, and bounded by `cwd` and patch bytes; web is open-world and bounded by engine failover. One schema would put unrelated failure modes in the same action router and make the default action ambiguous.
- **Keep `pi-deepwiki` as a module but set `defaultActive: false` on its tools.** This would remove the tools from the default list without moving code. Rejected: it leaves a third module and a separate build switch, and the user asked for DeepWiki to be part of websearch, not merely hidden.

## Consequences

- Active tool names for these capabilities drop from eight to two. The cost is two larger schemas: branch-only fields are no longer enforced by TypeBox per tool, so missing fields are checked in `execute` and reported as text. If action confusion shows up in tool errors or retries, split the action back into a named tool.
- `/deepwiki` was removed later by [Remove DeepWiki research](../simplification/2026-11-27-remove-deepwiki.md) (issue #861).
- `git` with `action=diff` and `mode=reading` still depends on `pi-subagent-mini`; without it, the tool reports the missing dependency instead of silently returning a raw diff. The raw mode stays available with no subagent.
- `packages/coding-agent/test/tool-merge.test.ts` covers the registered tool names, git dispatch, reading-mode dependency error, and missing-field errors.

## Verification

- `pnpm run check`
- `node ./test.mjs`
- `packages/coding-agent/test/tool-merge.test.ts` passes with five cases.
- `packages/coding-agent/test/builtin-modules-startup.test.ts` loads the built-in set without startup errors.

The earlier [pi-extensions port note](../feature/2026-11-26-pi-extensions-port.md) owns the original module split. Its tool-surface decisions are superseded by this note; its constraints about subagents, CLI aliases, and output compaction still stand. The [meat merge note](../simplification/2026-11-28-meat-merged-into-git.md) (issue #870) supersedes the tool split between git and meat.
