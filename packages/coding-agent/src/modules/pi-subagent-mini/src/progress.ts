/** Display-only observations of the child's existing JSON event stream. */
export interface SubagentProgress {
	toolUses: number;
	tokens?: number;
	outputTokens?: number;
	recentActivities: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Unknown and malformed events leave progress alone; they never affect a job's outcome. */
export function observeSubagentProgress(progress: SubagentProgress, event: unknown): void {
	if (!isRecord(event)) return;
	if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
		const args = isRecord(event.args) ? event.args : {};
		const target = ["path", "file_path", "command", "pattern", "query", "url", "symbol"]
			.map((key) => args[key])
			.find((value): value is string => typeof value === "string" && value.length > 0);
		const activity = `${event.toolName}${target ? ` ${target}` : ""}`.replace(/\s+/g, " ").trim();
		progress.toolUses++;
		progress.recentActivities = [...progress.recentActivities.slice(-2), activity];
		return;
	}
	if (event.type !== "message_end" || !isRecord(event.message) || event.message.role !== "assistant") return;
	const usage = event.message.usage;
	if (!isRecord(usage)) return;
	const counts = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
	const valid = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
	if (!counts.some(valid)) return;
	progress.outputTokens = (progress.outputTokens ?? 0) + (valid(usage.output) ? usage.output : 0);
	// Match the agent preview: latest input/cache footprint plus output across turns.
	const input = [usage.input, usage.cacheRead, usage.cacheWrite].filter(valid).reduce((sum, value) => sum + value, 0);
	progress.tokens = input + progress.outputTokens;
}
