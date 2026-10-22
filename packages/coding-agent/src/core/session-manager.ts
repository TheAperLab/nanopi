import type { AgentMessage } from "@nanopi/pi-agent-core";
import {
	getCurrentSystemMessage,
	type ImageContent,
	type Message,
	type TextContent,
	type Usage,
	uuidv7,
} from "@nanopi/pi-ai";
import { randomUUID } from "crypto";
import {
	appendFileSync,
	closeSync,
	createReadStream,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	renameSync,
	rmSync,
	type Stats,
	statSync,
	writeFileSync,
} from "fs";
import { readdir, stat } from "fs/promises";
import { basename, join, resolve } from "path";
import { createInterface } from "readline";
import { StringDecoder } from "string_decoder";
import { APP_NAME, getAgentDir as getDefaultAgentDir, getSessionsDir } from "../config.ts";
import { normalizePath, resolvePath } from "../utils/paths.ts";
import type { BashExecutionMessage, CustomMessage } from "./messages.ts";
import { SessionFileMessages, type SessionLineSpan, scanSessionLines } from "./session-file-messages.ts";
// Projection helpers live in a pure module; re-exported so every existing
// `from "./session-manager.ts"` import keeps working.
import {
	buildContextEntries,
	buildSessionContext,
	buildSessionProjection,
	getEntriesAfterLatestCompaction,
	getLatestCompactionEntry,
	projectSessionPath,
	selectContextEntries,
	sessionEntryToContextMessages,
} from "./session-projection.ts";
import {
	type BranchSummaryEntry,
	type CompactionEntry,
	type ContextEditEntry,
	type ContextRecallEntry,
	CURRENT_SESSION_VERSION,
	type CustomEntry,
	type CustomMessageEntry,
	type FileEntry,
	type LabelEntry,
	type ModelChangeEntry,
	type NewSessionOptions,
	type SessionContext,
	type SessionEntry,
	type SessionHeader,
	type SessionInfoEntry,
	type SessionMessageEntry,
	type SessionProjection,
	type SessionTreeNode,
	type ThinkingLevelChangeEntry,
	type UsageEntry,
} from "./session-store.ts";

export type * from "./session-store.ts";
export {
	buildContextEntries,
	buildSessionContext,
	buildSessionProjection,
	CURRENT_SESSION_VERSION,
	getEntriesAfterLatestCompaction,
	getLatestCompactionEntry,
	sessionEntryToContextMessages,
};

export interface SessionMetadata {
	path: string;
	id: string;
	/** Working directory where the session was started. Empty string for old sessions. */
	cwd: string;
	/** User-defined display name from session_info entries. */
	name?: string;
	/** Path to the parent session (if this session was forked). */
	parentSessionPath?: string;
	created: Date;
	modified: Date;
	messageCount: number;
	firstMessage: string;
}

export interface SessionInfo extends SessionMetadata {
	allMessagesText: string;
}

export interface AppendCustomEntryOptions {
	/** Create the session file even before a conversation starts, when persistence is enabled. */
	persistImmediately?: boolean;
}

export type ReadonlySessionManager = Pick<
	SessionManager,
	| "getCwd"
	| "getSessionDir"
	| "getSessionId"
	| "getSessionFile"
	| "getLeafId"
	| "getLeafEntry"
	| "getEntry"
	| "getLabel"
	| "getBranch"
	| "buildContextEntries"
	| "buildSessionProjection"
	| "getHeader"
	| "getEntries"
	| "getTree"
	| "getSessionName"
	| "appendContextRecall"
>;

function createSessionId(): string {
	return uuidv7();
}

export function assertValidSessionId(id: string): void {
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id)) {
		throw new Error(
			"Session id must be non-empty, contain only alphanumeric characters, '-', '_', and '.', and start and end with an alphanumeric character",
		);
	}
}

/** Generate a unique short ID (8 hex chars, collision-checked) */
function generateId(byId: { has(id: string): boolean }): string {
	for (let i = 0; i < 100; i++) {
		const id = randomUUID().slice(0, 8);
		if (!byId.has(id)) return id;
	}
	// Fallback to full UUID if somehow we have collisions
	return randomUUID();
}

/** Migrate v1 → v2: add id/parentId tree structure. Mutates in place. */
function migrateV1ToV2(entries: FileEntry[]): void {
	const ids = new Set<string>();
	let prevId: string | null = null;

	for (const entry of entries) {
		if (entry.type === "session") {
			entry.version = 2;
			continue;
		}

		entry.id = generateId(ids);
		entry.parentId = prevId;
		prevId = entry.id;

		// Convert firstKeptEntryIndex to firstKeptEntryId for compaction
		if (entry.type === "compaction") {
			const comp = entry as CompactionEntry & { firstKeptEntryIndex?: number };
			if (typeof comp.firstKeptEntryIndex === "number") {
				const targetEntry = entries[comp.firstKeptEntryIndex];
				if (targetEntry && targetEntry.type !== "session") {
					comp.firstKeptEntryId = targetEntry.id;
				}
				delete comp.firstKeptEntryIndex;
			}
		}
	}
}

/** Migrate v2 → v3: rename hookMessage role to custom. Mutates in place. */
function migrateV2ToV3(entries: FileEntry[]): void {
	for (const entry of entries) {
		if (entry.type === "session") {
			entry.version = 3;
			continue;
		}

		// Update message entries with hookMessage role
		if (entry.type === "message") {
			const msgEntry = entry as SessionMessageEntry;
			if (msgEntry.message && (msgEntry.message as { role: string }).role === "hookMessage") {
				(msgEntry.message as { role: string }).role = "custom";
			}
		}
	}
}

/**
 * Run all necessary migrations to bring entries to current version.
 * Mutates entries in place. Returns true if any migration was applied.
 */
function migrateToCurrentVersion(entries: FileEntry[]): boolean {
	const header = entries.find((e) => e.type === "session") as SessionHeader | undefined;
	const version = header?.version ?? 1;

	if (version >= CURRENT_SESSION_VERSION) return false;

	if (version < 2) migrateV1ToV2(entries);
	if (version < 3) migrateV2ToV3(entries);

	return true;
}

/** Exported for testing */
function migrateSessionEntries(entries: FileEntry[]): void {
	migrateToCurrentVersion(entries);
}

/** Exported for compaction.test.ts */
export function parseSessionEntries(content: string): FileEntry[] {
	const entries: FileEntry[] = [];
	const lines = content.trim().split("\n");

	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as FileEntry;
			entries.push(entry);
		} catch {
			// Skip malformed lines
		}
	}

	return entries;
}

/**
 * Compute the default session directory for a cwd.
 * Encodes cwd into a safe directory name under ~/.nanopi/agent/sessions/.
 */
function getDefaultSessionDirPath(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return join(resolvedAgentDir, "sessions", safePath);
}

export function getDefaultSessionDir(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const sessionDir = getDefaultSessionDirPath(cwd, agentDir);
	if (!existsSync(sessionDir)) {
		mkdirSync(sessionDir, { recursive: true });
	}
	return sessionDir;
}

const SESSION_HEADER_READ_BUFFER_SIZE = 4096;
/** Bound synchronous header discovery while allowing large cwd and custom metadata fields. */
const MAX_SESSION_HEADER_SCAN_BYTES = 1024 * 1024;

class SessionHeaderScanLimitError extends Error {
	constructor(filePath: string) {
		super(`Session header exceeds ${MAX_SESSION_HEADER_SCAN_BYTES}-byte scan limit: ${filePath}`);
		this.name = "SessionHeaderScanLimitError";
	}
}

function parseSessionEntryLine(line: string): FileEntry | null {
	if (!line.trim()) return null;
	try {
		return JSON.parse(line) as FileEntry;
	} catch {
		// Skip malformed lines
		return null;
	}
}

/**
 * Replace `file` with the serialized entries in one rename.
 *
 * Writing in place (`openSync(file, "w")` then a write loop) truncates the session
 * before the new content exists, so a crash mid-loop leaves it short. The temporary
 * file lives next to the target (rename is only atomic within one filesystem) and
 * carries the pid plus a random suffix so concurrent writers never collide.
 */
