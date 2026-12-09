# Agent Note: unchanged-read hashing must not call ReadOperations.readFile()

Status: implemented

## Problem

The unchanged-read guard added in [hard guard against re-reading unchanged files](../feature/2026-12-07-read-unchanged-short-circuit.md) fingerprinted a full file with `ReadOperations.readFile()`. That method loads whole files into memory, which violates the streaming contract that `packages/coding-agent/test/tool-streaming-reads.test.ts` enforces with operations that throw on any `readFile()` call. Two of its tests failed after the guard landed.

Worse, the recorded hash was computed for every full read even when no session view existed, so a normal read with custom operations paid for a whole-file buffer it never used.

## Decision

`packages/coding-agent/src/core/tools/read.ts` chooses the hash source from `ReadToolOptions.hashStrategy`. The local filesystem defaults to `"ops"` and keeps using `ops.readFile()`; custom operations default to `"stream"` and use `hashFileSha256()` from `packages/coding-agent/src/core/tools/file-hash.ts`, which walks the file through a stream and never holds the whole buffer. When `hashStrategy: "stream"` cannot hash, the guard skips suppression instead of reading whole files as a fallback.

Hashing only runs when a session view actually needs comparison or recording: on a candidate re-read with a matching view, and after a full read only when a session id is present. Reads without a view no longer allocate a buffer at all.

`packages/coding-agent/test/sku-prompt-budget.test.ts` pins base from 1226 to 1249 tokens. The `full` parameter added with the unchanged-read guard contributes 23 tokens to the read declaration. The pin is a reading of the day, so it moves with a deliberate declaration change. `minimal` has no read tool and stays at 318.

## Alternatives considered

- **Always use `ops.readFile()` for hashing.** This is what broke the streaming tests. Remote operations cannot afford a whole-file buffer, and the throwing operations in the streaming test are the contract that caught it.
- **Always stream by path.** The local filesystem already supplies `readFile()`, and remote `ReadOperations` may point at a path the local process cannot open. Defaulting to stream would silently stop deduplicating those sessions. Keeping `"ops"` as the local default preserves the existing behavior.
- **Drop unchanged-read dedup when custom operations are configured.** That would fix the tests but remove a token-saving guard from every remote session. Streaming the hash keeps the guard where the path is local and degrades safely where it is not.
- **Leave the budget pin red as an expected failure.** A red budget test says nothing about the change under review. Updating the pin to the measured value records the deliberate 23-token cost of the `full` field.

## Consequences

- Text reads with custom operations no longer call `readFile()` just to hash. The two streaming tests pass, and the unchanged-read short-circuit still works for local paths.
- A remote custom operation that cannot be hashed locally will not suppress repeated reads. That is the safe direction: the model may see duplicate text, but no whole-file buffer is forced on the remote layer.
- Hashing stops on reads with no session view, removing one whole-file buffer per ordinary full read on the default path.
- The base SKU pin rises by 23 tokens to cover the `full` parameter. It stays above the 900-token target and `minimal` is unchanged.

## Testing

`packages/coding-agent/test/tool-streaming-reads.test.ts` adds a full-read case using operations that throw on `readFile()`, asserting both the text and the unchanged short-circuit. The byte-limit and trailing-newline cases now pass again. `packages/coding-agent/test/read-unchanged.test.ts` still covers hashing, invalidation, and abort cleanup. `pnpm run check` and `node ./test.mjs` pass with no failures.

## Related

[The four P2 gaps a later static review found](2026-12-09-codebase-review-p2-fixes.md) revisits the
same local-vs-backend split for text paging: `ReadOperations.textOnlyThroughReadFile` is what lets a
remote backend page its own bytes, while the default keeps the streaming reader this note relies on.

