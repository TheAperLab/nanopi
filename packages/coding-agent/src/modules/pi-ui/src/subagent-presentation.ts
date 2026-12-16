import type { Theme, ThemeColor } from "@nanopi/pi-coding-agent";
import { getKeybindings, type Keybinding, truncateToWidth, visibleWidth } from "@nanopi/pi-tui";
import { formatKeyText } from "../../../modes/interactive/components/keybinding-hints.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import type { SubagentViewEntry } from "../../shared-channels.ts";

export function statusColor(status: string): ThemeColor {
	if (status === "completed") return "success";
	if (["failed", "killed", "timeout", "blocked", "interrupted"].includes(status)) return "error";
	return status === "running" ? "accent" : "muted";
}

export function statusLabel(status: string): string {
	const labels: Record<string, string> = {
		running: "Running",
		queued: "Waiting",
		completed: "Done",
		failed: "Failed",
		killed: "Stopped",
		timeout: "Timed out",
		blocked: "Blocked",
		interrupted: "Interrupted",
	};
	return labels[status] ?? status;
}

export function statusMark(status: string): string {
	if (status === "completed") return "✓";
	if (status === "running") return "●";
	if (status === "queued") return "○";
	return "✗";
}

export function agentLabel(scope: string): string {
	return `Agent (${stripAnsi(scope).replace(/\s+/g, " ").trim() || "unnamed"})`;
}

export function subagentKeyLabel(binding: Keybinding): string {
	const key = getKeybindings().getKeys(binding)[0];
	if (!key) return "unbound";
	const labels: Record<string, string> = { up: "↑", down: "↓", enter: "Enter", escape: "Esc" };
	return labels[key] ?? formatKeyText(key);
}

export function subagentStats(job: SubagentViewEntry, compact = false): string {
	const parts = [job.elapsed];
	if (job.toolUses !== undefined) {
		parts.push(compact
			? `${job.toolUses} tool${job.toolUses === 1 ? "" : "s"}`
			: `${job.toolUses} tool ${job.toolUses === 1 ? "use" : "uses"}`);
	}
	if (job.tokens !== undefined) {
		const tokens = job.tokens < 1000 ? String(job.tokens) : `${(job.tokens / 1000).toFixed(1).replace(/\.0$/, "")}k`;
		parts.push(`${tokens} ${compact ? "tok" : "tokens"}`);
	}
	return parts.join(" · ");
}

/** Claude-style tree: a task heading and the most recent observed tool below it. */
export function subagentProgressRows(jobs: readonly SubagentViewEntry[], theme: Theme, width: number, maxRows = Number.MAX_SAFE_INTEGER): string[] {
	if (jobs.length === 0) return [];
	const total = Math.max(1, width);
	const running = jobs.filter((job) => job.status === "running").length;
	const waiting = jobs.length - running;
	const summary = running > 0
		? `Running ${running} agent${running === 1 ? "" : "s"}…${waiting > 0 ? ` · ${waiting} waiting` : ""}`
		: `${waiting} agent${waiting === 1 ? "" : "s"} waiting`;
	const rows = [`${theme.fg("accent", "●")} ${theme.bold(theme.fg("toolTitle", summary))}`];
	for (const [index, job] of jobs.entries()) {
		const last = index === jobs.length - 1;
		const prefix = `   ${last ? "└─" : "├─"} `;
		const stats = `${job.id} · ${subagentStats(job)}`;
		const label = agentLabel(job.scope);
		const labelWidth = total - visibleWidth(prefix) - visibleWidth(stats) - 3;
		if (labelWidth >= 16) {
			rows.push(`${theme.fg("dim", prefix)}${theme.bold(theme.fg("toolTitle", truncateToWidth(label, labelWidth, "…")))}${theme.fg("dim", ` · ${stats}`)}`);
		} else {
			rows.push(`${theme.fg("dim", prefix)}${theme.bold(theme.fg("toolTitle", label))}`);
			rows.push(theme.fg("dim", `   ${last ? " " : "│"}  ${job.id} · ${subagentStats(job, true)}`));
		}
		const activity = job.recentActivities?.at(-1) ?? (job.status === "queued" ? "Waiting for dependencies…" : "Initializing…");
		rows.push(theme.fg("dim", `   ${last ? " " : "│"}  ⎿  ${stripAnsi(activity).replace(/\s+/g, " ")}`));
	}
	const budget = Math.max(3, Math.floor(maxRows));
	let omitted = 0;
	if (rows.length + 1 > budget) {
		const visible = jobs.slice(0, budget - 2);
		omitted = jobs.length - visible.length;
		rows.splice(1, rows.length - 1, ...visible.map((job, index) =>
			theme.fg("dim", `   ${index === visible.length - 1 ? "└─" : "├─"} ${job.id} · ${subagentStats(job, total < 60)} · ${stripAnsi(job.scope).replace(/\s+/g, " ")}`),
		));
	}
	rows.push(theme.fg("dim", `   ${omitted > 0 ? `+${omitted} more · ` : ""}${subagentKeyLabel("tui.editor.cursorDown")} to view · /subagents`));
	return rows.map((row) => truncateToWidth(row, total, "…"));
}
