// Full/base build stand-in when the export-html component is disabled.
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

export interface RenderedToolHtml {
	callHtml?: string;
	resultHtmlCollapsed?: string;
	resultHtmlExpanded?: string;
}

export interface ExportOptions {
	outputPath?: string;
	toolRenderer?: ToolHtmlRenderer;
}

export interface SessionData {}

export function renderSessionHtml(_sessionData: SessionData): string {
	throw new Error('HTML export is not included in this build (buildconfig.json component "export-html" is disabled)');
}

export async function exportSessionToHtml(..._args: unknown[]): Promise<never> {
	throw new Error('HTML export is not included in this build (buildconfig.json component "export-html" is disabled)');
}

export async function exportFromFile(..._args: unknown[]): Promise<never> {
	throw new Error('HTML export is not included in this build (buildconfig.json component "export-html" is disabled)');
}
