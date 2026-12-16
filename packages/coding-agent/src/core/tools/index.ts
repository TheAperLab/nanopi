export {
	type BashOperations,
	type BashOperationsProviders,
	type BashSpawnContext,
	type BashSpawnHook,
	type BashToolDetails,
	type BashToolInput,
	type BashToolOptions,
	createBashTool,
	createBashToolDefinition,
	createLocalBashOperations,
	resolveShellOperations,
} from "./bash.ts";
export {
	createEditTool,
	createEditToolDefinition,
	type EditOperations,
	type EditToolDetails,
	type EditToolInput,
	type EditToolOptions,
} from "./edit.ts";
export { withFileMutationQueue } from "./file-mutation-queue.ts";
export {
	createFindTool,
	createFindToolDefinition,
	type FindOperations,
	type FindToolDetails,
	type FindToolInput,
	type FindToolOptions,
} from "./find.ts";
export {
	createGrepTool,
	createGrepToolDefinition,
	type GrepOperations,
	type GrepToolDetails,
	type GrepToolInput,
	type GrepToolOptions,
} from "./grep.ts";
export {
	createLsTool,
	createLsToolDefinition,
	type LsOperations,
	type LsToolDetails,
	type LsToolInput,
	type LsToolOptions,
} from "./ls.ts";
export {
	createLocalPowerShellOperations,
	createPowerShellTool,
	createPowerShellToolDefinition,
	type PowerShellOperations,
	type PowerShellSpawnContext,
	type PowerShellSpawnHook,
	type PowerShellToolDetails,
	type PowerShellToolInput,
	type PowerShellToolOptions,
} from "./powershell.ts";
export {
	createReadTool,
	createReadToolDefinition,
	type ReadOperations,
	type ReadToolDetails,
	type ReadToolInput,
	type ReadToolOptions,
} from "./read.ts";
export {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	resolveTruncationLimits,
	type TruncationLimits,
	type TruncationOptions,
	type TruncationResult,
	truncateHead,
	truncateLine,
	truncateTail,
} from "./truncate.ts";
export {
	createWriteTool,
	createWriteToolDefinition,
	type WriteOperations,
	type WriteToolInput,
	type WriteToolOptions,
} from "./write.ts";

import type { AgentTool } from "@nanopi/pi-agent-core";
import type { ToolDefinition } from "../modules/types.ts";
import { type BashToolOptions, createBashTool, createBashToolDefinition } from "./bash.ts";
import { createEditTool, createEditToolDefinition, type EditToolOptions } from "./edit.ts";
import { createFindTool, createFindToolDefinition, type FindToolOptions } from "./find.ts";
import { createGrepTool, createGrepToolDefinition, type GrepToolOptions } from "./grep.ts";
import { createLsTool, createLsToolDefinition, type LsToolOptions } from "./ls.ts";
import { createPowerShellTool, createPowerShellToolDefinition, type PowerShellToolOptions } from "./powershell.ts";
import { createReadTool, createReadToolDefinition, type ReadToolOptions } from "./read.ts";
import { createWriteTool, createWriteToolDefinition, type WriteToolOptions } from "./write.ts";

type Tool = AgentTool<any>;
type ToolDef = ToolDefinition<any, any>;
type ToolName = "read" | "bash" | "powershell" | "edit" | "write" | "grep" | "find" | "ls";
const allToolNames: Set<ToolName> = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);

interface ToolsOptions {
	read?: ReadToolOptions;
	bash?: BashToolOptions;
	powershell?: PowerShellToolOptions;
	write?: WriteToolOptions;
	edit?: EditToolOptions;
	grep?: GrepToolOptions;
	find?: FindToolOptions;
	ls?: LsToolOptions;
}

function createToolDefinition(toolName: ToolName, cwd: string, options?: ToolsOptions): ToolDef {
	switch (toolName) {
		case "read":
			return createReadToolDefinition(cwd, options?.read);
		case "bash":
			return createBashToolDefinition(cwd, options?.bash);
		case "powershell":
			return createPowerShellToolDefinition(cwd, options?.powershell);
		case "edit":
			return createEditToolDefinition(cwd, options?.edit);
		case "write":
			return createWriteToolDefinition(cwd, options?.write);
		case "grep":
			return createGrepToolDefinition(cwd, options?.grep);
		case "find":
			return createFindToolDefinition(cwd, options?.find);
		case "ls":
			return createLsToolDefinition(cwd, options?.ls);
		default:
			throw new Error(`Unknown tool name: ${toolName}`);
	}
}

function createTool(toolName: ToolName, cwd: string, options?: ToolsOptions): Tool {
	switch (toolName) {
		case "read":
			return createReadTool(cwd, options?.read);
		case "bash":
			return createBashTool(cwd, options?.bash);
		case "powershell":
			return createPowerShellTool(cwd, options?.powershell);
		case "edit":
			return createEditTool(cwd, options?.edit);
		case "write":
			return createWriteTool(cwd, options?.write);
		case "grep":
			return createGrepTool(cwd, options?.grep);
		case "find":
			return createFindTool(cwd, options?.find);
		case "ls":
			return createLsTool(cwd, options?.ls);
		default:
			throw new Error(`Unknown tool name: ${toolName}`);
	}
}

