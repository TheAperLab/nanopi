/**
 * The editor's open files, as an embedded shell (the VS Code extension) reports
 * them to the webui server and the prompt shows them to the model.
 *
 * This is a snapshot, not a stream: the shell posts the list whenever the editor
 * state changes while its daemon is running, and the daemon attaches the last
 * one it received to the next turn. Nothing here talks to the editor; a CLI
 * session that wants live cursor/selection state is a different transport (see
 * the issue on pushing IDE state to the CLI).
 */

export interface IdeContextSnapshot {
	/** Workspace-relative paths of the files open in the editor, active file first, then editor tab order. */
	files: string[];
	/** The file the editor is showing, when it is one of `files`. */
	active?: string;
}

/** Past this many open files the list costs more prompt than it is worth. */
export const MAX_IDE_CONTEXT_FILES = 20;

/** The system prompt section the snapshot lands in, tagged `<ide_context>`. */
export const IDE_CONTEXT_SECTION = "ide_context";

/** Validate a posted snapshot; undefined when nothing usable arrived. */
export function normalizeIdeContext(value: unknown): IdeContextSnapshot | undefined {
	if (!value || typeof value !== "object") return undefined;
	const record = value as { files?: unknown; active?: unknown };
	if (!Array.isArray(record.files)) return undefined;
	const files: string[] = [];
	for (const item of record.files) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (!trimmed || files.includes(trimmed)) continue;
		files.push(trimmed);
		if (files.length >= MAX_IDE_CONTEXT_FILES) break;
	}
	if (files.length === 0) return undefined;
	const active = typeof record.active === "string" ? record.active.trim() : undefined;
	return active !== undefined && files.includes(active) ? { files, active } : { files };
}

/** The prompt paragraph for one snapshot. */
export function formatIdeContext(snapshot: IdeContextSnapshot): string {
	const lines = ["Files the user has open in their editor, active file first, then editor tab order:"];
	for (const file of snapshot.files) lines.push(file === snapshot.active ? `- ${file} (active)` : `- ${file}`);
	return lines.join("\n");
}
