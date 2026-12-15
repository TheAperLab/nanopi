import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { basename, dirname, join, resolve, sep } from "path";
import { parseFrontmatter } from "../utils/frontmatter.ts";
import { resolvePath } from "../utils/paths.ts";
import { projectResourceDirs } from "./agents-dirs.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import { createSyntheticSourceInfo, type SourceInfo } from "./source-info.ts";

/**
 * Represents a prompt template loaded from a markdown file
 */
export interface PromptTemplate {
	name: string;
	description: string;
	argumentHint?: string;
	content: string;
	sourceInfo: SourceInfo;
	filePath: string; // Absolute path to the template file
}

/**
 * Parse command arguments respecting quoted strings (bash-style)
 * Returns array of arguments
 *
 * A quote only opens at the start of an argument. Opening one mid-word turned
 * every apostrophe into a quote: `/ask why doesn't the user's cache work`
 * reached the model as `why doesnt the users cache work`, and the swallowed
 * spaces shifted `$1`/`$2`. An unclosed quote is re-read as literal text so a
 * trailing `isn't` is not eaten either.
 */
function parseCommandArgs(argsString: string): string[] {
	const args: string[] = [];
	let current = "";
	// Tracks whether a token has started, so quoted empty strings ("" or '') are kept as arguments.
	let hasToken = false;
	let inQuote: string | null = null;
	// Where the open quote started, so an unclosed quote can be re-read as literal text.
	let quoteStart = 0;

	for (let i = 0; i < argsString.length; i++) {
		const char = argsString[i];

		if (inQuote) {
			if (char === "\\" && argsString[i + 1] === inQuote) {
				// A backslash before the open quote's character keeps it as text: "say \"hi\"" gives say "hi".
				current += inQuote;
				i++;
			} else if (char === inQuote) {
				inQuote = null;
			} else {
				current += char;
			}
		} else if ((char === '"' || char === "'") && !hasToken) {
			// Quotes only open at the start of an argument, so apostrophes inside words stay literal.
			inQuote = char;
			quoteStart = i;
			hasToken = true;
		} else if (/\s/.test(char)) {
			if (hasToken) {
				args.push(current);
				current = "";
				hasToken = false;
			}
		} else {
			current += char;
			hasToken = true;
		}

		if (inQuote && i === argsString.length - 1) {
			// Unclosed quote: keep the quote character as text and parse the rest normally
			// (current was empty when the quote opened, because quotes only open a new argument).
			inQuote = null;
			current = argsString[quoteStart];
			i = quoteStart;
		}
	}

	if (hasToken) {
		args.push(current);
	}

	return args;
}

/**
 * Substitute argument placeholders in template content
 * Supports:
 * - $1, $2, ... for positional args
 * - $@ and $ARGUMENTS for all args
 * - ${N:-default} for positional arg N with default when missing/empty
 * - ${@:-default} and ${ARGUMENTS:-default} for all args with a default when empty
 * - ${@:N} for args from Nth onwards (bash-style slicing)
 * - ${@:N:L} for L args starting from Nth
 *
 * Note: Replacement happens on the template string only. Argument and default values
 * containing patterns like $1, $@, or $ARGUMENTS are NOT recursively substituted.
 */
function substituteArgs(content: string, args: string[]): string {
	const allArgs = args.join(" ");
	const closeBraceAt = createCloseBraceScanner(content);

	let out = "";
	let cursor = 0;
	for (let index = 0; index < content.length; index++) {
		if (content[index] !== "$") continue;
		const parsed = parsePlaceholder(content, index, closeBraceAt);
		if (!parsed) continue;
		out += content.slice(cursor, index) + renderPlaceholder(parsed.match, parsed.groups, args, allArgs);
		cursor = parsed.end;
		index = parsed.end - 1;
	}
	return cursor === 0 ? content : out + content.slice(cursor);
}

