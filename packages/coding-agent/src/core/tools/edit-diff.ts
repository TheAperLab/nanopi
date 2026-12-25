/**
 * Shared diff computation utilities for the edit and similar tools.
 */

import * as Diff from "diff";
import { constants } from "fs";
import { access, readFile } from "fs/promises";
import { splitBom } from "../../utils/text.ts";
import { resolveToCwd } from "./path-utils.ts";

/**
 * Decode a file for editing. Edits are written back as UTF-8, so a file that is not valid UTF-8 (UTF-16, or a
 * legacy encoding such as Windows-1252 or GBK) is refused instead of having its other bytes replaced with U+FFFD.
 */
export function decodeFileForEdit(buffer: Uint8Array, path: string): string {
	try {
		return UTF8_FOR_EDIT.decode(buffer);
	} catch {
		throw new Error(
			`Could not edit file: ${path}. It is not valid UTF-8 (for example UTF-16, or a legacy encoding such as Windows-1252 or GBK). The edit tool only writes UTF-8, so editing it would corrupt it. The file was left unchanged. To change it, use a shell command that keeps its encoding.`,
		);
	}
}

// ignoreBOM keeps a UTF-8 byte order mark in the text, as Buffer.toString("utf-8") does.
const UTF8_FOR_EDIT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function normalizeToLF(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * Normalize text for fuzzy matching. Applies progressive transformations:
 * - Strip trailing whitespace from each line
 * - Normalize smart quotes to ASCII equivalents
 * - Normalize Unicode dashes/hyphens to ASCII hyphen
 * - Normalize special Unicode spaces to regular space
 */
function normalizeForFuzzyMatch(text: string): string {
	return (
		text
			.normalize("NFKC")
			// Strip trailing whitespace per line
			.split("\n")
			.map((line) => line.trimEnd())
			.join("\n")
			// Smart single quotes → '
			.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
			// Smart double quotes → "
			.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
			// Various dashes/hyphens → -
			// U+2010 hyphen, U+2011 non-breaking hyphen, U+2012 figure dash,
			// U+2013 en-dash, U+2014 em-dash, U+2015 horizontal bar, U+2212 minus
			.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
			// Special spaces → regular space
			// U+00A0 NBSP, U+2002-U+200A various spaces, U+202F narrow NBSP,
			// U+205F medium math space, U+3000 ideographic space
			.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ")
	);
}

function splitLinesWithEndings(content: string): string[] {
	return content.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

interface LineSpan {
	start: number;
	end: number;
}

interface MatchedEdit {
	editIndex: number;
	matchIndex: number;
	matchLength: number;
	newText: string;
}

type TextReplacement = Pick<MatchedEdit, "matchIndex" | "matchLength" | "newText">;

function getLineSpans(content: string): LineSpan[] {
	let offset = 0;
	return splitLinesWithEndings(content).map((line) => {
		const span = { start: offset, end: offset + line.length };
		offset = span.end;
		return span;
	});
}

function getReplacementLineRange(lines: LineSpan[], replacement: TextReplacement) {
	const replacementStart = replacement.matchIndex;
	const replacementEnd = replacement.matchIndex + replacement.matchLength;

	let startLine = -1;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (replacementStart >= line.start && replacementStart < line.end) {
			startLine = i;
			break;
		}
	}
	if (startLine === -1) {
		throw new Error("Replacement range is outside the base content.");
	}

	let endLine = startLine;
	while (endLine < lines.length && lines[endLine].end < replacementEnd) {
		endLine++;
	}
	if (endLine >= lines.length) {
		throw new Error("Replacement range is outside the base content.");
	}

	return { startLine, endLine: endLine + 1 };
}

function applyReplacements(content: string, replacements: TextReplacement[], offset = 0): string {
	let result = content;
	for (let i = replacements.length - 1; i >= 0; i--) {
		const replacement = replacements[i];
		const matchIndex = replacement.matchIndex - offset;
		result =
			result.substring(0, matchIndex) + replacement.newText + result.substring(matchIndex + replacement.matchLength);
	}
	return result;
}

/** One line of the original file, with the line ending it actually uses. */
interface OriginalLine {
	text: string;
	ending: string;
}

/** Lines of `content`, each with its own terminator. A file ending with a terminator has no extra line. */
function splitOriginalLines(content: string): OriginalLine[] {
	const lines: OriginalLine[] = [];
	const matcher = /\r\n|\r|\n/g;
	let start = 0;
	for (let match = matcher.exec(content); match !== null; match = matcher.exec(content)) {
		lines.push({ text: content.slice(start, match.index), ending: match[0] });
		start = match.index + match[0].length;
	}
	if (start < content.length) lines.push({ text: content.slice(start), ending: "" });
	return lines;
}

/**
 * Rewrite only the lines the edits touched, keeping every other line's bytes.
 *
 * The matching code works on one canonical newline, which means a file edited through it comes
 * back with a single line ending for the whole file: one CRLF anywhere used to turn every LF into
 * CRLF, and a lone CR disappeared entirely. Editing line by line keeps the original terminators,
 * including files that mix all three.
 *
 * New terminators introduced by the replacement text follow the line they attach to: a changed
 * line keeps the terminator of the line it replaced, and a terminator the replacement adds takes
 * the file's dominant ending.
 */
function applyReplacementsToOriginal(
	originalContent: string,
	replacementBaseContent: string,
	replacements: TextReplacement[],
): string {
	const originalLines = splitOriginalLines(originalContent);
	const lineSpans = getLineSpans(replacementBaseContent);
	if (lineSpans.length !== originalLines.length) {
		throw new Error("Cannot map edits to the original content because the line counts differ.");
	}

	const groups: Array<{ startLine: number; endLine: number; replacements: TextReplacement[] }> = [];
	for (const replacement of [...replacements].sort((a, b) => a.matchIndex - b.matchIndex)) {
		const range = getReplacementLineRange(lineSpans, replacement);
		const current = groups[groups.length - 1];
		if (current && range.startLine < current.endLine) {
			current.endLine = Math.max(current.endLine, range.endLine);
			current.replacements.push(replacement);
			continue;
		}
		groups.push({ ...range, replacements: [replacement] });
	}

	let originalLineIndex = 0;
	let result = "";
	for (const group of groups) {
		for (let line = originalLineIndex; line < group.startLine; line++) {
			result += originalLines[line].text + originalLines[line].ending;
		}

		const groupStartOffset = lineSpans[group.startLine].start;
		const groupEndOffset = lineSpans[group.endLine - 1].end;
		const rewritten = applyReplacements(
			replacementBaseContent.slice(groupStartOffset, groupEndOffset),
			group.replacements,
			groupStartOffset,
		);

		// The group covers a whole number of original lines, which is where each rewritten line
		// finds the terminator to keep. A replacement that adds or drops lines changes that count,
		// so terminators come from the original lines the group covered: rewritten line N keeps the
		// terminator of original line N, and lines the replacement added take the group's last one.
		const rewrittenLines = splitOriginalLines(rewritten);
		const originalEndings = originalLines.slice(group.startLine, group.endLine).map((line) => line.ending);
		const groupEnding = originalEndings[originalEndings.length - 1] ?? "";
		for (let index = 0; index < rewrittenLines.length; index++) {
			const isLast = index === rewrittenLines.length - 1;
			const ending = isLast ? groupEnding : (originalEndings[index] ?? groupEnding);
			result += rewrittenLines[index].text + ending;
		}
		originalLineIndex = group.endLine;
	}

	for (let line = originalLineIndex; line < originalLines.length; line++) {
		result += originalLines[line].text + originalLines[line].ending;
	}

	return result;
}

/**
 * Apply replacements matched against `baseContent` to `originalContent` while
 * preserving unchanged line blocks from the original.
 *
 * This is useful when `baseContent` is a normalized view of the original. Each
 * replacement is widened to the lines it actually touches, those touched lines
 * are rewritten from the normalized base, and all other lines are copied back
 * from `originalContent`. The actual replacement ranges drive preservation so
 * duplicate normalized lines cannot be aligned to the wrong occurrence.
 */
function applyReplacementsPreservingUnchangedLines(
	originalContent: string,
	baseContent: string,
	replacements: TextReplacement[],
): string {
	const originalLines = splitLinesWithEndings(originalContent);
	const baseLines = getLineSpans(baseContent);
	if (originalLines.length !== baseLines.length) {
		throw new Error("Cannot preserve unchanged lines because the base content has a different line count.");
	}

	const groups: Array<{ startLine: number; endLine: number; replacements: TextReplacement[] }> = [];
	const sortedReplacements = [...replacements].sort((a, b) => a.matchIndex - b.matchIndex);
	for (const replacement of sortedReplacements) {
		const range = getReplacementLineRange(baseLines, replacement);
		const current = groups[groups.length - 1];
		if (current && range.startLine < current.endLine) {
			current.endLine = Math.max(current.endLine, range.endLine);
			current.replacements.push(replacement);
			continue;
		}
		groups.push({ ...range, replacements: [replacement] });
	}

	let originalLineIndex = 0;
	let result = "";
	for (const group of groups) {
		result += originalLines.slice(originalLineIndex, group.startLine).join("");

		const groupStartOffset = baseLines[group.startLine].start;
		const groupEndOffset = baseLines[group.endLine - 1].end;
		result += applyReplacements(
			baseContent.slice(groupStartOffset, groupEndOffset),
			group.replacements,
			groupStartOffset,
		);
		originalLineIndex = group.endLine;
	}
	result += originalLines.slice(originalLineIndex).join("");

	return result;
}

interface FuzzyMatchResult {
	/** Whether a match was found */
	found: boolean;
	/** The index where the match starts (in the content that should be used for replacement) */
	index: number;
	/** Length of the matched text */
	matchLength: number;
	/** Whether fuzzy matching was used (false = exact match) */
	usedFuzzyMatch: boolean;
	/**
	 * The content to use for replacement operations.
	 * When exact match: original content. When fuzzy match: normalized content.
	 */
	contentForReplacement: string;
}

interface Edit {
	oldText: string;
	newText: string;
}

interface AppliedEditsResult {
	baseContent: string;
	newContent: string;
	/**
	 * The content the matched offsets index into: `baseContent` for an exact match, the
	 * fuzzy-normalized view for a fuzzy one. Callers use it to map edits back onto the original.
	 */
	replacementBaseContent: string;
	/** The matched ranges, for callers that rebuild the original text from it. */
	replacements: MatchedEdit[];
}

/**
 * Find oldText in content, trying exact match first, then fuzzy match.
 * When fuzzy matching is used, the returned contentForReplacement is the
 * fuzzy-normalized version of the content (trailing whitespace stripped,
 * Unicode quotes/dashes normalized to ASCII).
 */
function fuzzyFindText(content: string, oldText: string): FuzzyMatchResult {
	// Try exact match first
	const exactIndex = content.indexOf(oldText);
	if (exactIndex !== -1) {
		return {
			found: true,
			index: exactIndex,
			matchLength: oldText.length,
			usedFuzzyMatch: false,
			contentForReplacement: content,
		};
	}

	// Try fuzzy match - work entirely in normalized space
	const fuzzyContent = normalizeForFuzzyMatch(content);
	const fuzzyOldText = normalizeForFuzzyMatch(oldText);
	const fuzzyIndex = fuzzyContent.indexOf(fuzzyOldText);

	if (fuzzyIndex === -1) {
		return {
			found: false,
			index: -1,
			matchLength: 0,
			usedFuzzyMatch: false,
			contentForReplacement: content,
		};
	}

	// When fuzzy matching, return offsets in normalized space. Callers can use
	// the normalized content to compute replacements, then decide how much of
	// that normalized output should be written back.
	return {
		found: true,
		index: fuzzyIndex,
		matchLength: fuzzyOldText.length,
		usedFuzzyMatch: true,
		contentForReplacement: fuzzyContent,
	};
}

interface Occurrence {
	/** 0-based line index in the searched content. */
	line: number;
	/** Trimmed line content, truncated for display. */
	text: string;
}

const MAX_LISTED_OCCURRENCES = 5;
const MAX_LISTED_CANDIDATES = 3;
const SNIPPET_WIDTH = 100;

function snippet(line: string): string {
	const trimmed = line.trim();
	return trimmed.length > SNIPPET_WIDTH ? `${trimmed.slice(0, SNIPPET_WIDTH)}...` : trimmed;
}

/** Index of the line containing `index`, given each line's start offset. */
function lineOf(lineStarts: number[], index: number): number {
	let low = 0;
	let high = lineStarts.length - 1;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (lineStarts[mid] <= index) low = mid;
		else high = mid - 1;
	}
	return low;
}