function writeEntriesAtomically(file: string, entries: readonly FileEntry[]): Map<string, SessionLineSpan> {
	const temporaryFile = `${file}.${process.pid}-${randomUUID()}.tmp`;
	try {
		const spans = writeSessionEntries(temporaryFile, entries);
		renameSync(temporaryFile, file);
		return spans;
	} catch (error) {
		rmSync(temporaryFile, { force: true });
		throw error;
	}
}

function writeSessionEntries(file: string, entries: readonly FileEntry[]): Map<string, SessionLineSpan> {
	const spans = new Map<string, SessionLineSpan>();
	const fd = openSync(file, "wx");
	let offset = 0;
	try {
		for (const entry of entries) {
			const line = Buffer.from(`${JSON.stringify(entry)}\n`);
			writeFileSync(fd, line);
			if (entry.type === "message") spans.set(entry.id, { offset, length: line.length - 1 });
			offset += line.length;
		}
	} finally {
		closeSync(fd);
	}
	return spans;
}

/** Exported for testing */
function loadEntriesFromFile(filePath: string, spans?: Map<string, SessionLineSpan>): FileEntry[] {
	const resolvedFilePath = normalizePath(filePath);
	if (!existsSync(resolvedFilePath)) return [];

	const entries: FileEntry[] = [];
	const unterminatedLine = scanSessionLines(resolvedFilePath, (line, offset) => {
		const entry = parseSessionEntryLine(line.toString("utf8"));
		if (!entry) return;
		entries.push(entry);
		if (entry.type === "message") spans?.set(entry.id, { offset, length: line.length });
	});

	// Validate session header before repairing the file.
	if (entries.length === 0) return entries;
	const header = entries[0];
	if (header.type !== "session" || typeof (header as { id?: unknown }).id !== "string") return [];
	if (unterminatedLine) appendFileSync(resolvedFilePath, "\n");
	return entries;
}

/**
 * Inspect a physical line while searching for the first parsed session entry.
 * Blank and malformed lines are skipped to match loadEntriesFromFile().
 * Returns undefined to keep scanning, null for a parsed non-header entry, or the header.
 */
function parseSessionHeaderCandidate(line: string): SessionHeader | null | undefined {
	if (!line.trim()) return undefined;
	const entry = parseSessionEntryLine(line);
	if (!entry) return undefined;
	if (entry.type !== "session" || typeof (entry as { id?: unknown }).id !== "string") return null;
	return entry;
}

function readSessionHeader(filePath: string): SessionHeader | null {
	const fd = openSync(filePath, "r");
	try {
		const decoder = new StringDecoder("utf8");
		const buffer = Buffer.allocUnsafe(SESSION_HEADER_READ_BUFFER_SIZE);
		const lineChunks: string[] = [];
		let scannedBytes = 0;

		while (scannedBytes < MAX_SESSION_HEADER_SCAN_BYTES) {
			const readLength = Math.min(buffer.length, MAX_SESSION_HEADER_SCAN_BYTES - scannedBytes);
			const bytesRead = readSync(fd, buffer, 0, readLength, null);
			if (bytesRead === 0) {
				lineChunks.push(decoder.end());
				return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
			}
			scannedBytes += bytesRead;

			const chunk = decoder.write(buffer.subarray(0, bytesRead));
			let lineStart = 0;
			let newlineIndex = chunk.indexOf("\n", lineStart);
			while (newlineIndex !== -1) {
				lineChunks.push(chunk.slice(lineStart, newlineIndex));
				const header = parseSessionHeaderCandidate(lineChunks.join(""));
				if (header !== undefined) return header;
				lineChunks.length = 0;
				lineStart = newlineIndex + 1;
				newlineIndex = chunk.indexOf("\n", lineStart);
			}
			lineChunks.push(chunk.slice(lineStart));
		}

		// Probe for EOF so a final header without a newline is allowed when it ends
		// exactly at the scan limit. Any additional byte exceeds the bounded scan.
		const probe = Buffer.allocUnsafe(1);
		if (readSync(fd, probe, 0, probe.length, null) === 0) {
			lineChunks.push(decoder.end());
			return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
		}
		throw new SessionHeaderScanLimitError(filePath);
	} finally {
		closeSync(fd);
	}
}

function readSessionHeaderForDiscovery(filePath: string): SessionHeader | null {
	try {
		return readSessionHeader(filePath);
	} catch {
		// Discovery is best-effort: unreadable or oversized files are not sessions,
		// and one corrupt file must not prevent other sessions from being found.
		return null;
	}
}

function getSessionHeaderCwd(header: SessionHeader): string | undefined {
	const cwd = (header as { cwd?: unknown }).cwd;
	return typeof cwd === "string" ? cwd : undefined;
}

function sessionCwdMatches(cwd: string | undefined, resolvedCwd: string): boolean {
	return cwd !== undefined && cwd !== "" && resolvePath(cwd) === resolvedCwd;
}

/** Exported for testing */
function findMostRecentSession(sessionDir: string, cwd?: string): string | null {
	const resolvedSessionDir = normalizePath(sessionDir);
	const resolvedCwd = cwd ? resolvePath(cwd) : undefined;
	try {
		const files = readdirSync(resolvedSessionDir)
			.filter((file) => file.endsWith(".jsonl"))
			.map((file) => join(resolvedSessionDir, file))
			.map((path) => ({ path, mtime: statSync(path).mtimeMs }))
			.sort((a, b) => b.mtime - a.mtime);

		for (const { path } of files) {
			const header = readSessionHeaderForDiscovery(path);
			if (header && (!resolvedCwd || sessionCwdMatches(getSessionHeaderCwd(header), resolvedCwd))) return path;
		}
		return null;
	} catch {
		// Directory access and stat races make recent-session discovery unavailable.
		return null;
	}
}

function isMessageWithContent(message: AgentMessage): message is Message {
	return typeof (message as Message).role === "string" && "content" in message;
}

function extractTextContent(message: Message): string {
	const content = message.content;
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join(" ");
}

function getMessageActivityTime(entry: SessionMessageEntry): number | undefined {
	const message = entry.message;
	if (!isMessageWithContent(message)) return undefined;
	if (message.role !== "user" && message.role !== "assistant") return undefined;

	const msgTimestamp = (message as { timestamp?: number }).timestamp;
	if (typeof msgTimestamp === "number") {
		return msgTimestamp;
	}

	const t = new Date(entry.timestamp).getTime();
	return Number.isNaN(t) ? undefined : t;
}

/** Whether `entry` is part of the conversation, which is what makes a session file worth creating. */
function isConversationEntry(entry: FileEntry): boolean {
	return entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant");
}

