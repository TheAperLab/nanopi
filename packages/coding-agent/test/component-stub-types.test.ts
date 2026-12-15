import { describe, expect, test } from "vitest";
import type * as CloudCommand from "../src/cli/cloud-command.ts";
import type * as CloudCommandStub from "../src/cli/cloud-command-disabled.ts";
import type * as InlineCompletion from "../src/core/inline-completion.ts";
import type * as InlineCompletionStub from "../src/core/inline-completion-disabled.ts";
import { trimPrompt } from "../src/core/inline-completion-disabled.ts";

// Issue #1120: the two component stubs are hand-written copies of their
// modules. `validateComponentStubExports` (scripts/build-components.mjs) only
// compares the export names a regex finds, and every importer reads its types
// from the real module (the alias swaps only the file the bundle links), so a
// signature change in `cloud-command.ts` or `inline-completion.ts` compiles and
// ships against a stale stub. These assertions are checked by `pnpm run check`
// (`tsc --noEmit` covers `packages/*/test`), so a drift fails the commit instead
// of a `base` / `minimal` build at run time.

/** Both directions, so neither a stale stub nor a stale module side passes. */
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

type _CloudStubValues = Assert<Same<typeof CloudCommandStub, typeof CloudCommand>>;
type _CompletionStubValues = Assert<Same<typeof InlineCompletionStub, typeof InlineCompletion>>;

// `typeof` covers the value exports only, so the four types the completion stub
// redeclares are compared one by one.
type _CompletionSourceSetting = Assert<
	Same<InlineCompletionStub.CompletionSourceSetting, InlineCompletion.CompletionSourceSetting>
>;
type _CompletionRequest = Assert<Same<InlineCompletionStub.CompletionRequest, InlineCompletion.CompletionRequest>>;
type _CompletionResult = Assert<Same<InlineCompletionStub.CompletionResult, InlineCompletion.CompletionResult>>;
type _CompletionDeps = Assert<Same<InlineCompletionStub.CompletionDeps, InlineCompletion.CompletionDeps>>;

describe("component stubs keep their modules' signatures", () => {
	test("the completion stub's trimming helper keeps its real body", () => {
		expect(trimPrompt("a", "b")).toEqual({ prefix: "a", suffix: "b" });
	});
});
