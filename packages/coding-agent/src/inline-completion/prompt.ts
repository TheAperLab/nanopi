/**
 * What is sent as a prompt and what may be inserted as a suggestion. A
 * keystroke cannot upload a whole file, and a model that finishes the current
 * statement then repeats the line after the cursor would duplicate it on
 * accept, so both ends of the text are cut here.
 */

/** One keystroke should not upload a whole file: keep the tail of the prefix and the head of the suffix. */
export const MAX_PREFIX_CHARS = 6_000;
export const MAX_SUFFIX_CHARS = 1_500;

/** Trim the prompt to the caps above. */
export function trimPrompt(prefix: string, suffix: string): { prefix: string; suffix: string } {
	return {
		prefix: prefix.length > MAX_PREFIX_CHARS ? prefix.slice(-MAX_PREFIX_CHARS) : prefix,
		suffix: suffix.length > MAX_SUFFIX_CHARS ? suffix.slice(0, MAX_SUFFIX_CHARS) : suffix,
	};
}

/**
 * Trim a suggestion to what an editor can insert at the cursor. Models often
 * repeat the line that follows the cursor, and accepting that would duplicate
 * it.
 */
export function trimSuggestion(text: string, suffix: string): string {
	const value = text.trimEnd();
	const line = (suffix.split(/\r?\n/u, 1)[0] ?? "").trimEnd();
	// A same-line suffix may close the surrounding expression, so a matching
	// character at the end of the suggestion may be needed by the inserted code.
	return /[\p{L}\p{N}_]/u.test(line) && value.endsWith(`\n${line}`)
		? value.slice(0, -(line.length + 1)).trimEnd()
		: value;
}
