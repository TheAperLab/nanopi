import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "nanopi-cold-session-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function append(session: SessionManager, content: string): string {
	return session.appendMessage({ role: "user", content, timestamp: Date.now() });
}

function userContent(session: SessionManager, id: string) {
	const entry = session.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "user") throw new Error(`No user entry ${id}`);
	return Object.getOwnPropertyDescriptor(entry.message, "content");
}

describe("persisted cold history", () => {
	it("defers old UTF-8 bodies while retaining their exact contents across rewrites and resume", () => {
		const session = SessionManager.create(directory, directory);
		const text = "历史记录🙂".repeat(100_000);
		append(session, "前缀");
		const old = append(session, text);
		const kept = append(session, "keep");
		const before = session.getEntry(old);
		expect(userContent(session, old)?.value).toBe(text);
		session.appendCompaction("summary", kept, 100);
		expect(session.getEntry(old)).toBe(before);
		expect(userContent(session, old)?.get).toBeTypeOf("function");
		expect(session.buildContextEntries().map((entry) => entry.id)).not.toContain(old);
		const next = append(session, "next");
		session.appendCompaction("second summary", next, 120);
		const reopened = SessionManager.open(session.getSessionFile()!);
		expect(userContent(reopened, old)?.get?.()).toBe(text);
		reopened.branch(old);
		expect(reopened.buildSessionContext().messages.at(-1)).toMatchObject({ role: "user", content: text });
	});

	it("rebinds a cold body to its new file when the fork leaves the checkpoint behind", () => {
		const session = SessionManager.create(directory, directory);
		const text = "before the cut".repeat(500);
		const old = append(session, text);
		const file = session.getSessionFile()!;
		session.appendCompaction("retained nothing", null, 100);
		expect(userContent(session, old)?.get).toBeTypeOf("function");
		const fork = session.createBranchedSession(old);
		expect(fork).not.toBe(file);
		rmSync(file);
		expect(userContent(session, old)?.get?.()).toBe(text);
		expect(SessionManager.open(fork!).buildSessionContext().messages[0]).toMatchObject({ content: text });
	});

	it("rebinds a cold system message when a fork first records a conversation", () => {
		const session = SessionManager.create(directory, directory);
		// Keep the body larger than the cache so the first write cannot mask a stale getter.
		const text = "system instructions\n".repeat(16_384);
		const system = session.appendMessage({ role: "system", content: text, timestamp: Date.now() });
		append(session, "original conversation");
		const source = session.getSessionFile()!;
		session.appendCompaction("retained nothing", null, 100);
		const entry = session.getEntry(system);
		if (entry?.type !== "message") throw new Error(`No system message ${system}`);
		expect(Object.getOwnPropertyDescriptor(entry.message, "content")?.get).toBeTypeOf("function");

		const fork = session.createBranchedSession(system)!;
		expect(existsSync(fork)).toBe(false);
		append(session, "first fork message");
		expect(existsSync(fork)).toBe(true);
		rmSync(source);
		expect(session.buildSessionContext().messages[0]).toMatchObject({ role: "system", content: text });
	});

	it("reindexes cold offsets if a separate manager rewrites the file", () => {
		const session = SessionManager.create(directory, directory);
		const first = append(session, "first");
		const text = "still available".repeat(500);
		const old = append(session, text);
		session.appendCompaction("summary", null, 100);
		const second = SessionManager.open(session.getSessionFile()!);
		second.branch(old);
		// Reparenting the root replaces a null parent with an id, shifting the old body's offset.
		second.appendCompaction("earlier checkpoint", first, 100);
		expect(userContent(session, old)?.get?.()).toBe(text);
	});

	it("keeps unsaved sessions entirely in memory", () => {
		const session = SessionManager.inMemory(directory);
		const text = "no session file".repeat(500);
		const old = append(session, text);
		session.appendCompaction("summary", null, 100);
		expect(session.getSessionFile()).toBeUndefined();
		expect(userContent(session, old)?.value).toBe(text);
	});

	it("isolates projection arrays and updates the cached context after edits and branch changes", () => {
		const session = SessionManager.inMemory(directory);
		const first = append(session, "first");
		append(session, "second");
		const snapshot = session.buildSessionProjection();
		snapshot.messages.pop();
		snapshot.entries[0].messages.pop();
		expect(session.buildSessionProjection().entries[0].messages).toHaveLength(1);
		expect(session.buildSessionProjection().messages).toHaveLength(2);
		session.appendContextEdit(first, { content: "edited" });
		expect(session.buildSessionProjection().messages[0]).toMatchObject({ content: "edited" });
		session.branch(first);
		expect(session.buildSessionProjection().messages).toEqual([
			{ role: "user", content: "first", timestamp: expect.any(Number) },
		]);
	});
});
