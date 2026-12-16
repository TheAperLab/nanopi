import { describe, expect, it } from "vitest";
import { createReadToolDefinition } from "../src/core/tools/read.ts";

/**
 * A custom `ReadOperations` serves files the local filesystem cannot open (SSH, a container, a
 * remote workspace). Every local path read in the tool has to go through the backend instead, or
 * `read` answers ENOENT for a file the backend just listed.
 */
const CONTENT = `${Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;

function backendTool(files: Record<string, string>) {
	return createReadToolDefinition(process.cwd(), {
		operations: {
			async readFile(absolutePath: string) {
				const content = files[absolutePath];
				if (content === undefined) throw new Error(`ENOENT: ${absolutePath}`);
				return Buffer.from(content, "utf8");
			},
			async access(absolutePath: string) {
				if (files[absolutePath] === undefined) throw new Error(`ENOENT: ${absolutePath}`);
			},
			// No `stat` and no `assertRegularFile`: the backend owns the file type and has no local
			// metadata to hand back. Its paths are not this filesystem's, so text is paged from
			// the bytes it returns instead of streamed by path.
			textOnlyThroughReadFile: true,
		},
	});
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("\n");
}

describe("read against a custom backend", () => {
	it("reads a file the local filesystem does not have", async () => {
		const tool = backendTool({ "/remote/notes.md": "# Notes\nhello\n" });
		const result = await tool.execute("call", { path: "/remote/notes.md" }, undefined, undefined, undefined as never);
		expect(textOf(result)).toBe("# Notes\nhello\n");
	});

	it("pages with offset and limit through the backend", async () => {
		const tool = backendTool({ "/remote/log.txt": CONTENT });
		const result = await tool.execute(
			"call",
			{ path: "/remote/log.txt", offset: 11, limit: 3 },
			undefined,
			undefined,
			undefined as never,
		);
		expect(textOf(result)).toContain("line 11\nline 12\nline 13");
		expect(textOf(result)).toContain("Use offset=14 to continue");
		expect(textOf(result)).not.toContain("line 14");
	});

	it("reports an offset beyond the end in terms of the backend's line count", async () => {
		const tool = backendTool({ "/remote/log.txt": CONTENT });
		await expect(
			tool.execute("call", { path: "/remote/log.txt", offset: 99 }, undefined, undefined, undefined as never),
		).rejects.toThrow("Offset 99 is beyond end of file (30 lines total)");
	});

	it("does not suppress a second full read of an unchanged backend file", async () => {
		const tool = backendTool({ "/remote/notes.md": "# Notes\nhello\n" });
		const first = await tool.execute("call", { path: "/remote/notes.md" }, undefined, undefined, undefined as never);
		expect(textOf(first)).toBe("# Notes\nhello\n");
	});
});