/**
 * `content.indexOf("}", from)` for a caller that only ever asks for a larger `from`: the
 * search resumes where the last `}` was found, so the template is walked once in total.
 *
 * `substituteArgs` looks for the closing brace of every `${N:-` opener it sees, from a
 * position that only increases. A template made of unterminated openers (`${1:-` repeated)
 * rescanned to its end once per opener, quadratic in its length (200k characters, ~4e9
 * characters scanned, ~1 s).
 */
function createCloseBraceScanner(content: string): (from: number) => number {
	let next = content.indexOf("}");
	return (from: number): number => {
		while (next >= 0 && next < from) next = content.indexOf("}", next + 1);
		return next;
	};
}

/** The groups a placeholder carries, mirroring the old regex's capture groups. */
interface PlaceholderGroups {
	defaultTarget?: string;
	defaultValue?: string;
	sliceStart?: string;
	sliceLength?: string;
	simple?: string;
}

/**
 * Match one placeholder starting at `start`, in the old regex's alternation order:
 * `${N:-default}`, `${@:N[:L]}`, then `$N` / `$@` / `$ARGUMENTS`.
 *
 * Scanned by hand rather than with a regex: `${...:-...}` has a `[^}]*` body and an
 * unterminated `${1:-` prefix at every position made the whole substitution quadratic in the
 * template length (80k characters took ~1 s).
 */
function parsePlaceholder(
	content: string,
	start: number,
	closeBraceAt: (from: number) => number,
): { match: string; groups: PlaceholderGroups; end: number } | undefined {
	if (content[start + 1] === "{") {
		const defaultTarget = readDefaultTarget(content, start + 2);
		if (defaultTarget !== undefined && content.startsWith(":-", defaultTarget.end)) {
			const close = closeBraceAt(defaultTarget.end + 2);
			if (close >= 0) {
				const end = close + 1;
				return {
					match: content.slice(start, end),
					groups: { defaultTarget: defaultTarget.text, defaultValue: content.slice(defaultTarget.end + 2, close) },
					end,
				};
			}
		}

		if (content.startsWith("@:", start + 2)) {
			const sliceStart = readDigits(content, start + 4);
			if (sliceStart !== undefined) {
				if (content[sliceStart.end] === "}") {
					const end = sliceStart.end + 1;
					return {
						match: content.slice(start, end),
						groups: { sliceStart: sliceStart.text },
						end,
					};
				}
				if (content[sliceStart.end] === ":") {
					const sliceLength = readDigits(content, sliceStart.end + 1);
					if (sliceLength !== undefined && content[sliceLength.end] === "}") {
						const end = sliceLength.end + 1;
						return {
							match: content.slice(start, end),
							groups: { sliceStart: sliceStart.text, sliceLength: sliceLength.text },
							end,
						};
					}
				}
			}
		}
	}

	if (content.startsWith("$ARGUMENTS", start)) {
		return { match: "$ARGUMENTS", groups: { simple: "ARGUMENTS" }, end: start + "$ARGUMENTS".length };
	}
	if (content[start + 1] === "@") {
		return { match: "$@", groups: { simple: "@" }, end: start + 2 };
	}
	const digits = readDigits(content, start + 1);
	if (digits !== undefined) {
		return { match: `$${digits.text}`, groups: { simple: digits.text }, end: digits.end };
	}
	return undefined;
}

/** `${` followed by `\d+`, `ARGUMENTS` or `@`, closest to the opener's `:-`. */
function readDefaultTarget(content: string, start: number): { text: string; end: number } | undefined {
	if (content.startsWith("ARGUMENTS", start)) return { text: "ARGUMENTS", end: start + "ARGUMENTS".length };
	if (content[start] === "@") return { text: "@", end: start + 1 };
	return readDigits(content, start);
}

function readDigits(content: string, start: number): { text: string; end: number } | undefined {
	let end = start;
	while (end < content.length) {
		const char = content[end] ?? "";
		if (char < "0" || char > "9") break;
		end++;
	}
	return end === start ? undefined : { text: content.slice(start, end), end };
}