async function buildSessionInfo(
	filePath: string,
	signal?: AbortSignal,
	fileStats?: Stats,
	onError?: (error: SessionDiscoveryError) => void,
	includeSearchText = true,
): Promise<SessionInfo | null> {
	try {
		const stats = fileStats ?? (await stat(filePath));
		let header: SessionHeader | null = null;
		let messageCount = 0;
		let firstMessage = "";
		const allMessages: string[] = [];
		let name: string | undefined;
		let lastActivityTime: number | undefined;

		// The stream does not take the signal: `readline` closes its input when the loop ends, and a
		// file that is not a session header ends it early. A later abort then destroys a stream that
		// already emitted `'error'` with nobody listening, which takes the process down with an
		// uncaught `AbortError`. The loop checks the signal instead and owns ending the stream.
		const stream = createReadStream(filePath, { encoding: "utf8" });
		const rl = createInterface({ input: stream, crlfDelay: Infinity });

		try {
			for await (const line of rl) {
				signal?.throwIfAborted();
				const entry = parseSessionEntryLine(line);
				if (!entry) continue;

				if (!header) {
					if (entry.type !== "session") throw new Error(`Session file has no valid header: ${filePath}`);
					header = entry;
					continue;
				}

				// Extract session name (use latest, including explicit clears)
				if (entry.type === "session_info") {
					name = entry.name?.trim() || undefined;
				}

				if (entry.type !== "message") continue;
				messageCount++;

				const activityTime = getMessageActivityTime(entry);
				if (typeof activityTime === "number") {
					lastActivityTime = Math.max(lastActivityTime ?? 0, activityTime);
				}

				const message = entry.message;
				if (!includeSearchText && (firstMessage || message.role !== "user")) continue;
				if (!isMessageWithContent(message)) continue;
				if (message.role !== "user" && message.role !== "assistant") continue;

				const textContent = extractTextContent(message);
				if (!textContent) continue;

				if (includeSearchText) allMessages.push(textContent);
				if (!firstMessage && message.role === "user") {
					firstMessage = textContent;
				}
			}
		} finally {
			rl.close();
			stream.destroy();
		}

		// A signal aborted while the file was being read ends the listing the same way one aborted
		// before the read does. The stream no longer carries the signal, so nothing else would.
		signal?.throwIfAborted();
		if (!header || typeof header.id !== "string") throw new Error(`Session file has no valid header: ${filePath}`);

		const cwd = typeof header.cwd === "string" ? header.cwd : "";
		const parentSessionPath = header.parentSession;
		const headerTime = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN;
		const modified =
			typeof lastActivityTime === "number" && lastActivityTime > 0
				? new Date(lastActivityTime)
				: !Number.isNaN(headerTime)
					? new Date(headerTime)
					: stats.mtime;

		return {
			path: filePath,
			id: header.id,
			cwd,
			name,
			parentSessionPath,
			created: new Date(header.timestamp),
			modified,
			messageCount,
			firstMessage: firstMessage || "(no messages)",
			allMessagesText: allMessages.join(" "),
		};
	} catch (error) {
		signal?.throwIfAborted();
		onError?.({ path: filePath, message: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/** A session file or directory the listing could not read. */
export interface SessionDiscoveryError {
	path: string;
	message: string;
}

export type SessionListProgress = (
	loaded: number,
	total: number,
	/** Sessions loaded so far, sorted by activity. Present on periodic updates. */
	partialSessions?: readonly SessionInfo[],
	/** Files or directories that could not be read during this load. */
	errors?: readonly SessionDiscoveryError[],
) => void;

const MAX_CONCURRENT_SESSION_INFO_LOADS = 10;
const MAX_CONCURRENT_SESSION_DISCOVERY_LOADS = 64;
const CURRENT_SESSION_LIST_PUBLISH_INTERVAL = 10;
const ALL_SESSION_LIST_PUBLISH_INTERVAL = 100;

interface SessionFileCandidate {
	path: string;
	stats?: Stats;
}

async function mapWithConcurrency<T, R>(
	items: T[],
	limit: number,
	map: (item: T, index: number) => Promise<R>,
	signal?: AbortSignal,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const worker = async (): Promise<void> => {
		while (nextIndex < items.length) {
			signal?.throwIfAborted();
			const index = nextIndex++;
			results[index] = await map(items[index]!, index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
	return results;
}

function sortSessionInfos(sessions: SessionInfo[]): SessionInfo[] {
	return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

function buildSessionInfosWithConcurrency(
	files: SessionFileCandidate[],
	onLoaded: (info: SessionInfo | null, index: number) => void,
	signal?: AbortSignal,
	onError?: (error: SessionDiscoveryError) => void,
	includeSearchText = true,
): Promise<(SessionInfo | null)[]> {
	return mapWithConcurrency(
		files,
		MAX_CONCURRENT_SESSION_INFO_LOADS,
		async (file, index) => {
			const info = await buildSessionInfo(file.path, signal, file.stats, onError, includeSearchText);
			onLoaded(info, index);
			return info;
		},
		signal,
	);
}

async function listSessionsFromDir(
	dir: string,
	onProgress?: SessionListProgress,
	signal?: AbortSignal,
): Promise<SessionInfo[]> {
	signal?.throwIfAborted();
	if (!existsSync(dir)) return [];

	try {
		const dirEntries = await readdir(dir);
		const files = dirEntries
			.filter((file) => file.endsWith(".jsonl"))
			.sort((a, b) => b.localeCompare(a))
			.map((file) => ({ path: join(dir, file) }));
		const total = files.length;
		const partialSessions: SessionInfo[] = [];
		const errors: SessionDiscoveryError[] = [];
		let loaded = 0;
		const results = await buildSessionInfosWithConcurrency(
			files,
			(info) => {
				loaded++;
				if (info) partialSessions.push(info);
				const publishPartial =
					loaded === 1 || loaded % CURRENT_SESSION_LIST_PUBLISH_INTERVAL === 0 || loaded === files.length;
				onProgress?.(loaded, total, publishPartial ? sortSessionInfos([...partialSessions]) : undefined, [
					...errors,
				]);
			},
			signal,
			(error) => errors.push(error),
		);
		return results.filter((info): info is SessionInfo => info !== null);
	} catch (error) {
		// A directory that cannot be listed is a real failure, not an empty session list: reporting
		// it as "no sessions" hid permission and path mistakes behind an empty screen.
		signal?.throwIfAborted();
		throw error;
	}
}

async function listProjectSessionPaths(
	onError?: (error: SessionDiscoveryError) => void,
	signal?: AbortSignal,
): Promise<string[]> {
	const root = getSessionsDir();
	if (!existsSync(root)) return [];
	const entries = await readdir(root, { withFileTypes: true });
	const dirs = entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink());
	const files = await mapWithConcurrency(
		dirs,
		MAX_CONCURRENT_SESSION_DISCOVERY_LOADS,
		async (entry) => {
			const dir = join(root, entry.name);
			try {
				return (await readdir(dir)).filter((file) => file.endsWith(".jsonl")).map((file) => join(dir, file));
			} catch (error) {
				signal?.throwIfAborted();
				onError?.({ path: dir, message: error instanceof Error ? error.message : String(error) });
				return [];
			}
		},
		signal,
	);
	return files.flat();
}

interface SessionFileLocation {
	id: string;
	cwd: string;
	path: string;
}

async function readSessionFileLocation(path: string, size: number): Promise<SessionFileLocation | undefined> {
	const stream = createReadStream(path, {
		encoding: "utf8",
		highWaterMark: SESSION_HEADER_READ_BUFFER_SIZE,
		end: MAX_SESSION_HEADER_SCAN_BYTES - 1,
	});
	const lineChunks: string[] = [];
	const location = (header: SessionHeader | null) =>
		header ? { id: header.id, cwd: getSessionHeaderCwd(header) ?? "", path } : undefined;
	for await (const chunk of stream as AsyncIterable<string>) {
		let start = 0;
		for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
			lineChunks.push(chunk.slice(start, end));
			const header = parseSessionHeaderCandidate(lineChunks.join(""));
			if (header !== undefined) return location(header);
			lineChunks.length = 0;
			start = end + 1;
		}
		lineChunks.push(chunk.slice(start));
	}
	// A header without a newline is valid at EOF, but not at the read limit of a longer file.
	return size <= MAX_SESSION_HEADER_SCAN_BYTES
		? location(parseSessionHeaderCandidate(lineChunks.join("")) ?? null)
		: undefined;
}

interface IndexedSessionFile {
	path: string;
	stamp: string;
	location: SessionFileLocation | undefined;
}

/** ID/path index for addressing sessions. Discovery never parses message bodies. */
export class SessionFileIndex {
	private files = new Map<string, IndexedSessionFile>();
	private scanning?: Promise<Map<string, SessionFileLocation[]>>;

	async find(id: string): Promise<SessionFileLocation | undefined> {
		if (!id) return undefined;
		this.scanning ??= this.scan().finally(() => {
			this.scanning = undefined;
		});
		const byId = await this.scanning;
		const exact = byId.get(id);
		if (exact?.length === 1) return exact[0];
		if (exact) {
			// Copies can share an exact ID. Retain the most recently active one, as listAll did.
			const infos = await Promise.all(exact.map((entry) => SessionManager.readMetadata(entry.path)));
			const newest = infos.reduce<SessionMetadata | undefined>(
				(best, info) => (info && (!best || info.modified > best.modified) ? info : best),
				undefined,
			);
			return exact.find((entry) => entry.path === newest?.path);
		}
		// Short links are only valid when unambiguous; UUIDv7 sessions often share a prefix.
		let match: SessionFileLocation | undefined;
		for (const [candidate, locations] of byId) {
			if (!candidate.startsWith(id)) continue;
			if (match || locations.length !== 1) return undefined;
			match = locations[0];
		}
		return match;
	}

	private async scan(): Promise<Map<string, SessionFileLocation[]>> {
		const paths = await listProjectSessionPaths();
		const records = await mapWithConcurrency(paths, MAX_CONCURRENT_SESSION_DISCOVERY_LOADS, async (path) => {
			try {
				const stats = await stat(path);
				if (!stats.isFile()) return undefined;
				const stamp = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
				const previous = this.files.get(path);
				if (previous?.stamp === stamp) return previous;
				return { path, stamp, location: await readSessionFileLocation(path, stats.size) };
			} catch {
				return undefined; // Removed or unreadable files do not poison discovery.
			}
		});
		const files = new Map<string, IndexedSessionFile>();
		const byId = new Map<string, SessionFileLocation[]>();
		for (const record of records) {
			if (!record) continue;
			files.set(record.path, record);
			if (!record.location) continue;
			const locations = byId.get(record.location.id);
			if (locations) locations.push(record.location);
			else byId.set(record.location.id, [record.location]);
		}
		this.files = files;
		return byId;
	}
}

/**
 * Manages conversation sessions as append-only trees stored in JSONL files.
 *
 * Each session entry has an id and parentId forming a tree structure. The "leaf"
 * pointer tracks the current position. Appending creates a child of the current leaf.
 * Branching moves the leaf to an earlier entry, allowing new branches without
 * modifying history.
 *
 * Use buildSessionContext() to get the resolved message list for the LLM, which
 * handles compaction summaries and follows the path from root to current leaf.
 */
export class SessionManager {
	private sessionId: string = "";
	private sessionFile: string | undefined;
	private sessionDir: string;
	private customSessionDir: string | undefined;
	private cwd: string;
	private persist: boolean;
	private flushed: boolean = false;
	private fileEntries: FileEntry[] = [];
	private byId: Map<string, SessionEntry> = new Map();
	private labelsById: Map<string, string> = new Map();
	private labelTimestampsById: Map<string, string> = new Map();
	private leafId: string | null = null;
	private activeBranch?: SessionEntry[];
	private projection?: SessionProjection;
	private fileMessages?: SessionFileMessages;
	/** Entries recorded after a compaction must not predate it (see getEntriesAfterLatestCompaction). */
	private latestCompactionTime = 0;

	private constructor(
		cwd: string,
		sessionDir: string,
		sessionFile: string | undefined,
		persist: boolean,
		newSessionOptions?: NewSessionOptions,
		preloadedFileEntries?: FileEntry[],
		preloadedSpans?: Map<string, SessionLineSpan>,
	) {
		this.cwd = resolvePath(cwd);
		this.sessionDir = normalizePath(sessionDir);
		this.customSessionDir = this.sessionDir !== getDefaultSessionDirPath(this.cwd) ? this.sessionDir : undefined;
		this.persist = persist;
		if (persist && this.sessionDir && !existsSync(this.sessionDir)) {
			mkdirSync(this.sessionDir, { recursive: true });
		}

		if (sessionFile) {
			this._setSessionFile(sessionFile, preloadedFileEntries, preloadedSpans);
		} else if (preloadedFileEntries?.length) {
			this._loadEntries(preloadedFileEntries, newSessionOptions);
		} else {
			this.newSession(newSessionOptions);
		}
	}

	/** Switch to a different session file (used for resume and branching) */
	setSessionFile(sessionFile: string): void {
		this._setSessionFile(sessionFile);
	}

	private _setSessionFile(
		sessionFile: string,
		preloadedFileEntries?: FileEntry[],
		spans = new Map<string, SessionLineSpan>(),
	): void {
		this.sessionFile = resolvePath(sessionFile);
		if (existsSync(this.sessionFile)) {
			const entries = preloadedFileEntries ?? loadEntriesFromFile(this.sessionFile, spans);

			// If file was empty, initialize it with a valid session header. If it was
			// non-empty but did not parse as a nanopi session, fail without modifying it.
			if (entries.length === 0) {
				const explicitPath = this.sessionFile;
				if (statSync(explicitPath).size > 0) {
					throw new Error(`Session file is not a valid ${APP_NAME} session: ${explicitPath}`);
				}
				this.newSession();
				this.sessionFile = explicitPath;
				this._rewriteFile();
				this.flushed = true;
				return;
			}

			this.fileMessages = this.persist ? new SessionFileMessages(this.sessionFile, spans) : undefined;
			this._loadEntries(entries);
			this.flushed = true;
			this._deferInactiveMessages();
		} else {
			const explicitPath = this.sessionFile;
			this.newSession();
			this.sessionFile = explicitPath; // preserve explicit path from --session flag
		}
	}

	newSession(options?: NewSessionOptions): string | undefined {
		if (options?.id !== undefined) {
			assertValidSessionId(options.id);
		}
		this.sessionId = options?.id ?? createSessionId();
		const timestamp = new Date().toISOString();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.sessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: options?.parentSession,
		};
		this.fileEntries = [header];
		this.byId.clear();
		this.labelsById.clear();
		this.labelTimestampsById.clear();
		this._setLeaf(null);
		this.activeBranch = undefined;
		this.projection = undefined;
		this.fileMessages = undefined;
		this.latestCompactionTime = 0;
		this.flushed = false;

		if (this.persist) {
			const fileTimestamp = timestamp.replace(/[:.]/g, "-");
			this.sessionFile = join(this.getSessionDir(), `${fileTimestamp}_${this.sessionId}.jsonl`);
		}
		return this.sessionFile;
	}

	private _loadEntries(entries: FileEntry[], options?: NewSessionOptions): void {
		const header = entries.find((e) => e.type === "session") as SessionHeader | undefined;

		if (header) {
			// Copy: the caller keeps its array (loaded entries are often fixtures or preloaded
			// records), and appends must not grow the caller's list behind its back.
			this.fileEntries = entries.slice();
			this.sessionId = header.id;

			if (migrateToCurrentVersion(this.fileEntries)) {
				this._rewriteFile();
			}
		} else {
			this.newSession(options);
			this.fileEntries = this.fileEntries.concat(entries);
		}

		this._buildIndex();
	}

	private _buildIndex(): void {
		this.activeBranch = undefined;
		this.projection = undefined;
		this.byId.clear();
		this.labelsById.clear();
		this.labelTimestampsById.clear();
		this.leafId = null;
		this.latestCompactionTime = 0;
		for (const entry of this.fileEntries) {
			if (entry.type === "session") continue;
			this.byId.set(entry.id, entry);
			this.leafId = entry.id;
			if (entry.type === "compaction") {
				this.latestCompactionTime = Math.max(this.latestCompactionTime, Date.parse(entry.timestamp) || 0);
			}
			if (entry.type === "label") {
				if (entry.label) {
					this.labelsById.set(entry.targetId, entry.label);
					this.labelTimestampsById.set(entry.targetId, entry.timestamp);
				} else {
					this.labelsById.delete(entry.targetId);
					this.labelTimestampsById.delete(entry.targetId);
				}
			}
		}
		// An inserted compaction is written after the entries it precedes but never moves the
		// leaf; restore the leaf that was current when it was written.
		const leaf = this.leafId ? this.byId.get(this.leafId) : undefined;
		if (leaf?.type === "compaction" && this.byId.get(leaf.firstKeptEntryId)?.parentId === leaf.id) {
			const previous = this.fileEntries.findLast((entry) => entry !== leaf && entry.type !== "session");
			this.leafId = previous && previous.type !== "session" ? previous.id : null;
		}
	}

	/** Timestamp for a new entry: never earlier than the latest compaction. */
	private _entryTimestamp(): string {
		return new Date(Math.max(Date.now(), this.latestCompactionTime)).toISOString();
	}

	private _rewriteFile(entries = this.fileEntries): void {
		if (!this.persist || !this.sessionFile) return;
		const spans = writeEntriesAtomically(this.sessionFile, entries);
		if (this.fileMessages?.path === this.sessionFile) this.fileMessages.spans = spans;
		else this.fileMessages = new SessionFileMessages(this.sessionFile, spans);
	}

	private _deferInactiveMessages(rebind = false): void {
		if (!this.fileMessages || (!rebind && this.latestCompactionTime === 0)) return;
		const active = this.latestCompactionTime > 0 ? new Set(this.buildContextEntries()) : undefined;
		for (const entry of this.fileEntries) {
			if (entry.type === "message") this.fileMessages.defer(entry, active !== undefined && !active.has(entry));
		}
		this.projection = undefined;
	}

	isPersisted(): boolean {
		return this.persist;
	}

	getCwd(): string {
		return this.cwd;
	}

	getSessionDir(): string {
		return this.sessionDir;
	}

	/** Explicit custom dir, or undefined when the manager uses the cwd default. */
	getCustomSessionDir(): string | undefined {
		return this.customSessionDir;
	}

	usesDefaultSessionDir(): boolean {
		return this.customSessionDir === undefined;
	}

	getSessionId(): string {
		return this.sessionId;
	}

	getSessionFile(): string | undefined {
		return this.sessionFile;
	}

	/**
	 * A new session file is normally created once the session contains a user or assistant message.
	 * Setup entries alone (model, thinking level, system prompt) stay in memory so opening and
	 * closing nanopi without chatting leaves no file behind. Starting at the user message (not the
	 * first assistant reply) keeps the prompt on disk if the first turn never completes (#10000).
	 */
	private _hasConversation(): boolean {
		return this.fileEntries.some(isConversationEntry);
	}

	_persist(entry: SessionEntry, persistImmediately = false): void {
		if (!this.persist || !this.sessionFile) return;

		if (!this.flushed) {
			// The caller commits the entry after this returns, so `entry` is not in `fileEntries` yet.
			if (!(persistImmediately || this._hasConversation() || isConversationEntry(entry))) return;
			const spans = writeSessionEntries(this.sessionFile, [...this.fileEntries, entry]);
			this.fileMessages = new SessionFileMessages(this.sessionFile, spans);
			this.flushed = true;
			this._deferInactiveMessages(true);
		} else {
			const line = `${JSON.stringify(entry)}\n`;
			const offset = entry.type === "message" ? statSync(this.sessionFile).size : 0;
			appendFileSync(this.sessionFile, line);
			if (entry.type === "message") {
				this.fileMessages?.spans.set(entry.id, { offset, length: Buffer.byteLength(line) - 1 });
			}
		}
	}

	/**
	 * Commit `entry` and move the leaf to it.
	 *
	 * The write happens first: a failed append (a session directory deleted underneath a running
	 * agent, a full disk) used to leave the entry in memory with its leaf already advanced, so the
	 * conversation kept growing past a record that never reached disk and the file on reopen was
	 * missing messages the model had been told about. Throwing before the in-memory commit keeps
	 * memory and file in the same state.
	 */
	private _appendEntry(entry: SessionEntry, persistImmediately?: boolean): void {
		this._persist(entry, persistImmediately);
		this.fileEntries.push(entry);
		this.byId.set(entry.id, entry);
		this.leafId = entry.id;
		this.activeBranch?.push(entry);
		this.projection = undefined;
	}

	/** Append a message as child of current leaf, then advance leaf. Returns entry id.
	 * Does not allow writing CompactionSummaryMessage and BranchSummaryMessage directly.
	 * Reason: we want these to be top-level entries in the session, not message session entries,
	 * so it is easier to find them.
	 * These need to be appended via appendCompaction() and appendBranchSummary() methods.
	 */
	appendMessage(message: Message | CustomMessage | BashExecutionMessage): string {
		const entry: SessionMessageEntry = {
			type: "message",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: this._entryTimestamp(),
			message,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a thinking level change as child of current leaf, then advance leaf. Returns entry id. */
	appendThinkingLevelChange(thinkingLevel: string): string {
		const entry: ThinkingLevelChangeEntry = {
			type: "thinking_level_change",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: this._entryTimestamp(),
			thinkingLevel,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a model change as child of current leaf, then advance leaf. Returns entry id. */
	appendModelChange(provider: string, modelId: string): string {
		const entry: ModelChangeEntry = {
			type: "model_change",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: this._entryTimestamp(),
			provider,
			modelId,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append model-attributed usage that does not participate in LLM context. Returns the appended entry. */
	appendUsage(kind: string, provider: string, model: string, usage: Usage, note?: string): UsageEntry {
		const entry: UsageEntry = {
			type: "usage",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: this._entryTimestamp(),
			kind,
			provider,
			model,
			usage,
			...(note ? { note } : {}),
		};
		this._appendEntry(entry);
		return entry;
	}

	/**
	 * Record a compaction summary at its boundary and return its id.
	 *
	 * The summary is inserted as the parent of `firstKeptEntryId`, so every entry from the
	 * kept boundary onward (including entries added while the summary was generated, and
	 * branches started from them) inherits it. The leaf does not move. The system checkpoint
	 * is taken at the insertion point; system messages in the kept range replay after it.
	 * Retain-none summaries, kept entries off the current branch, and branches that already
	 * hold a compaction after the kept boundary are appended at the leaf instead.
	 *
	 * The entry is written at the end of the file to keep file order chronological, so
	 * re-parenting a persisted kept entry needs an atomic rewrite.
	 */
	appendCompaction<T = unknown>(
		summary: string,
		firstKeptEntryId: string | null,
		tokensBefore: number,
		details?: T,
		fromHook?: boolean,
		usage?: Usage,
	): string {
		const id = generateId(this.byId);
		const branch = this.getBranch();
		const keptIndex = firstKeptEntryId ? branch.findIndex((entry) => entry.id === firstKeptEntryId) : -1;
		const kept =
			keptIndex >= 0 && !branch.slice(keptIndex).some((entry) => entry.type === "compaction")
				? branch[keptIndex]
				: undefined;
		// Kept entries must be strictly older than the summary, so later readers can separate
		// them from entries recorded after it (getEntriesAfterLatestCompaction).
		let latestKept = Number.NEGATIVE_INFINITY;
		if (kept) {
			for (let i = keptIndex; i < branch.length; i++) {
				latestKept = Math.max(latestKept, Date.parse(branch[i].timestamp) || 0);
			}
		}
		const time = Math.max(Date.now(), latestKept + 1);
		const timestamp = new Date(time).toISOString();
		const parentId = kept ? kept.parentId : this.leafId;
		const systemMessage = getCurrentSystemMessage(
			parentId === null ? [] : projectSessionPath(this.getBranch(parentId)).messages,
		);
		const entry: CompactionEntry<T> = {
			type: "compaction",
			id,
			parentId,
			timestamp,
			summary,
			firstKeptEntryId: firstKeptEntryId ?? id,
			tokensBefore,
			details,
			usage,
			fromHook,
			...(systemMessage ? { systemMessage: { ...systemMessage, timestamp: new Date(timestamp).getTime() } } : {}),
		};
		if (!kept) {
			this._appendEntry(entry);
			this.latestCompactionTime = time;
			this._deferInactiveMessages();
			return entry.id;
		}

		if (this.persist && this.sessionFile && this.flushed) {
			this._rewriteFile([
				...this.fileEntries.map((fileEntry) => (fileEntry === kept ? { ...kept, parentId: id } : fileEntry)),
				entry,
			]);
		} else {
			this._persist(entry);
		}
		// Re-parent in place only after the write succeeded; existing references stay valid.
		kept.parentId = id;
		this.latestCompactionTime = time;
		this.fileEntries.push(entry);
		this.byId.set(entry.id, entry);
		this.activeBranch = undefined;
		this.projection = undefined;
		this._deferInactiveMessages();
		return entry.id;
	}

	/** Append a custom entry (for extensions) as child of current leaf, then advance leaf. Returns entry id. */
	appendCustomEntry(customType: string, data?: unknown, options?: AppendCustomEntryOptions): string {
		const entry: CustomEntry = {
			type: "custom",
			customType,
			data,
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: this._entryTimestamp(),
		};
		this._appendEntry(entry, options?.persistImmediately);
		return entry.id;
	}

	/** Append a session info entry (e.g., display name). Returns entry id. */
	appendSessionInfo(name: string): string {
		const sanitizedName = name.replace(/[\r\n]+/g, " ").trim();
		const entry: SessionInfoEntry = {
			type: "session_info",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: this._entryTimestamp(),
			name: sanitizedName,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Get the current session name from the latest session_info entry, if any. */
	getSessionName(): string | undefined {
		// Walk entries in reverse to find the latest session_info entry.
		// Empty names explicitly clear the session title. Reads fileEntries directly: the footer
		// calls this on every frame, and getEntries() copies the whole session.
		for (let i = this.fileEntries.length - 1; i >= 0; i--) {
			const entry = this.fileEntries[i];
			if (entry.type === "session_info") {
				return entry.name?.trim() || undefined;
			}
		}
		return undefined;
	}

	/**
	 * Append a custom message entry (for extensions) that participates in LLM context.
	 * @param customType RegisteredModule identifier for filtering on reload
	 * @param content Message content (string or TextContent/ImageContent array)
	 * @param display Whether to show in TUI (true = styled display, false = hidden)
	 * @param details Optional extension-specific metadata (not sent to LLM)
	 * @returns Entry id
	 */
	appendCustomMessageEntry<T = unknown>(
		customType: string,
		content: string | (TextContent | ImageContent)[],
		display: boolean,
		details?: T,
	): string {
		const entry: CustomMessageEntry<T> = {
			type: "custom_message",
			customType,
			content,
			display,
			details,
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: this._entryTimestamp(),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/**
	 * Append content recalled from earlier in the session. The recalled text is copied into
	 * the entry, and the projection replays it after the point that asked for it.
	 */
	appendContextRecall(refs: number[], sourceEntryIds: string[], content: string, requestedBy?: string): string {
		const entry: ContextRecallEntry = {
			type: "context_recall",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: this._entryTimestamp(),
			refs,
			sourceEntryIds,
			content,
			...(requestedBy ? { requestedBy } : {}),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a branch-local edit to an earlier model-visible entry. */
	appendContextEdit(targetId: string, replacement: ContextEditEntry["replacement"]): string {
		if (
			replacement !== null &&
			(typeof replacement !== "object" ||
				!("content" in replacement) ||
				(typeof replacement.content !== "string" && !Array.isArray(replacement.content)))
		) {
			throw new Error("Context edit replacement must be null or contain string/array content");
		}
		const target = this.byId.get(targetId);
		if (!target) throw new Error(`Entry ${targetId} not found`);
		if (!this.getBranch().some((entry) => entry.id === targetId)) {
			throw new Error(`Entry ${targetId} is not on the active branch`);
		}
		const editable =
			target.type === "custom_message" ||
			(target.type === "message" &&
				(target.message.role === "user" ||
					target.message.role === "assistant" ||
					target.message.role === "toolResult"));
		if (!editable) throw new Error(`Entry ${targetId} does not contribute editable model content`);
		const targetRole = target.type === "message" ? target.message.role : "custom";
		const normalizedReplacement =
			replacement !== null &&
			(targetRole === "assistant" || targetRole === "toolResult") &&
			typeof replacement.content === "string"
				? { content: [{ type: "text" as const, text: replacement.content }] }
				: replacement;
		const entry: ContextEditEntry = {
			type: "context_edit",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: this._entryTimestamp(),
			targetId,
			replacement: normalizedReplacement,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	// =========================================================================
	// Tree Traversal
	// =========================================================================

	getLeafId(): string | null {
		return this.leafId;
	}

	getLeafEntry(): SessionEntry | undefined {
		return this.leafId ? this.byId.get(this.leafId) : undefined;
	}

	getEntry(id: string): SessionEntry | undefined {
		return this.byId.get(id);
	}

	/**
	 * Get all direct children of an entry.
	 */
	getChildren(parentId: string): SessionEntry[] {
		const children: SessionEntry[] = [];
		for (const entry of this.byId.values()) {
			if (entry.parentId === parentId) {
				children.push(entry);
			}
		}
		return children;
	}

	/**
	 * Get the label for an entry, if any.
	 */
	getLabel(id: string): string | undefined {
		return this.labelsById.get(id);
	}

	/**
	 * Set or clear a label on an entry.
	 * Labels are user-defined markers for bookmarking/navigation.
	 * Pass undefined or empty string to clear the label.
	 */
	appendLabelChange(targetId: string, label: string | undefined): string {
		if (!this.byId.has(targetId)) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const entry: LabelEntry = {
			type: "label",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: this._entryTimestamp(),
			targetId,
			label,
		};
		this._appendEntry(entry);
		if (label) {
			this.labelsById.set(targetId, label);
			this.labelTimestampsById.set(targetId, entry.timestamp);
		} else {
			this.labelsById.delete(targetId);
			this.labelTimestampsById.delete(targetId);
		}
		return entry.id;
	}

	/**
	 * Walk from entry to root, returning all entries in path order.
	 * Includes all entry types (messages, compaction, model changes, etc.).
	 * Use buildSessionContext() to get the resolved messages for the LLM.
	 */
	getBranch(fromId?: string): SessionEntry[] {
		if (fromId === undefined || fromId === this.leafId) return [...this._getActiveBranch()];
		return this._collectBranch(fromId);
	}

	private _getActiveBranch(): SessionEntry[] {
		this.activeBranch ??= this._collectBranch(this.leafId);
		return this.activeBranch;
	}

	private _collectBranch(startId: string | null): SessionEntry[] {
		const path: SessionEntry[] = [];
		let current = startId ? this.byId.get(startId) : undefined;
		while (current) {
			path.push(current);
			current = current.parentId ? this.byId.get(current.parentId) : undefined;
		}
		path.reverse();
		return path;
	}

	/**
	 * Build the active, compaction-aware entry list for context/rendering.
	 * Uses tree traversal from current leaf.
	 */
	buildContextEntries(): SessionEntry[] {
		return selectContextEntries(this._getActiveBranch());
	}

	/**
	 * Build the session context (what gets sent to the LLM).
	 * Uses tree traversal from current leaf.
	 */
	buildSessionProjection(): SessionProjection {
		this.projection ??= projectSessionPath(this._getActiveBranch());
		const { entries, messages, thinkingLevel, model } = this.projection;
		return {
			entries: entries.map((entry) => ({ sourceEntry: entry.sourceEntry, messages: [...entry.messages] })),
			messages: [...messages],
			thinkingLevel,
			model: model && { ...model },
		};
	}

	buildSessionContext(): SessionContext {
		const { messages, thinkingLevel, model } = this.buildSessionProjection();
		return { messages, thinkingLevel, model };
	}

	/**
	 * Get session header.
	 */
	getHeader(): SessionHeader | null {
		const h = this.fileEntries.find((e) => e.type === "session");
		return h ? (h as SessionHeader) : null;
	}

	/** Number of session entries (excludes header), without copying them like `getEntries()`. */
	getEntryCount(): number {
		return this.byId.size;
	}

	/**
	 * Get all session entries (excludes header). Returns a shallow copy.
	 * The session is append-only: use appendXXX() to add entries, branch() to
	 * change the leaf pointer. Entries cannot be modified or deleted.
	 */
	getEntries(): SessionEntry[] {
		return this.fileEntries.filter((e): e is SessionEntry => e.type !== "session");
	}

	/**
	 * Get the session as a tree structure. Returns a shallow defensive copy of all entries.
	 * A well-formed session has exactly one root (first entry with parentId === null).
	 * Orphaned entries (broken parent chain) are also returned as roots.
	 */
	getTree(): SessionTreeNode[] {
		const entries = this.getEntries();
		const nodeMap = new Map<string, SessionTreeNode>();
		const roots: SessionTreeNode[] = [];

		// Create nodes with resolved labels
		for (const entry of entries) {
			const label = this.labelsById.get(entry.id);
			const labelTimestamp = this.labelTimestampsById.get(entry.id);
			nodeMap.set(entry.id, { entry, children: [], label, labelTimestamp });
		}

		// Build tree
		for (const entry of entries) {
			const node = nodeMap.get(entry.id)!;
			if (entry.parentId === null || entry.parentId === entry.id) {
				roots.push(node);
			} else {
				const parent = nodeMap.get(entry.parentId);
				if (parent) {
					parent.children.push(node);
				} else {
					// Orphan - treat as root
					roots.push(node);
				}
			}
		}

		// Sort children by timestamp (oldest first, newest at bottom)
		// Use iterative approach to avoid stack overflow on deep trees
		const stack: SessionTreeNode[] = [...roots];
		while (stack.length > 0) {
			const node = stack.pop()!;
			node.children.sort((a, b) => new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime());
			stack.push(...node.children);
		}

		return roots;
	}

	// =========================================================================
	// Branching
	// =========================================================================

	/**
	 * Start a new branch from an earlier entry.
	 * Moves the leaf pointer to the specified entry. The next appendXXX() call
	 * will create a child of that entry, forming a new branch. Existing entries
	 * are not modified or deleted.
	 */
	branch(branchFromId: string): void {
		if (!this.byId.has(branchFromId)) {
			throw new Error(`Entry ${branchFromId} not found`);
		}
		this._setLeaf(branchFromId);
	}

	private _setLeaf(id: string | null): void {
		if (id === this.leafId) return;
		this.leafId = id;
		this.activeBranch = undefined;
		this.projection = undefined;
	}

	/**
	 * Reset the leaf pointer to null (before any entries).
	 * The next appendXXX() call will create a new root entry (parentId = null).
	 * Use this when navigating to re-edit the first user message.
	 */
	resetLeaf(): void {
		this._setLeaf(null);
	}

	/**
	 * Start a new branch with a summary of the abandoned path.
	 * Same as branch(), but also appends a branch_summary entry that captures
	 * context from the abandoned conversation path.
	 */
	branchWithSummary(
		branchFromId: string | null,
		summary: string,
		details?: unknown,
		fromHook?: boolean,
		usage?: Usage,
	): string {
		if (branchFromId !== null && !this.byId.has(branchFromId)) {
			throw new Error(`Entry ${branchFromId} not found`);
		}
		const fromId = this.leafId ?? "root";
		this._setLeaf(branchFromId);
		const entry: BranchSummaryEntry = {
			type: "branch_summary",
			id: generateId(this.byId),
			parentId: branchFromId,
			timestamp: this._entryTimestamp(),
			fromId,
			summary,
			details,
			usage,
			fromHook,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/**
	 * Create a new session file containing only the path from root to the specified leaf.
	 * Useful for extracting a single conversation path from a branched session.
	 * Returns the new session file path, or undefined if not persisting.
	 */
	createBranchedSession(leafId: string): string | undefined {
		const previousSessionFile = this.sessionFile;
		const path = this.getBranch(leafId);
		if (path.length === 0) {
			throw new Error(`Entry ${leafId} not found`);
		}

		// Filter out LabelEntry from path - we'll recreate them from the resolved map.
		// Because labels are real tree entries, later entries can be children of labels;
		// removing labels requires re-chaining the retained path to avoid orphaned subtrees.
		const pathWithoutLabels: SessionEntry[] = [];
		const replacementByLabelId = new Map<string, string>();
		const pendingLabelIds: string[] = [];
		let pathParentId: string | null = null;
		for (const entry of path) {
			if (entry.type === "label") {
				pendingLabelIds.push(entry.id);
				continue;
			}
			for (const labelId of pendingLabelIds) {
				replacementByLabelId.set(labelId, entry.id);
			}
			pendingLabelIds.length = 0;
			pathWithoutLabels.push({ ...entry, parentId: pathParentId });
			pathParentId = entry.id;
		}
		// A compaction precedes its kept boundary, so remap label boundaries after the walk.
		for (const entry of pathWithoutLabels) {
			if (entry.type === "compaction" && entry.firstKeptEntryId !== entry.id) {
				entry.firstKeptEntryId = replacementByLabelId.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId;
			}
		}

		const newSessionId = createSessionId();
		const timestamp = new Date().toISOString();
		const fileTimestamp = timestamp.replace(/[:.]/g, "-");
		const newSessionFile = join(this.getSessionDir(), `${fileTimestamp}_${newSessionId}.jsonl`);

		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: this.persist ? previousSessionFile : undefined,
		};

		// Collect labels for entries in the path
		const pathEntryIds = new Set(pathWithoutLabels.map((e) => e.id));
		const labelsToWrite: Array<{ targetId: string; label: string; timestamp: string }> = [];
		for (const [targetId, label] of this.labelsById) {
			if (pathEntryIds.has(targetId)) {
				labelsToWrite.push({ targetId, label, timestamp: this.labelTimestampsById.get(targetId)! });
			}
		}

		if (this.persist) {
			// Build label entries
			const lastEntryId = pathWithoutLabels[pathWithoutLabels.length - 1]?.id || null;
			let parentId = lastEntryId;
			const labelEntries: LabelEntry[] = [];
			for (const { targetId, label, timestamp: labelTimestamp } of labelsToWrite) {
				const labelEntry: LabelEntry = {
					type: "label",
					id: generateId(new Set(pathEntryIds)),
					parentId,
					timestamp: labelTimestamp,
					targetId,
					label,
				};
				pathEntryIds.add(labelEntry.id);
				labelEntries.push(labelEntry);
				parentId = labelEntry.id;
			}

			this.fileEntries = [header, ...pathWithoutLabels, ...labelEntries];
			this.sessionId = newSessionId;
			this.sessionFile = newSessionFile;
			this._buildIndex();

			// Use the same rule as _persist(): write now if the branched path already
			// has a conversation, otherwise let _persist() create the file later.
			if (this._hasConversation()) {
				this._rewriteFile();
				this.flushed = true;
				this._deferInactiveMessages(true);
			} else {
				this.flushed = false;
			}

			return newSessionFile;
		}

		// In-memory mode: replace current session with the path + labels
		const labelEntries: LabelEntry[] = [];
		let parentId = pathWithoutLabels[pathWithoutLabels.length - 1]?.id || null;
		for (const { targetId, label, timestamp: labelTimestamp } of labelsToWrite) {
			const labelEntry: LabelEntry = {
				type: "label",
				id: generateId(new Set([...pathEntryIds, ...labelEntries.map((e) => e.id)])),
				parentId,
				timestamp: labelTimestamp,
				targetId,
				label,
			};
			labelEntries.push(labelEntry);
			parentId = labelEntry.id;
		}
		this.fileEntries = [header, ...pathWithoutLabels, ...labelEntries];
		this.sessionId = newSessionId;
		this._buildIndex();
		return undefined;
	}

	/**
	 * Create a new session.
	 * @param cwd Working directory (stored in session header)
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.nanopi/agent/sessions/<encoded-cwd>/).
	 */
	static create(cwd: string, sessionDir?: string, options?: NewSessionOptions): SessionManager {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		return new SessionManager(cwd, dir, undefined, true, options);
	}

	/**
	 * Open a specific session file.
	 * @param path Path to session file
	 * @param sessionDir Optional session directory for /new or /branch. If omitted, derives from file's parent.
	 * @param cwdOverride Optional cwd override instead of the session header cwd.
	 */
	static open(path: string, sessionDir?: string, cwdOverride?: string): SessionManager {
		const resolvedPath = resolvePath(path);
		let header: SessionHeader | null = null;
		let preloadedFileEntries: FileEntry[] | undefined;
		let preloadedSpans: Map<string, SessionLineSpan> | undefined;
		if (cwdOverride === undefined && existsSync(resolvedPath)) {
			try {
				header = readSessionHeader(resolvedPath);
			} catch (error) {
				if (!(error instanceof SessionHeaderScanLimitError)) throw error;
				// The bounded scan is only a discovery optimization. A full load remains
				// authoritative for legacy files with very large headers or prefixes.
				preloadedSpans = new Map();
				preloadedFileEntries = loadEntriesFromFile(resolvedPath, preloadedSpans);
				const firstEntry = preloadedFileEntries[0];
				header = firstEntry?.type === "session" ? firstEntry : null;
			}
		}
		const cwd = cwdOverride ?? (header ? getSessionHeaderCwd(header) : undefined) ?? process.cwd();
		// If no sessionDir provided, derive from file's parent directory
		const dir = sessionDir ? normalizePath(sessionDir) : resolve(resolvedPath, "..");
		return new SessionManager(cwd, dir, resolvedPath, true, undefined, preloadedFileEntries, preloadedSpans);
	}

	/**
	 * Continue the most recent session, or create new if none.
	 * @param cwd Working directory
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.nanopi/agent/sessions/<encoded-cwd>/).
	 */
	static continueRecent(cwd: string, sessionDir?: string): SessionManager {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && dir !== getDefaultSessionDirPath(cwd);
		const mostRecent = findMostRecentSession(dir, filterCwd ? cwd : undefined);
		if (mostRecent) {
			return new SessionManager(cwd, dir, mostRecent, true);
		}
		return new SessionManager(cwd, dir, undefined, true);
	}

	/** Create an in-memory session (no file persistence), optionally from entries held outside the filesystem. */
	static inMemory(cwd: string = process.cwd(), options?: NewSessionOptions, entries?: FileEntry[]): SessionManager {
		return new SessionManager(cwd, "", undefined, false, options, entries);
	}

	/**
	 * Fork a session from another project directory into the current project.
	 * Creates a new session in the target cwd with the full history from the source session.
	 * @param sourcePath Path to the source session file
	 * @param targetCwd Target working directory (where the new session will be stored)
	 * @param sessionDir Optional session directory. If omitted, uses default for targetCwd.
	 */
	static forkFrom(
		sourcePath: string,
		targetCwd: string,
		sessionDir?: string,
		options?: NewSessionOptions,
	): SessionManager {
		const resolvedSourcePath = resolvePath(sourcePath);
		const resolvedTargetCwd = resolvePath(targetCwd);
		const sourceEntries = loadEntriesFromFile(resolvedSourcePath);
		if (sourceEntries.length === 0) {
			throw new Error(`Cannot fork: source session file is empty or invalid: ${resolvedSourcePath}`);
		}

		const sourceHeader = sourceEntries.find((e) => e.type === "session") as SessionHeader | undefined;
		if (!sourceHeader) {
			throw new Error(`Cannot fork: source session has no header: ${resolvedSourcePath}`);
		}

		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(resolvedTargetCwd);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}

		// Create new session file with new ID but forked content
		if (options?.id !== undefined) {
			assertValidSessionId(options.id);
		}
		const newSessionId = options?.id ?? createSessionId();
		const timestamp = new Date().toISOString();
		const fileTimestamp = timestamp.replace(/[:.]/g, "-");
		const newSessionFile = join(dir, `${fileTimestamp}_${newSessionId}.jsonl`);

		// Write new header pointing to source as parent, with updated cwd
		const newHeader: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: resolvedTargetCwd,
			parentSession: resolvedSourcePath,
		};
		// Write the header and all non-header entries through one fd. Reopening the file per entry
		// is slow where open/close is expensive (e.g. filesystem security monitors).
		const fd = openSync(newSessionFile, "wx");
		try {
			writeFileSync(fd, `${JSON.stringify(newHeader)}\n`);
			for (const entry of sourceEntries) {
				if (entry.type !== "session") {
					writeFileSync(fd, `${JSON.stringify(entry)}\n`);
				}
			}
		} finally {
			closeSync(fd);
		}

		return new SessionManager(resolvedTargetCwd, dir, newSessionFile, true);
	}

	/**
	 * Find an exact session ID without loading transcript bodies.
	 * @param cwd Working directory (used to compute default session directory)
	 * @param id Exact session ID
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.nanopi/agent/sessions/<encoded-cwd>/).
	 */
	static findById(cwd: string, id: string, sessionDir?: string): string | undefined {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && dir !== getDefaultSessionDirPath(cwd);
		const resolvedCwd = resolvePath(cwd);

		try {
			for (const file of readdirSync(dir)) {
				if (!file.endsWith(".jsonl")) continue;
				const path = join(dir, file);
				const header = readSessionHeaderForDiscovery(path);
				if (header?.id !== id) continue;
				if (filterCwd && !sessionCwdMatches(getSessionHeaderCwd(header), resolvedCwd)) continue;
				return path;
			}
		} catch {
			// Exact session discovery is best-effort, matching list().
		}
		return undefined;
	}

	/**
	 * List all sessions for a directory.
	 * @param cwd Working directory (used to compute default session directory)
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.nanopi/agent/sessions/<encoded-cwd>/).
	 * @param onProgress Optional callback for progress updates (loaded, total)
	 */
	static async list(
		cwd: string,
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
	): Promise<SessionInfo[]> {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && dir !== getDefaultSessionDirPath(cwd);
		const resolvedCwd = resolvePath(cwd);
		const includeSession = (session: SessionInfo) => !filterCwd || sessionCwdMatches(session.cwd, resolvedCwd);
		const progress: SessionListProgress | undefined = onProgress
			? (loaded, total, partialSessions, errors) =>
					onProgress(loaded, total, partialSessions?.filter(includeSession), errors)
			: undefined;
		const sessions = (await listSessionsFromDir(dir, progress, signal)).filter(includeSession);
		return sortSessionInfos(sessions);
	}

	/**
	 * List all sessions across all project directories.
	 * @param onProgress Optional callback for progress updates (loaded, total)
	 */
	static async listAll(onProgress?: SessionListProgress, signal?: AbortSignal): Promise<SessionInfo[]>;
	static async listAll(
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
	): Promise<SessionInfo[]>;
	static async listAll(
		sessionDirOrOnProgress?: string | SessionListProgress,
		onProgressOrSignal?: SessionListProgress | AbortSignal,
		signal?: AbortSignal,
	): Promise<SessionInfo[]> {
		const customSessionDir =
			typeof sessionDirOrOnProgress === "string" ? normalizePath(sessionDirOrOnProgress) : undefined;
		const progress =
			typeof sessionDirOrOnProgress === "function"
				? sessionDirOrOnProgress
				: typeof onProgressOrSignal === "function"
					? onProgressOrSignal
					: undefined;
		const abortSignal =
			typeof sessionDirOrOnProgress === "string" || typeof onProgressOrSignal === "function"
				? signal
				: (onProgressOrSignal ?? signal);
		abortSignal?.throwIfAborted();
		if (customSessionDir) {
			return sortSessionInfos(await listSessionsFromDir(customSessionDir, progress, abortSignal));
		}

		return SessionManager.listProjectSessions(true, progress, abortSignal);
	}

	/** List display metadata without building an index of message text. */
	static listAllMetadata(): Promise<SessionMetadata[]> {
		return SessionManager.listProjectSessions(false);
	}

	/** Read the metadata of one located session without assembling its search text. */
	static async readMetadata(path: string): Promise<SessionMetadata | undefined> {
		return (await buildSessionInfo(path, undefined, undefined, undefined, false)) ?? undefined;
	}

	private static async listProjectSessions(
		includeSearchText: boolean,
		progress?: SessionListProgress,
		abortSignal?: AbortSignal,
	): Promise<SessionInfo[]> {
		const errors: SessionDiscoveryError[] = [];
		try {
			const allFiles = await listProjectSessionPaths((error) => errors.push(error), abortSignal);
			const candidates = await mapWithConcurrency(
				allFiles,
				MAX_CONCURRENT_SESSION_DISCOVERY_LOADS,
				async (path): Promise<SessionFileCandidate> => {
					try {
						return { path, stats: await stat(path) };
					} catch {
						return { path };
					}
				},
				abortSignal,
			);
			candidates.sort(
				(a, b) =>
					(b.stats?.mtimeMs ?? Number.NEGATIVE_INFINITY) - (a.stats?.mtimeMs ?? Number.NEGATIVE_INFINITY) ||
					basename(b.path).localeCompare(basename(a.path)),
			);

			const totalFiles = candidates.length;
			let loaded = 0;
			let firstCandidateLoaded = false;
			const partialSessions: SessionInfo[] = [];
			const results = await buildSessionInfosWithConcurrency(
				candidates,
				(info, index) => {
					loaded++;
					if (index === 0) firstCandidateLoaded = true;
					if (info) partialSessions.push(info);
					const publishPartial =
						firstCandidateLoaded &&
						(index === 0 || loaded % ALL_SESSION_LIST_PUBLISH_INTERVAL === 0 || loaded === totalFiles);
					progress?.(loaded, totalFiles, publishPartial ? sortSessionInfos([...partialSessions]) : undefined, [
						...errors,
					]);
				},
				abortSignal,
				(error) => errors.push(error),
				includeSearchText,
			);
			if (totalFiles === 0) progress?.(0, 0, [], [...errors]);

			return sortSessionInfos(results.filter((info): info is SessionInfo => info !== null));
		} catch (error) {
			// Same as listSessionsFromDir: an unreadable sessions root is a failure to report, not an
			// empty history.
			abortSignal?.throwIfAborted();
			throw error;
		}
	}
}

// Package-internal: reading one session file, migrating a v1 entry list, and picking the newest file
// in a directory are steps inside `SessionManager`. `SessionManager`, `SessionInfo` and
// `assertValidSessionId` are the public shape; the three below stay path-importable for the tests
// and the resume path that drive a fixture directly.
export { findMostRecentSession, loadEntriesFromFile, migrateSessionEntries };
