import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { MAX_ACCEPTED_CHARS, withAcceptedContent } from "../src/accepted-change.ts";
import { PermissionBroker } from "../src/permissions.ts";

// Issue #1132: a diff view in the editor can approve a change the user corrected
// before accepting it. The text arrives with the card's answer and is substituted
// into the call's arguments, so the tool still writes the file — the accepted
// text replaces what the model wrote, and a text that cannot be applied is a
// refusal rather than a silent fallback to the model's version.

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function workdir(): string {
	const directory = mkdtempSync(join(tmpdir(), "nanopi-accepted-"));
	directories.push(directory);
	return directory;
}

describe("withAcceptedContent", () => {
	test("write takes the accepted text as its body", () => {
		const cwd = workdir();
		const result = withAcceptedContent("write", { path: "note.txt", content: "model\n" }, "user\n", cwd);
		expect(result).toEqual({ ok: true, args: { path: "note.txt", content: "user\n" } });
	});

	test("edit becomes one replacement of the whole current file", () => {
		const cwd = workdir();
		writeFileSync(join(cwd, "note.txt"), "alpha\r\nbeta\r\n", "utf8");
		const result = withAcceptedContent(
			"edit",
			{ path: "note.txt", edits: [{ oldText: "beta", newText: "gamma" }] },
			"alpha\ndelta\n",
			cwd,
		);
		expect(result).toEqual({
			ok: true,
			args: {
				path: "note.txt",
				edits: [{ oldText: "alpha\nbeta\n", newText: "alpha\ndelta\n" }],
			},
		});
	});

	test("edit reads a BOM file without the BOM, and the accepted LF text stays LF", () => {
		const cwd = workdir();
		writeFileSync(join(cwd, "note.txt"), "\uFEFFalpha\n", "utf8");
		const result = withAcceptedContent("edit", { path: "note.txt", edits: [] }, "beta\r\n", cwd);
		expect(result).toEqual({
			ok: true,
			args: { path: "note.txt", edits: [{ oldText: "alpha\n", newText: "beta\n" }] },
		});
	});

	// PR #1139 review: the whole-file `oldText` was read with `readFileSync(...,
	// "utf8")`, while the edit tool itself decodes with `decodeFileForEdit`. A
	// UTF-16 file came back as U+FFFD from the former and the matcher could never
	// find it, so the accepted text was refused where the tool would have refused
	// the file itself. Decoding the same way makes the refusal say why.
	test("a file the edit tool cannot decode is refused with the tool's reason", () => {
		const cwd = workdir();
		writeFileSync(join(cwd, "utf16.txt"), Buffer.from("\uFEFFalpha\n", "utf16le"));
		const result = withAcceptedContent("edit", { path: "utf16.txt", edits: [] }, "beta\n", cwd);
		expect(result.ok).toBe(false);
		if (result.ok) throw new Error("unreachable");
		expect(result.reason).toContain("not valid UTF-8");
	});

	// PR #1139 review: a file whose last line has no terminator used to lose one
	// on every accept — the whole-file replacement replaced up to the last
	// character and the tool appended the new text's trailing newline as well.
	test("a file without a trailing newline keeps the accepted text's own ending", () => {
		const cwd = workdir();
		writeFileSync(join(cwd, "note.txt"), "alpha\nbeta", "utf8");
		const result = withAcceptedContent("edit", { path: "note.txt", edits: [] }, "alpha\ndelta", cwd);
		expect(result).toEqual({
			ok: true,
			args: { path: "note.txt", edits: [{ oldText: "alpha\nbeta", newText: "alpha\ndelta" }] },
		});
	});

	// PR #1139 review: the accepted text was applied over whatever the file held
	// by then. The model writing the same file again in the same turn, or another
	// process editing it, would be overwritten with no sign: the text was checked
	// against nothing. `shown` is the left side of the diff the user approved, and
	// the file has to still hold it.
	test("the accepted text is refused when the file moved since the diff was shown", () => {
		const cwd = workdir();
		writeFileSync(join(cwd, "note.txt"), "alpha\nbeta\n", "utf8");
		// Same as shown: applied.
		expect(
			withAcceptedContent("edit", { path: "note.txt", edits: [] }, "alpha\ndelta\n", cwd, "alpha\nbeta\n"),
		).toMatchObject({ ok: true });
		// The file was written again after the diff was drawn.
		writeFileSync(join(cwd, "note.txt"), "alpha\nbeta\ngamma\n", "utf8");
		const stale = withAcceptedContent(
			"edit",
			{ path: "note.txt", edits: [] },
			"alpha\ndelta\n",
			cwd,
			"alpha\nbeta\n",
		);
		expect(stale.ok).toBe(false);
		if (stale.ok) throw new Error("unreachable");
		expect(stale.reason).toContain("changed on disk");
	});

	// `write` overwrites the whole file, so a version nobody saw is even easier
	// to lose: the same check applies.
	test("a write is refused when the file moved since the diff was shown", () => {
		const cwd = workdir();
		writeFileSync(join(cwd, "note.txt"), "alpha\n", "utf8");
		writeFileSync(join(cwd, "note.txt"), "someone else\n", "utf8");
		const result = withAcceptedContent("write", { path: "note.txt", content: "model\n" }, "user\n", cwd, "alpha\n");
		expect(result.ok).toBe(false);
		// A creation the diff showed with an empty left side is still applied.
		expect(withAcceptedContent("write", { path: "fresh.txt", content: "model\n" }, "user\n", cwd, "")).toMatchObject({
			ok: true,
		});
	});

	test("a text that cannot be applied is a refusal, not the model's version", () => {
		const cwd = workdir();
		expect(withAcceptedContent("edit", { path: "gone.txt", edits: [] }, "x", cwd)).toMatchObject({ ok: false });
		writeFileSync(join(cwd, "empty.txt"), "", "utf8");
		expect(withAcceptedContent("edit", { path: "empty.txt", edits: [] }, "x", cwd)).toMatchObject({ ok: false });
		expect(withAcceptedContent("bash", { command: "echo hi" }, "x", cwd)).toMatchObject({ ok: false });
		expect(withAcceptedContent("write", {}, "x", cwd)).toMatchObject({ ok: false });
		expect(withAcceptedContent("write", { path: "a" }, "x".repeat(MAX_ACCEPTED_CHARS + 1), cwd)).toMatchObject({
			ok: false,
		});
	});
});