function renderPlaceholder(match: string, groups: PlaceholderGroups, args: string[], allArgs: string): string {
	const { defaultTarget, defaultValue, sliceStart, sliceLength, simple } = groups;
	if (defaultTarget) {
		const value =
			defaultTarget === "@" || defaultTarget === "ARGUMENTS" ? allArgs : args[parseInt(defaultTarget, 10) - 1];
		return value ? value : (defaultValue ?? "");
	}

	if (sliceStart) {
		let start = parseInt(sliceStart, 10) - 1; // Convert to 0-indexed (user provides 1-indexed)
		// Treat 0 as 1 (bash convention: args start at 1)
		if (start < 0) start = 0;

		if (sliceLength) {
			const length = parseInt(sliceLength, 10);
			return args.slice(start, start + length).join(" ");
		}
		return args.slice(start).join(" ");
	}

	if (simple === "ARGUMENTS" || simple === "@") {
		return allArgs;
	}

	if (simple === undefined) return match;
	const index = parseInt(simple, 10) - 1;
	return args[index] ?? "";
}

function loadTemplateFromFile(
	filePath: string,
	sourceInfo: SourceInfo,
): { template: PromptTemplate | null; diagnostics: ResourceDiagnostic[] } {
	const diagnostics: ResourceDiagnostic[] = [];
	let rawContent: string;
	try {
		rawContent = readFileSync(filePath, "utf-8");
	} catch (error) {
		const message = error instanceof Error ? error.message : "failed to read prompt template file";
		diagnostics.push({ type: "warning", message, path: filePath });
		return { template: null, diagnostics };
	}

	let frontmatter: Record<string, unknown>;
	let body: string;
	try {
		({ frontmatter, body } = parseFrontmatter(rawContent));
	} catch (error) {
		const message = error instanceof Error ? error.message : "failed to parse prompt template file";
		diagnostics.push({ type: "warning", message, path: filePath });
		return { template: null, diagnostics };
	}

	const name = basename(filePath).replace(/\.md$/, "");

	// Get description from frontmatter or first non-empty line
	let description = typeof frontmatter.description === "string" ? frontmatter.description : "";
	if (!description) {
		const firstLine = body.split("\n").find((line) => line.trim());
		if (firstLine) {
			// Truncate if too long
			description = firstLine.slice(0, 60);
			if (firstLine.length > 60) description += "...";
		}
	}

	const argumentHint = typeof frontmatter["argument-hint"] === "string" ? frontmatter["argument-hint"] : undefined;
	return {
		template: {
			name,
			description,
			...(argumentHint && { argumentHint }),
			content: body,
			sourceInfo,
			filePath,
		},
		diagnostics,
	};
}

/**
 * Scan a directory for .md files (non-recursive) and load them as prompt templates.
 */
function loadTemplatesFromDir(dir: string, getSourceInfo: (filePath: string) => SourceInfo): LoadPromptTemplatesResult {
	const templates: PromptTemplate[] = [];
	const diagnostics: ResourceDiagnostic[] = [];

	if (!existsSync(dir)) {
		return { templates, diagnostics };
	}

	try {
		const entries = readdirSync(dir, { withFileTypes: true });

		for (const entry of entries) {
			const fullPath = join(dir, entry.name);

			// For symlinks, check if they point to a file
			let isFile = entry.isFile();
			if (entry.isSymbolicLink()) {
				try {
					const stats = statSync(fullPath);
					isFile = stats.isFile();
				} catch {
					// Broken symlink, skip it
					continue;
				}
			}

			if (isFile && entry.name.endsWith(".md")) {
				const result = loadTemplateFromFile(fullPath, getSourceInfo(fullPath));
				if (result.template) {
					templates.push(result.template);
				}
				diagnostics.push(...result.diagnostics);
			}
		}
	} catch {
		return { templates, diagnostics };
	}

	return { templates, diagnostics };
}

interface LoadPromptTemplatesOptions {
	/** Working directory for project-local templates. */
	cwd: string;
	/** Agent config directory for global templates. */
	agentDir: string;
	/** Explicit prompt template paths (files or directories). */
	promptPaths: string[];
	/** Include default prompt directories. */
	includeDefaults: boolean;
}

