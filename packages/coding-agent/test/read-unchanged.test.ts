import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModuleToolContext } from "../src/core/modules/types.ts";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { clearReadViews } from "../src/core/tools/read-snapshot.ts";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "nanopi-read-unchanged-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	clearReadViews();
	await Promise.all(tempDirs.splice(0, tempDirs.length).map((dir) => rm(dir, { recursive: true, force: true })));
});

function toolContext(cwd: string, options: { sessionId?: string; generation?: string } = {}): ModuleToolContext {
	const branch = options.generation ? [{ type: "compaction" as const, id: options.generation }] : [];
	return {
		cwd,
		sessionManager: {
			getSessionId: () => options.sessionId ?? "session-1",
			getBranch: () => branch,
		},
	} as unknown as ModuleToolContext;
}

async function readText(
	cwd: string,
	path: string,
	extra: Record<string, unknown> = {},
	options: { sessionId?: string; generation?: string; signal?: AbortSignal } = {},
): Promise<string> {
	const result = await createReadToolDefinition(cwd).execute(
		"call",
		{ path, ...extra },
		options.signal,
		undefined,
		toolContext(cwd, options),
	);
	return result.content.find((block) => block.type === "text")?.text ?? "";
}

describe("read unchanged-file short-circuit", () => {
	it("returns full text on the first read and a short notice on an unchanged re-read", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "a.txt"), "line one\nline two\n");
		expect(await readText(dir, "a.txt")).toBe("line one\nline two\n");
		expect(await readText(dir, "a.txt")).toContain("[Unchanged:");
	});

	it("re-reads the full text after the file changes on disk", async () => {
		const dir = await createTempDir();
		const file = join(dir, "b.txt");
		await writeFile(file, "before\n");
		await readText(dir, "b.txt");
		const future = new Date(Date.now() + 60_000);
		await writeFile(file, "after\n");
		await utimes(file, future, future);
		expect(await readText(dir, "b.txt")).toBe("after\n");
	});

	it("detects a same-size edit even when the timestamp is restored", async () => {
		const dir = await createTempDir();
		const file = join(dir, "g.txt");
		await writeFile(file, "aaaa\n");
		// Pin mtime to a whole second so utimes can restore it exactly.
		const pinned = new Date(1_700_000_000_000);
		await utimes(file, pinned, pinned);
		const original = await stat(file);
		await readText(dir, "g.txt");
		// Same byte count, and mtime put back to the exact value the view recorded.
		await writeFile(file, "bbbb\n");
		await utimes(file, original.atime, original.mtime);
		const current = await stat(file);
		expect(current.size).toBe(original.size);
		expect(current.mtimeMs).toBe(original.mtimeMs);
		expect(await readText(dir, "g.txt")).toBe("bbbb\n");
	});

	it("removes the abort listener on the unchanged short-circuit path", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "h.txt"), "content\n");
		await readText(dir, "h.txt");

		const listeners = new Set<() => void>();
		let removed = 0;
		const signal = {
			aborted: false,
			addEventListener: (_type: string, cb: () => void) => listeners.add(cb),
			removeEventListener: (_type: string, cb: () => void) => {
				removed++;
				listeners.delete(cb);
			},
		} as unknown as AbortSignal;

		const text = await readText(dir, "h.txt", {}, { signal });
		expect(text).toContain("[Unchanged:");
		expect(removed).toBe(1);
		expect(listeners.size).toBe(0);
	});

	it("forces the full text with full=true", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "c.txt"), "content\n");
		await readText(dir, "c.txt");
		expect(await readText(dir, "c.txt", { full: true })).toBe("content\n");
	});

	it("invalidates the view when compaction changes the context generation", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "d.txt"), "content\n");
		await readText(dir, "d.txt", {}, { generation: "before-compaction" });
		expect(await readText(dir, "d.txt", {}, { generation: "before-compaction" })).toContain("[Unchanged:");
		expect(await readText(dir, "d.txt", {}, { generation: "after-compaction" })).toBe("content\n");
	});

	it("does not short-circuit a paginated read or record it as a full view", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "p.txt"), "one\ntwo\nthree\n");
		expect(await readText(dir, "p.txt")).toBe("one\ntwo\nthree\n");
		const paged = await readText(dir, "p.txt", { offset: 2, limit: 1 });
		expect(paged).toContain("two");
		expect(paged).not.toContain("[Unchanged:");
		expect(await readText(dir, "p.txt")).toContain("[Unchanged:");
	});

	it("isolates views across sessions", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "e.txt"), "content\n");
		await readText(dir, "e.txt", {}, { sessionId: "one" });
		expect(await readText(dir, "e.txt", {}, { sessionId: "two" })).toBe("content\n");
		expect(await readText(dir, "e.txt", {}, { sessionId: "one" })).toContain("[Unchanged:");
	});

	it("invalidates the view after the edit tool writes the file", async () => {
		const dir = await createTempDir();
		const file = join(dir, "f.txt");
		await writeFile(file, "before\n");
		await readText(dir, "f.txt");
		const edit = createEditToolDefinition(dir);
		await edit.execute(
			"call",
			{ path: "f.txt", edits: [{ oldText: "before", newText: "after" }] },
			undefined,
			undefined,
			toolContext(dir),
		);
		expect(await readText(dir, "f.txt")).toBe("after\n");
	});
});
