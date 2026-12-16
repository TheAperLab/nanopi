import { closeSync, openSync, readSync } from "node:fs";
import type { AgentMessage } from "@nanopi/pi-agent-core";
import type { SessionMessageEntry } from "./session-store.ts";

export interface SessionLineSpan {
	offset: number;
	length: number;
}

const SESSION_READ_BUFFER_SIZE = 1024 * 1024;
const MIN_COLD_LINE_BYTES = 4096;
const MAX_CACHE_BYTES = 256 * 1024;
const BODY_FIELDS = [
	"content",
	"details",
	"structuredContent",
	"output",
	"sections",
	"toolsAdded",
	"toolsRemoved",
] as const;
type MessageBodyFields = Partial<Record<(typeof BODY_FIELDS)[number], unknown>>;

/** Visit physical JSONL lines without keeping the file in memory. Returns whether the last line lacked a newline. */
export function scanSessionLines(file: string, visit: (line: Buffer, offset: number) => void): boolean {
	const chunks: Buffer[] = [];
	let offset = 0;
	const fd = openSync(file, "r");
	try {
		const buffer = Buffer.allocUnsafe(SESSION_READ_BUFFER_SIZE);
		while (true) {
			const length = readSync(fd, buffer, 0, buffer.length, null);
			if (length === 0) break;
			// Physical offsets include malformed lines and don't depend on UTF-8 decoding.
			const bytes = buffer.subarray(0, length);
			let start = 0;
			for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
				let line = bytes.subarray(start, end);
				if (chunks.length > 0) {
					chunks.push(line);
					line = Buffer.concat(chunks);
					chunks.length = 0;
				}
				visit(line, offset);
				offset += line.length + 1;
				start = end + 1;
			}
			if (start < bytes.length) chunks.push(Buffer.from(bytes.subarray(start)));
		}
		if (chunks.length > 0) visit(Buffer.concat(chunks), offset);
		return chunks.length > 0;
	} finally {
		closeSync(fd);
	}
}

function parseMessageEntry(buffer: Buffer): SessionMessageEntry | undefined {
	try {
		const entry = JSON.parse(buffer.toString("utf8")) as SessionMessageEntry;
		return entry?.type === "message" && entry.message ? entry : undefined;
	} catch {
		return undefined;
	}
}

/** Disk-backed large message bodies. Role, usage and other metadata stay cheap to inspect. */
export class SessionFileMessages {
	readonly path: string;
	spans: Map<string, SessionLineSpan>;
	private readonly deferred = new WeakSet<AgentMessage>();
	private readonly cache = new Map<string, { message: AgentMessage & MessageBodyFields; bytes: number }>();
	private cacheBytes = 0;

	constructor(path: string, spans = new Map<string, SessionLineSpan>()) {
		this.path = path;
		this.spans = spans;
	}

	/** Rebind already deferred messages on a fork, even if they became active again. */
	defer(entry: SessionMessageEntry, inactive: boolean): void {
		if (this.deferred.has(entry.message)) return;
		const span = this.spans.get(entry.id);
		if (!span || !entry.message || typeof entry.message !== "object") return;
		const descriptors = Object.getOwnPropertyDescriptors(entry.message) as PropertyDescriptorMap;
		const fields = BODY_FIELDS.filter((key) => descriptors[key]?.enumerable);
		if (fields.length === 0) return;
		if ((!inactive || span.length < MIN_COLD_LINE_BYTES) && !fields.some((key) => descriptors[key].get)) return;
		const id = entry.id;
		for (const key of fields) {
			descriptors[key] = { enumerable: true, get: () => this.read(id)[key] };
		}
		const message = Object.defineProperties({}, descriptors) as AgentMessage;
		entry.message = message;
		this.deferred.add(message);
	}

	private read(id: string): AgentMessage & MessageBodyFields {
		const cached = this.cache.get(id);
		if (cached) {
			this.cache.delete(id);
			this.cache.set(id, cached);
			return cached.message;
		}
		const entry = this.readAtSpan(id) ?? this.reindex(id);
		if (!entry) throw new Error(`Session file no longer contains message ${id}: ${this.path}`);
		const message = entry.message;
		const bytes = this.spans.get(id)!.length;
		if (bytes <= MAX_CACHE_BYTES) {
			while (this.cacheBytes + bytes > MAX_CACHE_BYTES) {
				const oldest = this.cache.entries().next().value;
				if (!oldest) break;
				this.cache.delete(oldest[0]);
				this.cacheBytes -= oldest[1].bytes;
			}
			this.cache.set(id, { message, bytes });
			this.cacheBytes += bytes;
		}
		return message;
	}

	private readAtSpan(id: string): SessionMessageEntry | undefined {
		const span = this.spans.get(id);
		if (!span) return undefined;
		const buffer = Buffer.allocUnsafe(span.length);
		const fd = openSync(this.path, "r");
		try {
			let read = 0;
			while (read < buffer.length) {
				const bytes = readSync(fd, buffer, read, buffer.length - read, span.offset + read);
				if (bytes === 0) return undefined;
				read += bytes;
			}
		} finally {
			closeSync(fd);
		}
		const entry = parseMessageEntry(buffer);
		return entry?.id === id ? entry : undefined;
	}

	/** Another process can atomically rewrite this transcript without changing its message ids. */
	private reindex(id: string): SessionMessageEntry | undefined {
		const spans = new Map<string, SessionLineSpan>();
		let found: SessionMessageEntry | undefined;
		scanSessionLines(this.path, (line, offset) => {
			const entry = parseMessageEntry(line);
			if (!entry) return;
			spans.set(entry.id, { offset, length: line.length });
			if (entry.id === id) found = entry;
		});
		this.spans = spans;
		this.cache.clear();
		this.cacheBytes = 0;
		return found;
	}
}