/**
 * Every place `oldText` matches in `haystack`.
 *
 * Counted in the fuzzy view even when the caller's exact `indexOf` found one hit
 * first: a byte the model cannot see (a smart quote, a trailing space) makes one
 * of two otherwise identical lines literal and the other fuzzy, and reporting
 * only the literal one would apply the edit to line 2 while line 1 stays.
 */
function findOccurrences(haystack: string, oldText: string): Occurrence[] {
	const scanned = normalizeForFuzzyMatch(haystack);
	const needle = normalizeForFuzzyMatch(oldText);
	if (needle.length === 0) return [];

	const lines = scanned.split("\n");
	const lineStarts: number[] = [];
	let offset = 0;
	for (const line of lines) {
		lineStarts.push(offset);
		offset += line.length + 1;
	}

	const out: Occurrence[] = [];
	let from = 0;
	for (;;) {
		const index = scanned.indexOf(needle, from);
		if (index === -1) return out;
		const line = lineOf(lineStarts, index);
		out.push({ line, text: snippet(lines[line] ?? "") });
		from = index + 1;
	}
}

function formatOccurrences(occurrences: Occurrence[]): string {
	const listed = occurrences
		.slice(0, MAX_LISTED_OCCURRENCES)
		.map((occurrence) => `  line ${occurrence.line + 1}: ${occurrence.text}`);
	const more = occurrences.length - listed.length;
	if (more > 0) listed.push(`  ... and ${more} more`);
	return listed.join("\n");
}

