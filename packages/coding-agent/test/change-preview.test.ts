import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	fileChangeText,
	MAX_PREVIEW_FILE_BYTES,
	MAX_PREVIEW_PATCH_CHARS,
	previewFileChange,
} from "../src/core/tools/change-preview.ts";

// Issue #1124: the webui permission card shows the change an `edit`/`write` call
// would make, so the user approves a diff rather than a replacement argument.
// The preview is computed without writing anything.

async function workdir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "nanopi-change-preview-"));
	await writeFile(join(dir, "a.txt"), "one\ntwo\nthree\n", "utf8");
	return dir;
}

describe("previewFileChange", () => {
	it("shows the patch an edit would make and leaves the file untouched", async () => {
		const cwd = await workdir();
		const preview = previewFileChange(
			"edit",
			{ path: "a.txt", edits: [{ oldText: "two", newText: "TWO\nand a half" }] },
			cwd,
		);
		expect(preview?.path).toBe("a.txt");
		expect(preview?.created).toBe(false);
		expect(preview?.truncated).toBe(false);
		expect(preview?.additions).toBe(2);
		expect(preview?.deletions).toBe(1);
		expect(preview?.patch).toContain("-two");
		expect(preview?.patch).toContain("+TWO");
		expect(preview?.patch).toContain("+and a half");
	});

	it("previews a write to a file that does not exist as a creation", async () => {
		const cwd = await workdir();
		const preview = previewFileChange("write", { path: "nested/new.txt", content: "hi\n" }, cwd);
		expect(preview?.created).toBe(true);
		expect(preview?.additions).toBe(1);
		expect(preview?.deletions).toBe(0);
		expect(preview?.patch).toContain("+hi");
	});

	it("previews a whole-file rewrite as a diff against what is there", async () => {
		const cwd = await workdir();
		const preview = previewFileChange("write", { path: "a.txt", content: "one\nthree\n" }, cwd);
		expect(preview?.created).toBe(false);
		expect(preview?.deletions).toBe(1);
		expect(preview?.patch).toContain("-two");
	});

	it("gives no preview when a write would leave the file exactly as it is", async () => {
		const cwd = await workdir();
		expect(previewFileChange("write", { path: "a.txt", content: "one\ntwo\nthree\n" }, cwd)).toBeUndefined();
		// The edit path already refuses a no-op through the matcher; both sides agree.
		expect(
			previewFileChange("edit", { path: "a.txt", edits: [{ oldText: "two", newText: "two" }] }, cwd),
		).toBeUndefined();
	});

	it("gives no preview when the edit would not match the file", async () => {
		const cwd = await workdir();
		expect(
			previewFileChange("edit", { path: "a.txt", edits: [{ oldText: "missing", newText: "x" }] }, cwd),
		).toBeUndefined();
		expect(
			previewFileChange("edit", { path: "gone.txt", edits: [{ oldText: "a", newText: "b" }] }, cwd),
		).toBeUndefined();
	});

	it("ignores tools and arguments that are not a single-file change", async () => {
		const cwd = await workdir();
		expect(previewFileChange("bash", { command: "echo hi" }, cwd)).toBeUndefined();
		expect(previewFileChange("edit", { path: "a.txt", edits: [] }, cwd)).toBeUndefined();
		expect(previewFileChange("write", { path: "a.txt" }, cwd)).toBeUndefined();
		expect(previewFileChange("edit", { edits: [{ oldText: "a", newText: "b" }] }, cwd)).toBeUndefined();
	});

	it("gives no preview when the file or the new body is past the size limit", async () => {
		const cwd = await workdir();
		const big = `${"x".repeat(MAX_PREVIEW_FILE_BYTES)}\n`;
		await writeFile(join(cwd, "big.txt"), big, "utf8");
		expect(previewFileChange("write", { path: "big.txt", content: "small\n" }, cwd)).toBeUndefined();
		expect(
			previewFileChange("edit", { path: "big.txt", edits: [{ oldText: "x", newText: "y" }] }, cwd),
		).toBeUndefined();
		expect(previewFileChange("write", { path: "a.txt", content: big }, cwd)).toBeUndefined();
	});

	it("gives no preview when the diff would run past its edit distance", async () => {
		const cwd = await workdir();
		const before = `${Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n")}\n`;
		const after = `${Array.from({ length: 3000 }, (_, i) => `other ${i}`).join("\n")}\n`;
		await writeFile(join(cwd, "rewrite.txt"), before, "utf8");
		expect(previewFileChange("write", { path: "rewrite.txt", content: after }, cwd)).toBeUndefined();

		// A real edit of the same file is a handful of lines and still gets its diff.
		const preview = previewFileChange(
			"edit",
			{ path: "rewrite.txt", edits: [{ oldText: "line 2999", newText: "last" }] },
			cwd,
		);
		expect(preview?.patch).toContain("-line 2999");
		expect(preview?.patch).toContain("+last");
	});

	it("diffs a write against the file's real line endings, which is what it writes", async () => {
		const cwd = await workdir();
		// `write` stores the body verbatim, so overwriting a CRLF file with the same
		// lines in LF really does change every line. The card must say so.
		await writeFile(join(cwd, "crlf.txt"), "one\r\ntwo\r\n", "utf8");
		const preview = previewFileChange("write", { path: "crlf.txt", content: "one\ntwo\n" }, cwd);
		expect(preview?.additions).toBe(2);
		expect(preview?.deletions).toBe(2);

		// A write of the exact bytes on disk is still a no-op with no preview.
		expect(previewFileChange("write", { path: "crlf.txt", content: "one\r\ntwo\r\n" }, cwd)).toBeUndefined();
	});

	it("diffs a write against the bytes on disk, including a byte order mark", async () => {
		const cwd = await workdir();
		// `write` writes the body as given, BOM included: a rewrite that keeps the
		// BOM is a no-op, and one that drops it really does change the first line.
		await writeFile(join(cwd, "bom.txt"), "\uFEFFhello\n", "utf8");
		expect(previewFileChange("write", { path: "bom.txt", content: "\uFEFFhello\n" }, cwd)).toBeUndefined();
		const dropped = previewFileChange("write", { path: "bom.txt", content: "hello\n" }, cwd);
		expect(dropped?.deletions).toBe(1);
		expect(dropped?.additions).toBe(1);
		expect(dropped?.patch).toContain("-\uFEFFhello");
		expect(dropped?.patch).toContain("+hello");
	});

	// Issue #1125: the editor's diff view wants both sides in full, not the
	// card's cut patch, so the daemon hands them over for a pending card.
	it("hands over both sides of a change in full for the editor's diff view", async () => {
		const cwd = await workdir();
		const change = fileChangeText("edit", { path: "a.txt", edits: [{ oldText: "two", newText: "TWO" }] }, cwd);
		expect(change).toEqual({
			path: "a.txt",
			before: "one\ntwo\nthree\n",
			after: "one\nTWO\nthree\n",
			created: false,
		});
	});

	it("gives the editor a creation an empty before side, and no sides for a no-op", async () => {
		const cwd = await workdir();
		expect(fileChangeText("write", { path: "nested/new.txt", content: "hi\n" }, cwd)).toEqual({
			path: "nested/new.txt",
			before: "",
			after: "hi\n",
			created: true,
		});
		// A write that leaves the file as it is would be an empty diff view.
		expect(previewFileChange("write", { path: "a.txt", content: "one\ntwo\nthree\n" }, cwd)).toBeUndefined();
		expect(fileChangeText("write", { path: "a.txt", content: "one\ntwo\nthree\n" }, cwd)).toBeUndefined();
		// Same cases as the preview: another tool, or an edit that does not match.
		expect(fileChangeText("bash", { command: "echo hi" }, cwd)).toBeUndefined();
		expect(
			fileChangeText("edit", { path: "a.txt", edits: [{ oldText: "missing", newText: "x" }] }, cwd),
		).toBeUndefined();
	});

	it("cuts a very long patch and says it was cut", async () => {
		const cwd = await workdir();
		const content = `${"x".repeat(MAX_PREVIEW_PATCH_CHARS)}\n`;
		const preview = previewFileChange("write", { path: "big.txt", content }, cwd);
		expect(preview?.truncated).toBe(true);
		expect(preview?.patch.length).toBe(MAX_PREVIEW_PATCH_CHARS);
	});
});
