/**
 * Display contracts shared by pi-subagent-mini and pi-ui.
 * The live channel carries pending jobs; the view channel carries all jobs.
 * Both carry data, never terminal rows that a consumer has to parse back.
 */

import type { ModuleWidgetChannel } from "@nanopi/pi-coding-agent";

/** A job's display snapshot. Missing counters mean the runner did not report them. */
export interface SubagentViewEntry {
	id: string;
	status: string;
	elapsed: string;
	scope: string;
	detail: string;
	report: string;
	prompt?: string;
	model?: string;
	toolUses?: number;
	tokens?: number;
	recentActivities?: readonly string[];
}

function isViewEntry(value: unknown): value is SubagentViewEntry {
	if (!value || typeof value !== "object") return false;
	const job = value as Record<string, unknown>;
	return (
		["id", "status", "elapsed", "scope", "detail", "report"].every((field) => typeof job[field] === "string") &&
		["prompt", "model"].every((field) => job[field] === undefined || typeof job[field] === "string") &&
		["toolUses", "tokens"].every(
			(field) =>
				job[field] === undefined ||
				(typeof job[field] === "number" && Number.isFinite(job[field]) && job[field] >= 0),
		) &&
		(job.recentActivities === undefined ||
			(Array.isArray(job.recentActivities) &&
				job.recentActivities.every((activity) => typeof activity === "string")))
	);
}

export interface SubagentJobsContent {
	label: "subagent jobs";
	kind: "jobs";
	jobs: readonly SubagentViewEntry[];
}

export const SUBAGENT_CHANNEL: ModuleWidgetChannel<SubagentJobsContent> = {
	name: "subagent",
	is(value): value is SubagentJobsContent {
		if (!value || typeof value !== "object") return false;
		const record = value as Record<string, unknown>;
		return (
			record.label === "subagent jobs" &&
			record.kind === "jobs" &&
			Array.isArray(record.jobs) &&
			record.jobs.every(isViewEntry)
		);
	},
};

export interface SubagentViewContent {
	label: "subagent views";
	kind: "view";
	jobs: readonly SubagentViewEntry[];
}

export const SUBAGENT_VIEW_CHANNEL: ModuleWidgetChannel<SubagentViewContent> = {
	name: "subagent-view",
	is(value): value is SubagentViewContent {
		if (!value || typeof value !== "object") return false;
		const record = value as Record<string, unknown>;
		return (
			record.label === "subagent views" &&
			record.kind === "view" &&
			Array.isArray(record.jobs) &&
			record.jobs.every(isViewEntry)
		);
	},
};
