// The editor's open files and the caret, answered to the CLI session that asked:
// the channel (`src/ide-channel.ts`) serves `GET /ide/context` and the session
// pulls it once per run. The snapshot is computed on each request from the
// editor state, so nothing here is cached and there is no "all tabs closed"
// report to keep in sync.

/** One position in a file, zero-based, as VS Code counts it. */
export interface IdePosition {
	line: number;
	character: number;
}

/** The caret and the selected text in the active editor, when there is one. */
export interface IdeCursor {
	position: IdePosition;
	selection?: {
		start: IdePosition;
		end: IdePosition;
		/** The selected text, cut at `MAX_IDE_SELECTION_CHARS`. */
		text: string;
		truncated: boolean;
	};
}

/** Matches the CLI's `IdeContextSnapshot`; see `packages/extra/src/ide-context.ts`. */
export interface IdeContextSnapshot {
	files: string[];
	active?: string;
	cursor?: IdeCursor;
}

/** Past this the list is cut to the same length the CLI accepts. */
export const MAX_IDE_CONTEXT_FILES = 20;

/** A selection is a hint for the model, not a file transfer: a few kilos of text is already a lot of prompt. */
export const MAX_IDE_SELECTION_CHARS = 2_000;

/**
 * One snapshot from the editor's file paths, active file first and duplicates
 * dropped. No open text editor is an empty list, not an absent one: the CLI
 * asks on every run, and an empty list is what leaves its prompt without the
 * `<ide_context>` section.
 */
export function buildIdeContext(
	files: readonly string[],
	active: string | undefined,
	cursor?: IdeCursor,
): IdeContextSnapshot {
	const known = [...new Set(files)];
	// A name the list does not carry is not a file the editor has open: the active
	// file is one entry of the list, not a second source.
	const reported = active !== undefined && known.includes(active) ? active : undefined;
	const ordered = (reported === undefined ? known : [reported, ...known.filter((file) => file !== reported)]).slice(
		0,
		MAX_IDE_CONTEXT_FILES,
	);
	if (ordered.length === 0) return { files: [] };
	// The caret belongs to the active file: a cursor for a file that is not open
	// (or with no active file at all) would name a place the snapshot does not.
	const withCursor = reported === undefined ? undefined : trimCursor(cursor);
	return {
		...(reported === undefined ? {} : { active: reported }),
		files: ordered,
		...(withCursor === undefined ? {} : { cursor: withCursor }),
	};
}

/** The caret as the snapshot carries it: whole numbers, no empty selection, text cut at the cap. */
export function trimCursor(cursor: IdeCursor | undefined): IdeCursor | undefined {
	if (cursor === undefined) return undefined;
	const position = wholeposition(cursor.position);
	if (position === undefined) return undefined;
	const selection = cursor.selection;
	if (selection === undefined) return { position };
	const start = wholeposition(selection.start);
	const end = wholeposition(selection.end);
	if (start === undefined || end === undefined || (start.line === end.line && start.character === end.character)) {
		return { position };
	}
	const text = selection.text.slice(0, MAX_IDE_SELECTION_CHARS);
	return {
		position,
		selection: { start, end, text, truncated: selection.text.length > text.length },
	};
}

function wholeposition(value: IdePosition | undefined): IdePosition | undefined {
	if (value === undefined) return undefined;
	const { line, character } = value;
	if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) return undefined;
	return { line, character };
}
