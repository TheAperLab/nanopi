import type { AgentTool } from "@nanopi/pi-agent-core";
import { extraBridge } from "@nanopi/pi-extra";

declare const NANOPI_BUILD_PLUGIN: boolean | undefined;

// Inlined at build time when NANOPI_BUILD_PLUGIN is defined.
import type { TSchema } from "typebox";
import type { ModuleToolContext, ToolDefinition } from "../modules/types.ts";

/** Creates the context for one tool call. */
export type ToolContextFactory = (toolCallId: string, signal: AbortSignal | undefined) => ModuleToolContext;

// Track the executor so copying a definition and replacing its execute method
// does not give the replacement credit for applying approvals.
const fileApprovalConsumers = new WeakSet<object>();

export function registerFileApprovalConsumer<T extends { execute: object }>(tool: T): T {
	fileApprovalConsumers.add(tool.execute);
	return tool;
}

/** Wrap a ToolDefinition into an AgentTool for the core runtime. */
export function wrapToolDefinition<TParams extends TSchema, TDetails>(
	definition: ToolDefinition<TParams, TDetails>,
	ctxFactory?: ToolContextFactory,
): AgentTool<TParams, TDetails> {
	const execute = definition.execute;
	const handlesFileApproval = fileApprovalConsumers.has(execute);
	const tool: AgentTool<TParams, TDetails> = {
		name: definition.name,
		label: definition.label,
		description: definition.description,
		parameters: definition.parameters,
		outputSchema: definition.outputSchema,
		constrainedSampling: definition.constrainedSampling,
		prepareArguments: definition.prepareArguments,
		executionMode: definition.executionMode,
		execute: async (toolCallId, params, signal, onUpdate, ctx?: ModuleToolContext) => {
			if (
				(typeof NANOPI_BUILD_PLUGIN === "undefined" || NANOPI_BUILD_PLUGIN) &&
				!handlesFileApproval &&
				extraBridge.available &&
				params !== null &&
				typeof params === "object"
			) {
				const approval = extraBridge.takeFileApproval(params);
				if (approval?.content !== undefined) {
					throw new Error(
						`The approved change was not applied: this ${definition.name} tool cannot apply a revised draft.`,
					);
				}
			}
			return execute.call(
				definition,
				toolCallId,
				params,
				signal,
				onUpdate,
				ctx ?? (ctxFactory?.(toolCallId, signal) as ModuleToolContext),
			);
		},
	};
	return handlesFileApproval ? registerFileApprovalConsumer(tool) : tool;
}

/** Wrap multiple ToolDefinitions into AgentTools for the core runtime. */
export function wrapToolDefinitions(
	definitions: ToolDefinition<any, any>[],
	ctxFactory?: ToolContextFactory,
): AgentTool<any>[] {
	return definitions.map((definition) => wrapToolDefinition(definition, ctxFactory));
}

/**
 * Synthesize a minimal ToolDefinition from an AgentTool.
 *
 * This keeps AgentSession's internal registry definition-first even when a caller
 * provides plain AgentTool overrides that do not include prompt metadata or renderers.
 */
export function createToolDefinitionFromAgentTool<TParams extends TSchema, TDetails>(
	tool: AgentTool<TParams, TDetails>,
): ToolDefinition<TParams, TDetails> {
	const execute = tool.execute;
	const definition: ToolDefinition<TParams, TDetails> = {
		name: tool.name,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters,
		outputSchema: tool.outputSchema,
		constrainedSampling: tool.constrainedSampling,
		prepareArguments: tool.prepareArguments,
		executionMode: tool.executionMode,
		execute: (toolCallId, params, signal, onUpdate) => execute.call(tool, toolCallId, params, signal, onUpdate),
	};
	return fileApprovalConsumers.has(execute) ? registerFileApprovalConsumer(definition) : definition;
}