describe("PermissionBroker accepted content", () => {
	test("the text accepted with an allow answer is read once, by the call it belongs to", async () => {
		const broker = new PermissionBroker();
		const settled = broker.prompter({ callId: "call-1", toolName: "edit", summary: "edit note", args: {} });
		const pending = broker.pending;
		expect(pending?.requestId).toBeDefined();
		expect(broker.answer(pending!.requestId, "allow_once", "alpha\ndelta\n")).toBe(true);
		await expect(settled).resolves.toBe("allow_once");
		expect(broker.takeAcceptedContent("call-1")).toEqual({ content: "alpha\ndelta\n" });
		// Consumed: a second read finds nothing, so a later call cannot reuse it.
		expect(broker.takeAcceptedContent("call-1")).toBeUndefined();
	});

	// PR #1139 review: an empty string is a text the user can accept — emptying a
	// file in the right-hand side of the diff — not the absence of one. Dropping
	// it by length ran the model's version instead of the text the user approved.
	test("an empty accepted text is kept, so emptying a file is not read as no text", async () => {
		const broker = new PermissionBroker();
		const empty = broker.prompter({ callId: "call-empty", toolName: "write", summary: "write", args: {} });
		expect(broker.answer(broker.pending!.requestId, "allow_once", "")).toBe(true);
		await expect(empty).resolves.toBe("allow_once");
		expect(broker.takeAcceptedContent("call-empty")).toEqual({ content: "" });
	});

	// PR #1139 review: the text was only recorded when a prompt was answered, so
	// a call the gate lets through on its own (the tool was allowed for the
	// session, or the model judged its class) had no prompt whose answer could
	// carry the correction: it was dropped and the model's version ran. The text
	// is keyed by the call's id and can be filed with no prompt involved.
	test("a call that never prompts still takes the text the user accepted", async () => {
		const broker = new PermissionBroker();
		broker.acceptContent("call-5", "alpha\ncorrected\n");
		expect(broker.takeAcceptedContent("call-5")).toEqual({ content: "alpha\ncorrected\n" });
		expect(broker.takeAcceptedContent("call-5")).toBeUndefined();
		// An empty text is a text here too: emptying a file is a change.
		broker.acceptContent("call-6", "");
		expect(broker.takeAcceptedContent("call-6")).toEqual({ content: "" });
	});

	// PR #1139 review: a rejection carries the user's correction too. The call is
	// refused either way, so the text is never applied to it — but a user who
	// fixed the diff and then pointed at reject wrote the one thing they wrote,
	// and dropping it because the call was refused loses work nothing repeats.
	test("a reject keeps the corrected text the user wrote, and the call stays denied", async () => {
		const broker = new PermissionBroker();
		const denied = broker.prompter({ callId: "call-2", toolName: "edit", summary: "edit", args: {} });
		broker.answer(broker.pending!.requestId, "deny", "alpha\n");
		await expect(denied).resolves.toBe("deny");
		expect(broker.takeAcceptedContent("call-2")).toEqual({ content: "alpha\n" });
		// A reject with nothing written leaves nothing behind.
		const bare = broker.prompter({ callId: "call-2b", toolName: "edit", summary: "edit", args: {} });
		broker.answer(broker.pending!.requestId, "deny");
		await expect(bare).resolves.toBe("deny");
		expect(broker.takeAcceptedContent("call-2b")).toBeUndefined();
	});

	test("cancelling a session drops what was not taken", async () => {
		const broker = new PermissionBroker();

		// Answered and then abandoned by a session shutdown: the text it carried
		// must not outlive the session that was waiting for it.
		const answered = broker.prompter({ callId: "call-3", toolName: "edit", summary: "edit", args: {} });
		broker.answer(broker.pending!.requestId, "allow_once", "beta\n");
		await expect(answered).resolves.toBe("allow_once");
		broker.cancelAll();
		expect(broker.takeAcceptedContent("call-3")).toBeUndefined();
		// A prompt still waiting when the session shuts down settles as dismissed.
		const cancelled = broker.prompter({ callId: "call-4", toolName: "edit", summary: "edit", args: {} });
		broker.cancelAll();
		await expect(cancelled).resolves.toBeUndefined();
	});
});
