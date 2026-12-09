import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionFileIndex, SessionManager } from "../../src/core/session-manager.ts";

const timestamp = new Date(1000).toISOString();
let root: string;

function saveSession(project: string, file: string, id: string, activity = 2000): string {
	const dir = join(root, "sessions", project);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, file);
	const entries = [
		{ type: "session", version: 3, id, cwd: join(root, project), timestamp },
		{
			type: "message",
			id: "message",
			parentId: null,
			timestamp,
			message: { role: "user", content: `Message text for ${id}`, timestamp: activity },
		},
	];
	writeFileSync(path, `\ninvalid JSON\n${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return path;
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "nanopi-session-index-"));
	vi.stubEnv("NANOPI_CODING_AGENT_DIR", root);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

describe("SessionFileIndex", () => {
	it("uses header IDs, prefers exact matches, and refuses ambiguous short IDs", async () => {
		const path = saveSession("workspace", "unrelated-name.jsonl", "short-exact");
		saveSession("another", "anything.jsonl", "short-exact-long");
		const index = new SessionFileIndex();
		expect(await index.find("short-exact")).toEqual({ path, id: "short-exact", cwd: join(root, "workspace") });
		expect(await index.find("short")).toBeUndefined();
		expect((await index.find("short-exact-l"))?.id).toBe("short-exact-long");
	});

	it("sees external additions, renames, replacements, and deletions after warming", async () => {
		const index = new SessionFileIndex();
		expect(await index.find("id")).toBeUndefined();
		const first = saveSession("workspace", "first.jsonl", "id");
		expect((await index.find("id"))?.path).toBe(first);
		const renamed = join(root, "sessions", "workspace", "renamed.jsonl");
		renameSync(first, renamed);
		expect((await index.find("id"))?.path).toBe(renamed);
		const replacement = saveSession("workspace", "new.jsonl", "new-id");
		renameSync(replacement, renamed);
		expect(await index.find("id")).toBeUndefined();
		expect((await index.find("new-id"))?.path).toBe(renamed);
		rmSync(renamed);
		expect(await index.find("new-id")).toBeUndefined();
	});

	it("uses transcript activity to disambiguate duplicate exact IDs", async () => {
		saveSession("workspace", "first.jsonl", "same-id", 2500);
		const newer = saveSession("other", "second.jsonl", "same-id", 3000);
		const index = new SessionFileIndex();
		expect((await index.find("same-id"))?.path).toBe(newer);
		expect(await index.find("same")).toBeUndefined();
	});

	it("locates by header only, and keeps full search text out of metadata reads", async () => {
		const path = saveSession("workspace", "good.jsonl", "well-formed");
		const malformed = saveSession("workspace", "bad-body.jsonl", "header-only");
		appendFileSync(malformed, '{"type":"message","message":null}\n');
		const index = new SessionFileIndex();
		expect((await index.find("header-only"))?.path).toBe(malformed);
		expect(await SessionManager.readMetadata(malformed)).toBeUndefined();
		const metadata = await SessionManager.readMetadata(path);
		expect(metadata?.firstMessage).toBe("Message text for well-formed");
		expect(metadata).toMatchObject({ allMessagesText: "" });
		expect((await SessionManager.listAll()).find((info) => info.id === "well-formed")?.allMessagesText).toBe(
			"Message text for well-formed",
		);
	});
});