function tokenize(line: string): Set<string> {
	return new Set(
		line
			.split(/[^A-Za-z0-9_$]+/)
			.map((token) => token.trim())
			.filter((token) => token.length > 1),
	);
}

/**
 * Three lines whose identifier tokens overlap `oldText` most.
 *
 * Scored by shared tokens rather than substring containment: a lone `}` or
 * `return` is a substring of half the file and would make the list noise, while
 * sharing the tokens `writeFile`, `path` narrows it to one line. Ties keep file
 * order, so the list reads top-down.
 */
function closestLines(content: string, oldText: string, limit = MAX_LISTED_CANDIDATES): Occurrence[] {
	const wanted = tokenize(normalizeForFuzzyMatch(oldText));
	if (wanted.size === 0) return [];

	const scored: Array<{ occurrence: Occurrence; score: number }> = [];
	const lines = normalizeForFuzzyMatch(content).split("\n");
	for (let i = 0; i < lines.length; i++) {
		let score = 0;
		for (const token of tokenize(lines[i])) if (wanted.has(token)) score += 1;
		if (score === 0) continue;
		scored.push({ occurrence: { line: i, text: snippet(lines[i]) }, score });
	}

	// Stable sort: equal scores keep file order, so the list reads top-down.
	return scored
		.map((entry, index) => ({ ...entry, index }))
		.sort((a, b) => b.score - a.score || a.index - b.index)
		.slice(0, limit)
		.map((entry) => entry.occurrence);
}

