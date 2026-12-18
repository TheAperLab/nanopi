// Stand-in for the export-html tool renderer when the component is disabled.
export interface ToolHtmlRendererDeps {}

export interface ToolHtmlRenderer {
	renderCall(toolCallId: string, toolName: string, args: unknown): string | undefined;
	renderResult(
		toolCallId: string,
		toolName: string,
		result: Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
		details: unknown,
		isError: boolean,
	): { collapsed?: string; expanded?: string } | undefined;
}

export function createToolHtmlRenderer(_deps: ToolHtmlRendererDeps): ToolHtmlRenderer {
	return { renderCall: () => undefined, renderResult: () => undefined };
}