interface LoadPromptTemplatesResult {
	templates: PromptTemplate[];
	diagnostics: ResourceDiagnostic[];
}

/**
 * Load all prompt templates from:
 * 1. Global: agentDir/prompts/
 * 2. Project: .agents/prompts in cwd and its ancestors, then .nanopi/prompts
 * 3. Explicit prompt paths
 */
function loadPromptTemplates(options: LoadPromptTemplatesOptions): LoadPromptTemplatesResult {
	const resolvedCwd = resolvePath(options.cwd);
	const resolvedAgentDir = resolvePath(options.agentDir);
	const promptPaths = options.promptPaths;
	const includeDefaults = options.includeDefaults;

	const templates: PromptTemplate[] = [];
	const diagnostics: ResourceDiagnostic[] = [];
	const addResult = (result: LoadPromptTemplatesResult): void => {
		templates.push(...result.templates);
		diagnostics.push(...result.diagnostics);
	};

	const globalPromptsDir = join(resolvedAgentDir, "prompts");
	const projectPromptsDirs = projectResourceDirs(resolvedCwd, "prompts");

	const isUnderPath = (target: string, root: string): boolean => {
		const normalizedRoot = resolve(root);
		if (target === normalizedRoot) {
			return true;
		}
		const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
		return target.startsWith(prefix);
	};

	const getSourceInfo = (resolvedPath: string): SourceInfo => {
		if (isUnderPath(resolvedPath, globalPromptsDir)) {
			return createSyntheticSourceInfo(resolvedPath, {
				source: "local",
				scope: "user",
				baseDir: globalPromptsDir,
			});
		}
		const projectPromptsDir = projectPromptsDirs.find((dir) => isUnderPath(resolvedPath, dir));
		if (projectPromptsDir) {
			return createSyntheticSourceInfo(resolvedPath, {
				source: "local",
				scope: "project",
				baseDir: projectPromptsDir,
			});
		}
		return createSyntheticSourceInfo(resolvedPath, {
			source: "local",
			baseDir: statSync(resolvedPath).isDirectory() ? resolvedPath : dirname(resolvedPath),
		});
	};

	if (includeDefaults) {
		addResult(loadTemplatesFromDir(globalPromptsDir, getSourceInfo));
		for (const dir of projectPromptsDirs) {
			addResult(loadTemplatesFromDir(dir, getSourceInfo));
		}
	}

	// 3. Load explicit prompt paths
	for (const rawPath of promptPaths) {
		const resolvedPath = resolvePath(rawPath, resolvedCwd, { trim: true });
		if (!existsSync(resolvedPath)) {
			continue;
		}

		try {
			const stats = statSync(resolvedPath);
			if (stats.isDirectory()) {
				addResult(loadTemplatesFromDir(resolvedPath, getSourceInfo));
			} else if (stats.isFile() && resolvedPath.endsWith(".md")) {
				const result = loadTemplateFromFile(resolvedPath, getSourceInfo(resolvedPath));
				if (result.template) {
					templates.push(result.template);
				}
				diagnostics.push(...result.diagnostics);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : "failed to read prompt template path";
			diagnostics.push({ type: "warning", message, path: resolvedPath });
		}
	}

	return { templates, diagnostics };
}

/**
 * Expand a prompt template if it matches a template name.
 * Returns the expanded content or the original text if not a template.
 */
export function expandPromptTemplate(text: string, templates: PromptTemplate[]): string {
	if (!text.startsWith("/")) return text;

	const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
	if (!match) return text;

	const templateName = match[1];
	const argsString = match[2] ?? "";

	const template = templates.find((t) => t.name === templateName);
	if (template) {
		const args = parseCommandArgs(argsString);
		return substituteArgs(template.content, args);
	}

	return text;
}

export type { LoadPromptTemplatesOptions, LoadPromptTemplatesResult };
// Package-internal: `expandPromptTemplate` is the only entry point the SDK needs; loading the
// template directory and the `$1` / `$@` substitution are how it does that.
export { loadPromptTemplates, parseCommandArgs, substituteArgs };