function formatClosest(content: string, oldText: string): string {
	const closest = closestLines(content, oldText);
	if (closest.length === 0) return "";
	const listed = closest.map((candidate) => `  line ${candidate.line + 1}: ${candidate.text}`).join("\n");
	return `\nThe closest lines in the file are:\n${listed}\nCopy the text from one of them (read the file again if the line numbers moved).`;
}

function getNotFoundError(
	path: string,
	editIndex: number,
	totalEdits: number,
	content: string,
	oldText: string,
): Error {
	const target = totalEdits === 1 ? `the exact text` : `edits[${editIndex}]`;
	return new Error(
		`Could not find ${target} in ${path}. The oldText must match exactly, including all whitespace and newlines.${formatClosest(content, oldText)}`,
	);
}

function getDuplicateError(path: string, editIndex: number, totalEdits: number, occurrences: Occurrence[]): Error {
	const target = totalEdits === 1 ? `the text` : `edits[${editIndex}]`;
	const where = formatOccurrences(occurrences);
	return new Error(
		`Found ${occurrences.length} occurrences of ${target} in ${path}. The text must be unique, so include enough surrounding lines to pick one of them:\n${where}\nAdd the line before or after the one you meant to oldText.`,
	);
}

function getEmptyOldTextError(path: string, editIndex: number, totalEdits: number): Error {
	if (totalEdits === 1) {
		return new Error(`oldText must not be empty in ${path}.`);
	}
	return new Error(`edits[${editIndex}].oldText must not be empty in ${path}.`);
}

