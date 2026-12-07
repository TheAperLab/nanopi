/**
 * Per-session record of the file state each `read` returned, so `edit` can tell
 * whether the text it is matching against is still what the model saw.
 *
 * This is not a lock: an edit that still matches is applied even when the file
 * moved underneath, because a warning that blocks correct work costs more than
 * the stale read it prevents. The snapshot only produces a note in the result.
 */

export interface ReadSnapshot {
	mtimeMs: number;
	size: number;
}

const MAX_ENTRIES = 512;
const snapshots = new Map<string, ReadSnapshot>();

export function recordRead(absolutePath: string, snapshot: ReadSnapshot): void {
	// Insertion-ordered: drop the oldest entry once the map outgrows real sessions.
	snapshots.delete(absolutePath);
	snapshots.set(absolutePath, snapshot);
	if (snapshots.size > MAX_ENTRIES) {
		const oldest = snapshots.keys().next();
		if (!oldest.done) snapshots.delete(oldest.value);
	}
}

export function getReadSnapshot(absolutePath: string): ReadSnapshot | undefined {
	return snapshots.get(absolutePath);
}

export function clearReadSnapshot(absolutePath: string): void {
	snapshots.delete(absolutePath);
}

/**
 * Describes how the file changed since it was read, or undefined when the
 * snapshot still matches (or when the file was never read).
 */
export function describeStaleRead(absolutePath: string, current: ReadSnapshot): string | undefined {
	const snapshot = snapshots.get(absolutePath);
	if (!snapshot) return undefined;
	if (snapshot.mtimeMs === current.mtimeMs && snapshot.size === current.size) return undefined;
	return `Note: this file changed on disk after you read it (its size went from ${snapshot.size} to ${current.size} bytes). Re-read it before the next edit so the next oldText matches what is actually there.`;
}

/**
 * Per-session record of what a full `read` already put in the model's context.
 * Unlike the advisory snapshot above, this one suppresses output, so it is
 * keyed by session and invalidated whenever compaction drops context.
 */
export interface ReadView {
	mtimeMs: number;
	size: number;
	/** Hash of the bytes that produced this view; compared against the file on every candidate re-read. */
	contentHash: string;
	/** Id of the latest compaction entry on the branch when the view was recorded. */
	generation: string;
}

const views = new Map<string, ReadView>();

function viewKey(sessionId: string, absolutePath: string): string {
	return `${sessionId}\0${absolutePath}`;
}

/** Record that a full, non-truncated read of this file reached the model in this context. */
export function recordReadView(sessionId: string, absolutePath: string, view: ReadView): void {
	views.set(viewKey(sessionId, absolutePath), view);
}

export function getReadView(sessionId: string, absolutePath: string): ReadView | undefined {
	return views.get(viewKey(sessionId, absolutePath));
}

/** Drop every session's view of a path after a write, so a re-read shows the new bytes. */
export function clearReadViewsForPath(absolutePath: string): void {
	for (const key of views.keys()) {
		if (key.endsWith(`\0${absolutePath}`)) views.delete(key);
	}
}

/** Test-only: drop all recorded views. */
export function clearReadViews(): void {
	views.clear();
}