function createCodingToolDefinitions(cwd: string, options?: ToolsOptions): ToolDef[] {
	return [
		createReadToolDefinition(cwd, options?.read),
		createBashToolDefinition(cwd, options?.bash),
		createEditToolDefinition(cwd, options?.edit),
		createWriteToolDefinition(cwd, options?.write),
	];
}

function createReadOnlyToolDefinitions(cwd: string, options?: ToolsOptions): ToolDef[] {
	return [
		createReadToolDefinition(cwd, options?.read),
		createGrepToolDefinition(cwd, options?.grep),
		createFindToolDefinition(cwd, options?.find),
		createLsToolDefinition(cwd, options?.ls),
	];
}

/**
 * Every built-in tool definition. `names` filters before construction, because
 * a build whose tool set leaves a tool out ships a stub that throws when called
 * (`scripts/build-tools.mjs`); the result then holds only those names.
 */
/** Every built-in tool definition; `names` narrows which ones get constructed. */
function createAllToolDefinitions(cwd: string, options?: ToolsOptions): Record<ToolName, ToolDef>;
function createAllToolDefinitions(
	cwd: string,
	options: ToolsOptions | undefined,
	names: readonly string[] | undefined,
): Record<ToolName, ToolDef> | Partial<Record<ToolName, ToolDef>>;
function createAllToolDefinitions(
	cwd: string,
	options?: ToolsOptions,
	names?: readonly string[],
): Record<ToolName, ToolDef> | Partial<Record<ToolName, ToolDef>> {
	const definitions: Record<ToolName, () => ToolDef> = {
		read: () => createReadToolDefinition(cwd, options?.read),
		bash: () => createBashToolDefinition(cwd, options?.bash),
		powershell: () => createPowerShellToolDefinition(cwd, options?.powershell),
		edit: () => createEditToolDefinition(cwd, options?.edit),
		write: () => createWriteToolDefinition(cwd, options?.write),
		grep: () => createGrepToolDefinition(cwd, options?.grep),
		find: () => createFindToolDefinition(cwd, options?.find),
		ls: () => createLsToolDefinition(cwd, options?.ls),
	};
	return Object.fromEntries(
		Object.entries(definitions)
			.filter(([name]) => names === undefined || names.includes(name))
			.map(([name, create]) => [name, create()]),
	);
}

/**
 * Keep only the named tool definitions, in name order. `undefined` keeps all
 * of them. Bash-only builds register the shell tools alone, so the rest cannot
 * be activated by settings, `--tools`, a resumed transcript, or a module.
 */
function filterToolDefinitions<T extends Record<string, unknown>>(
	definitions: T,
	names: readonly string[] | undefined,
): T {
	if (names === undefined) return definitions;
	return Object.fromEntries(Object.entries(definitions).filter(([name]) => names.includes(name))) as T;
}

export function createCodingTools(cwd: string, options?: ToolsOptions): Tool[] {
	return [
		createReadTool(cwd, options?.read),
		createBashTool(cwd, options?.bash),
		createEditTool(cwd, options?.edit),
		createWriteTool(cwd, options?.write),
	];
}

export function createReadOnlyTools(cwd: string, options?: ToolsOptions): Tool[] {
	return [
		createReadTool(cwd, options?.read),
		createGrepTool(cwd, options?.grep),
		createFindTool(cwd, options?.find),
		createLsTool(cwd, options?.ls),
	];
}

function createAllTools(cwd: string, options?: ToolsOptions): Record<ToolName, Tool> {
	return {
		read: createReadTool(cwd, options?.read),
		bash: createBashTool(cwd, options?.bash),
		powershell: createPowerShellTool(cwd, options?.powershell),
		edit: createEditTool(cwd, options?.edit),
		write: createWriteTool(cwd, options?.write),
		grep: createGrepTool(cwd, options?.grep),
		find: createFindTool(cwd, options?.find),
		ls: createLsTool(cwd, options?.ls),
	};
}

export type { Tool, ToolDef, ToolName };
// Package-internal: `createCodingTools` / `createReadOnlyTools` (typed `Tool[]`, re-exported through
// `core/sdk.ts`) are what an SDK caller builds tools with, and the `*ToolDefinition` factories are
// what a module composes. The dispatch below them (`createTool(name)`, the `ToolName` catalogue) is
// how the session wires its own toolset, and `ToolsOptions` is the bag `createCodingTools` takes.
//
// `createCodingToolDefinitions`, `createReadOnlyToolDefinitions` and `filterToolDefinitions` have no
// caller: `createCodingTools` and `createReadOnlyTools` build the tools directly, and
// `createAllToolDefinitions` filters through its own `names` argument.
export {
	allToolNames,
	createAllToolDefinitions,
	createAllTools,
	createCodingToolDefinitions,
	createReadOnlyToolDefinitions,
	createTool,
	createToolDefinition,
	filterToolDefinitions,
	type ToolsOptions,
};
