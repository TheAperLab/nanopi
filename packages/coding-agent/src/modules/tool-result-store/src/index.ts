/**
 * Recall for tool output that was too large to keep in the model context.
 *
 * `read`, `grep`, `find` and `ls` store the full text when they truncate. The
 * model gets a short notice with a ref; this tool reads that text back in
 * bounded pages, so recalling one result cannot spend the whole context again.
 */

import { Text } from "@nanopi/pi-tui";
import type { ModuleApi, ModuleToolsSurface } from "../../../core/modules/types.ts";
import type { Theme } from "../../../modes/interactive/theme/theme.ts";
import {
	DEFAULT_TOOL_RESULT_PAGE_BYTES,
	MAX_TOOL_RESULT_PAGE_BYTES,
	readToolResult,
} from "../../../utils/tool-result-store.ts";
import { type Static, Type } from "typebox";

const recallParams = Type.Object({
	ref: Type.String({ description: "Tool result ref from a truncation notice, e.g. grep-0123456789abcdef" }),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "Byte offset (default: 0)" })),
	maxBytes: Type.Optional(
		Type.Integer({ minimum: 4, maximum: MAX_TOOL_RESULT_PAGE_BYTES, description: `Page size (default: ${DEFAULT_TOOL_RESULT_PAGE_BYTES} bytes)` }),
	),
});

type RecallParams = Static<typeof recallParams>;

export function registerToolResultStoreTools(pi: ModuleToolsSurface): void {
	pi.registerTool({
		name: "recall_tool_result",
		label: "Recall tool result",
		description:
			"Read a page of a truncated read/grep/find/ls result. To continue, use the offset from the reply.",
		promptSnippet: "Recall truncated tool output",
		promptGuidelines: [
			"When a tool result says it was saved with a ref, call recall_tool_result for the part you need instead of re-running the whole search.",
		],
		annotations: { readOnlyHint: true },
		parameters: recallParams,
		async execute(_toolCallId, params: RecallParams, signal, _onUpdate, ctx) {
			if (signal?.aborted) throw new Error("Operation aborted");
			const page = await readToolResult(ctx.getAgentDir(), params.ref, params.offset, params.maxBytes);
			const lines = [
				`[tool result ${params.ref}: bytes ${page.startByte}-${page.endByte} of ${page.totalBytes}${page.truncated ? ", more available" : ", end of result"}]`,
				page.text,
			];
			if (page.truncated) lines.push(`[Use offset=${page.endByte} to continue.]`);
			return { content: [{ type: "text" as const, text: lines.join("\n") }], details: undefined };
		},
		renderCall(args: RecallParams, theme: Theme) {
			const offset = args.offset ? ` @${args.offset}` : "";
			return new Text(theme.fg("toolTitle", "recall_tool_result ") + theme.fg("muted", `${args.ref}${offset}`), 0, 0);
		},
	});
}

export default function toolResultStoreExtension(pi: ModuleApi): void {
	registerToolResultStoreTools(pi);
}
