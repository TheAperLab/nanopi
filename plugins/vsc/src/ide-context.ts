// The editor's open files, answered to the CLI child this shell started: the
// channel (`src/ide-channel.ts`) serves `GET /ide/context` and the session
// pulls it once per run. The snapshot is computed on each request from the
// editor state, so nothing here is cached and there is no "all tabs closed"
// report to keep in sync.

/** Matches the CLI's `IdeContextSnapshot`; see `packages/extra/src/ide-context.ts`. */
export interface IdeContextSnapshot {
	files: string[];
	active?: string;
}

/** Past this the list is cut to the same length the CLI accepts. */
export const MAX_IDE_CONTEXT_FILES = 20;

/**
 * One snapshot from the editor's file paths, active file first and duplicates
 * dropped. No open text editor is an empty list, not an absent one: the CLI
 * asks on every run, and an empty list is what leaves its prompt without the
 * `<ide_context>` section.
 */
export function buildIdeContext(files: readonly string[], active: string | undefined): IdeContextSnapshot {
	const known = [...new Set(files)];
	// A name the list does not carry is not a file the editor has open: the active
	// file is one entry of the list, not a second source.
	const reported = active !== undefined && known.includes(active) ? active : undefined;
	const ordered = (reported === undefined ? known : [reported, ...known.filter((file) => file !== reported)]).slice(
		0,
		MAX_IDE_CONTEXT_FILES,
	);
	if (ordered.length === 0) return { files: [] };
	return reported === undefined ? { files: ordered } : { files: ordered, active: reported };
}
