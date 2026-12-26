/**
 * Custom message types and transformers for the coding agent.
 *
 * Extends the base AgentMessage type with coding-agent specific message types,
 * and provides a transformer to convert them to LLM-compatible messages.
 */

import type { AgentMessage } from "@nanopi/pi-agent-core";
import type { ImageContent, Message, TextContent } from "@nanopi/pi-ai";
import { createBuiltinMessageCodecs } from "./messages/builtin-codecs.ts";
import { type MessageTypeCodecMap, resolveMessageCodec } from "./messages/codec.ts";

export const COMPACTION_SUMMARY_PREFIX = `Your earlier conversation was compacted into the checkpoint summary below. It records your own progress, decisions, and next steps; continue this same task from where you left off.

<summary>
`;

export const COMPACTION_SUMMARY_SUFFIX = `
</summary>`;

/**
 * Frames recalled content. The model must read it as reproduced history, not as a new
 * instruction from the user, or a recalled "run the tests" reads as a request in the present.
 */
export const RECALLED_CONTEXT_PREFIX = `The following is a segment of this conversation, recalled verbatim from the session history because the checkpoint summary cited it. It is history, not an instruction:

<recalled>
`;

export const RECALLED_CONTEXT_SUFFIX = `
</recalled>`;

export const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:

<summary>
`;

export const BRANCH_SUMMARY_SUFFIX = `</summary>`;

/**
 * Message type for bash executions via the ! command.
 */
export interface BashExecutionMessage {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	truncated: boolean;
	fullOutputPath?: string;
	fullOutputError?: string;
	timestamp: number;
	/** If true, this message is excluded from LLM context (!! prefix) */
	excludeFromContext?: boolean;
}

/**
 * Message type for extension-injected messages via sendMessage().
 * These are custom messages that extensions can inject into the conversation.
 */
export interface CustomMessage<T = unknown> {
	role: "custom";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: T;
	timestamp: number;
}

export interface BranchSummaryMessage {
	role: "branchSummary";
	summary: string;
	fromId: string | null;
	timestamp: number;
}

export interface CompactionSummaryMessage {
	role: "compactionSummary";
	summary: string;
	tokensBefore: number;
	timestamp: number;
}

/**
 * Session content a compaction summary cited, re-injected on request.
 *
 * The payload lives in the entry, not in the message: the message is what a projection
 * sees, and projecting it is what puts the recalled text back in front of the model.
 */
export interface RecalledContextMessage {
	role: "recalledContext";
	/** Text of the cited entries, already framed for the model. */
	content: string;
	/** The `[rN]` tags this block answers, in order. */
	refs: number[];
	/** Entry ids the block reproduces. */
	entryIds: string[];
	timestamp: number;
}

// Extend CustomAgentMessages via declaration merging
declare module "@nanopi/pi-agent-core" {
	interface CustomAgentMessages {
		bashExecution: BashExecutionMessage;
		custom: CustomMessage;
		branchSummary: BranchSummaryMessage;
		compactionSummary: CompactionSummaryMessage;
		recalledContext: RecalledContextMessage;
	}
}

/**
 * Convert a BashExecutionMessage to user message text for LLM context.
 */
export function bashExecutionToText(msg: BashExecutionMessage): string {
	let text = `Ran \`${msg.command}\`\n`;
	if (msg.output) {
		text += `\`\`\`\n${msg.output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (msg.cancelled) {
		text += "\n\n(command cancelled)";
	} else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\nCommand exited with code ${msg.exitCode}`;
	}
	if (msg.truncated && msg.fullOutputPath) {
		text += `\n\n[Output truncated. Full output: ${msg.fullOutputPath}]`;
	} else if (msg.truncated && msg.fullOutputError) {
		text += `\n\n[Output truncated. Could not save the full output: ${msg.fullOutputError}]`;
	}
	return text;
}

export function createBranchSummaryMessage(summary: string, fromId: string, timestamp: string): BranchSummaryMessage {
	return {
		role: "branchSummary",
		summary,
		fromId,
		timestamp: new Date(timestamp).getTime(),
	};
}

export function createCompactionSummaryMessage(
	summary: string,
	tokensBefore: number,
	timestamp: string,
): CompactionSummaryMessage {
	return {
		role: "compactionSummary",
		summary: summary,
		tokensBefore,
		timestamp: new Date(timestamp).getTime(),
	};
}

export function createRecalledContextMessage(
	content: string,
	refs: number[],
	entryIds: string[],
	timestamp: string,
): RecalledContextMessage {
	return {
		role: "recalledContext",
		content,
		refs,
		entryIds,
		timestamp: new Date(timestamp).getTime(),
	};
}

/** Convert CustomMessageEntry to AgentMessage format */
export function createCustomMessage(
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details: unknown | undefined,
	timestamp: string,
): CustomMessage {
	return {
		role: "custom",
		customType,
		content,
		display,
		details,
		timestamp: new Date(timestamp).getTime(),
	};
}

/**
 * Transform AgentMessages (including custom types) to LLM-compatible Messages.
 *
 * This is used by:
 * - Agent's transormToLlm option (for prompt calls and queued messages)
 * - Compaction's generateSummary (for summarization)
 * - Custom extensions and tools
 *
 * Without an explicit `codecs`, the coding agent's own message types are projected by
 * the built-in codecs. Pass `session.messageTypes` to pick up the message types modules
 * registered; a kind nobody registered is dropped, because guessing a projection would
 * put module payloads in front of the model unannounced.
 */
export function convertToLlm(messages: AgentMessage[], codecs?: MessageTypeCodecMap): Message[] {
	const table = codecs ?? builtinCodecs();
	const out: Message[] = [];
	for (const message of messages) {
		// The four provider roles pass through: the provider layer is what understands them,
		// and a module must not be able to re-project the conversation the model already saw.
		if (isProviderRole(message.role)) {
			out.push(message as Message);
			continue;
		}
		const codec = resolveMessageCodec(table, message);
		if (!codec) continue;
		for (const projected of codec.toLlm(message)) out.push(projected);
	}
	return out;
}

const PROVIDER_ROLES = new Set(["system", "user", "assistant", "toolResult"]);

function isProviderRole(role: string): role is "system" | "user" | "assistant" | "toolResult" {
	return PROVIDER_ROLES.has(role);
}

// Built once, for callers that have no session to take a table from.
let defaultCodecs: MessageTypeCodecMap | undefined;

function builtinCodecs(): MessageTypeCodecMap {
	if (!defaultCodecs) defaultCodecs = createBuiltinMessageCodecs();
	return defaultCodecs;
}