function getNoChangeError(path: string, totalEdits: number): Error {
	if (totalEdits === 1) {
		return new Error(
			`No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`,
		);
	}
	return new Error(`No changes made to ${path}. The replacements produced identical content.`);
}

/**
 * Apply one or more exact-text replacements to LF-normalized content.
 *
 * All edits are matched against the same original content. Replacements are
 * then applied in reverse order so offsets remain stable. If any edit needs
 * fuzzy matching, the operation runs in fuzzy-normalized content space and then
 * overlays those line-level changes onto the original content so unchanged line
 * blocks keep their original bytes.
 */
function applyEditsToNormalizedContent(normalizedContent: string, edits: Edit[], path: string): AppliedEditsResult {
	const normalizedEdits = edits.map((edit) => ({
		oldText: normalizeToLF(edit.oldText),
		newText: normalizeToLF(edit.newText),
	}));

	for (let i = 0; i < normalizedEdits.length; i++) {
		if (normalizedEdits[i].oldText.length === 0) {
			throw getEmptyOldTextError(path, i, normalizedEdits.length);
		}
	}

	const initialMatches = normalizedEdits.map((edit) => fuzzyFindText(normalizedContent, edit.oldText));
	const usedFuzzyMatch = initialMatches.some((match) => match.usedFuzzyMatch);
	const replacementBaseContent = usedFuzzyMatch ? normalizeForFuzzyMatch(normalizedContent) : normalizedContent;

	const matchedEdits: MatchedEdit[] = [];
	for (let i = 0; i < normalizedEdits.length; i++) {
		const edit = normalizedEdits[i];
		const matchResult = fuzzyFindText(replacementBaseContent, edit.oldText);
		if (!matchResult.found) {
			throw getNotFoundError(path, i, normalizedEdits.length, replacementBaseContent, edit.oldText);
		}

		const occurrences = findOccurrences(matchResult.contentForReplacement, edit.oldText);
		if (occurrences.length > 1) {
			throw getDuplicateError(path, i, normalizedEdits.length, occurrences);
		}

		matchedEdits.push({
			editIndex: i,
			matchIndex: matchResult.index,
			matchLength: matchResult.matchLength,
			newText: edit.newText,
		});
	}

	matchedEdits.sort((a, b) => a.matchIndex - b.matchIndex);
	for (let i = 1; i < matchedEdits.length; i++) {
		const previous = matchedEdits[i - 1];
		const current = matchedEdits[i];
		if (previous.matchIndex + previous.matchLength > current.matchIndex) {
			throw new Error(
				`edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
			);
		}
	}

	const baseContent = normalizedContent;
	// The offsets all point into `replacementBaseContent`, which is the fuzzy-normalized view when
	// a fuzzy match was involved; the caller maps rows through it to rebuild the original text.
	const newContent = usedFuzzyMatch
		? applyReplacementsPreservingUnchangedLines(normalizedContent, replacementBaseContent, matchedEdits)
		: applyReplacements(replacementBaseContent, matchedEdits);

	if (baseContent === newContent) {
		throw getNoChangeError(path, normalizedEdits.length);
	}

	return { baseContent, newContent, replacementBaseContent, replacements: matchedEdits };
}

/** Generate a standard unified patch. */
export function generateUnifiedPatch(path: string, oldContent: string, newContent: string, contextLines = 4): string {
	return Diff.createTwoFilesPatch(path, path, oldContent, newContent, undefined, undefined, {
		context: contextLines,
		headerOptions: Diff.FILE_HEADERS_ONLY,
	});
}

/**
 * `generateUnifiedPatch` with a ceiling on the diff's work: gives up and returns
 * undefined once the edit distance would pass `maxEditLength`.
 *
 * Myers diff is O(ND), so a whole-file rewrite can take seconds
 * (`headerOptions`/`context` only bound the patch it returns, not the work).
 * That is fine in the edit tool, which just applied the change; it is not fine
 * for a caller running synchronously on a shared event loop, like the webui
 * change preview, which shows the arguments instead when this gives up.
 */
export function generateBoundedUnifiedPatch(
	path: string,
	oldContent: string,
	newContent: string,
	maxEditLength: number,
	contextLines = 4,
): string | undefined {
	return Diff.createTwoFilesPatch(path, path, oldContent, newContent, undefined, undefined, {
		context: contextLines,
		headerOptions: Diff.FILE_HEADERS_ONLY,
		maxEditLength,
	});
}

/**
 * Generate a display-oriented diff string with line numbers and context.
 * Returns both the diff string and the first changed line number (in the new file).
 */
export function generateDiffString(oldContent: string, newContent: string, contextLines = 4): EditDiffResult {
	return formatDiffString(Diff.diffLines(oldContent, newContent), oldContent, newContent, contextLines);
}

export function generateBoundedDiffString(
	oldContent: string,
	newContent: string,
	budget: Diff.DiffLinesOptionsAbortable,
): EditDiffResult | undefined {
	const parts = Diff.diffLines(oldContent, newContent, budget);
	return parts && formatDiffString(parts, oldContent, newContent, 4);
}

function formatDiffString(
	parts: Diff.ChangeObject<string>[],
	oldContent: string,
	newContent: string,
	contextLines: number,
): EditDiffResult {
	const output: string[] = [];

	const oldLines = oldContent.split("\n");
	const newLines = newContent.split("\n");
	const maxLineNum = Math.max(oldLines.length, newLines.length);
	const lineNumWidth = String(maxLineNum).length;

	let oldLineNum = 1;
	let newLineNum = 1;
	let lastWasChange = false;
	let firstChangedLine: number | undefined;

	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		const raw = part.value.split("\n");
		if (raw[raw.length - 1] === "") {
			raw.pop();
		}

		if (part.added || part.removed) {
			// Capture the first changed line (in the new file)
			if (firstChangedLine === undefined) {
				firstChangedLine = newLineNum;
			}

			// Show the change
			for (const line of raw) {
				if (part.added) {
					const lineNum = String(newLineNum).padStart(lineNumWidth, " ");
					output.push(`+${lineNum} ${line}`);
					newLineNum++;
				} else {
					// removed
					const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
					output.push(`-${lineNum} ${line}`);
					oldLineNum++;
				}
			}
			lastWasChange = true;
		} else {
			// Context lines - only show a few before/after changes
			const nextPartIsChange = i < parts.length - 1 && (parts[i + 1].added || parts[i + 1].removed);
			const hasLeadingChange = lastWasChange;
			const hasTrailingChange = nextPartIsChange;

			if (hasLeadingChange && hasTrailingChange) {
				if (raw.length <= contextLines * 2) {
					for (const line of raw) {
						const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
						output.push(` ${lineNum} ${line}`);
						oldLineNum++;
						newLineNum++;
					}
				} else {
					const leadingLines = raw.slice(0, contextLines);
					const trailingLines = raw.slice(raw.length - contextLines);
					const skippedLines = raw.length - leadingLines.length - trailingLines.length;

					for (const line of leadingLines) {
						const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
						output.push(` ${lineNum} ${line}`);
						oldLineNum++;
						newLineNum++;
					}

					output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
					oldLineNum += skippedLines;
					newLineNum += skippedLines;

					for (const line of trailingLines) {
						const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
						output.push(` ${lineNum} ${line}`);
						oldLineNum++;
						newLineNum++;
					}
				}
			} else if (hasLeadingChange) {
				const shownLines = raw.slice(0, contextLines);
				const skippedLines = raw.length - shownLines.length;

				for (const line of shownLines) {
					const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
					output.push(` ${lineNum} ${line}`);
					oldLineNum++;
					newLineNum++;
				}

				if (skippedLines > 0) {
					output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
					oldLineNum += skippedLines;
					newLineNum += skippedLines;
				}
			} else if (hasTrailingChange) {
				const skippedLines = Math.max(0, raw.length - contextLines);
				if (skippedLines > 0) {
					output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
					oldLineNum += skippedLines;
					newLineNum += skippedLines;
				}

				for (const line of raw.slice(skippedLines)) {
					const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
					output.push(` ${lineNum} ${line}`);
					oldLineNum++;
					newLineNum++;
				}
			} else {
				// Skip these context lines entirely
				oldLineNum += raw.length;
				newLineNum += raw.length;
			}

			lastWasChange = false;
		}
	}

	return { diff: output.join("\n"), firstChangedLine };
}

export interface EditDiffResult {
	diff: string;
	firstChangedLine: number | undefined;
}

interface EditDiffError {
	error: string;
}

/**
 * Compute the diff for one or more edit operations without applying them.
 * Used for preview rendering in the TUI before the tool executes.
 */
async function computeEditsDiff(path: string, edits: Edit[], cwd: string): Promise<EditDiffResult | EditDiffError> {
	const absolutePath = resolveToCwd(path, cwd);

	try {
		// Check if file exists and is readable
		try {
			await access(absolutePath, constants.R_OK);
		} catch (error: unknown) {
			const errorMessage = error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
			return { error: `Could not edit file: ${path}. ${errorMessage}.` };
		}

		// Read the file
		const rawContent = decodeFileForEdit(await readFile(absolutePath), path);

		// Strip BOM before matching (LLM won't include invisible BOM in oldText)
		const { text: content } = splitBom(rawContent);
		const normalizedContent = normalizeToLF(content);
		const { baseContent, newContent } = applyEditsToNormalizedContent(normalizedContent, edits, path);

		// Generate the diff
		return generateDiffString(baseContent, newContent);
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}

/**
 * Compute the diff for a single edit operation without applying it.
 * Kept as a convenience wrapper for single-edit callers.
 */
async function computeEditDiff(
	path: string,
	oldText: string,
	newText: string,
	cwd: string,
): Promise<EditDiffResult | EditDiffError> {
	return computeEditsDiff(path, [{ oldText, newText }], cwd);
}

export type { AppliedEditsResult, Edit, EditDiffError, FuzzyMatchResult };
// Package-internal: `generateDiffString` and `generateUnifiedPatch` are what a renderer and the
// export path call; `computeEditsDiff` is the preview the edit renderer streams. The line-ending
// normalisation and the fuzzy matcher are how the edit tool finds a match, and `EditDiffResult` stays
// public because it is `computeEditsDiff`'s result. Line endings are no longer restored wholesale:
// `applyReplacementsToOriginal` rewrites only the touched lines, so the helpers that forced one
// ending onto the whole file are gone.
export {
	applyEditsToNormalizedContent,
	applyReplacementsPreservingUnchangedLines,
	applyReplacementsToOriginal,
	computeEditDiff,
	computeEditsDiff,
	fuzzyFindText,
	normalizeForFuzzyMatch,
	normalizeToLF,
};
