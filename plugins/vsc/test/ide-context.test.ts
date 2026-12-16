import assert from "node:assert/strict";
import test from "node:test";
import { buildIdeContext, MAX_IDE_CONTEXT_FILES } from "../src/ide-context.ts";

// The shell answers the CLI child's `GET /ide/context` with the editor's open
// files, computed per request. These cases cover the snapshot shape; the HTTP
// half is in ide-channel.test.ts.

test("the active file comes first and duplicates collapse", () => {
	assert.deepEqual(buildIdeContext(["src/a.ts", "src/b.ts"], "src/b.ts"), {
		files: ["src/b.ts", "src/a.ts"],
		active: "src/b.ts",
	});
	assert.deepEqual(buildIdeContext(["src/a.ts", "src/a.ts"], undefined), { files: ["src/a.ts"] });
});

// An empty list is a snapshot too: the CLI asks on every run and an empty list
// is what leaves its prompt without the `<ide_context>` section.
test("closing every editor answers an empty list", () => {
	assert.deepEqual(buildIdeContext([], undefined), { files: [] });
	assert.deepEqual(buildIdeContext([], "src/gone.ts"), { files: [] });
	// An active file the list does not carry is dropped, not sent as a dangling name.
	assert.deepEqual(buildIdeContext(["src/a.ts"], "src/gone.ts"), { files: ["src/a.ts"] });
});

test("the list is capped at what the CLI accepts", () => {
	const files = Array.from({ length: MAX_IDE_CONTEXT_FILES + 5 }, (_, index) => `f${index}.ts`);
	assert.equal(buildIdeContext(files, undefined).files.length, MAX_IDE_CONTEXT_FILES);
});
