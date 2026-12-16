/** Read-only background-agent list and detail dialog, sharing one focused overlay. */
import type { Theme, ThemeColor } from "@nanopi/pi-coding-agent";
import { getKeybindings, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@nanopi/pi-tui";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@nanopi/pi-tui";
import { stripAnsi } from "../../../utils/ansi.ts";
import { type SubagentViewEntry, SUBAGENT_VIEW_CHANNEL } from "../../shared-channels.ts";
import { agentLabel, statusColor, statusLabel, statusMark, subagentKeyLabel, subagentStats } from "./subagent-presentation.ts";

const DIALOG_CHROME_ROWS = 5;
const LIST_START_ROW = 4;

function fit(text: string, width: number): string {
	const clipped = truncateToWidth(text, Math.max(1, width), "…");
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function dialogRows(title: string, subtitle: string, body: readonly string[], hint: string, theme: Theme, width: number, height: number): string[] {
	const total = Math.max(1, width);
	const rule = theme.fg("border", "─".repeat(total));
	return [
		rule,
		` ${theme.bold(theme.fg("toolTitle", title))}`,
		` ${subtitle}`,
		...body.map((line) => ` ${line}`),
		` ${theme.fg("dim", hint)}`,
		rule,
	].slice(0, height).map((line) => fit(line, total));
}

export function viewEntries(value: unknown): readonly SubagentViewEntry[] {
	return SUBAGENT_VIEW_CHANNEL.is(value) ? value.jobs : [];
}

export interface SubagentViewerOptions {
	theme: Theme;
	invalidate?: () => void;
	onClose: () => void;
	/** Notification only; the viewer owns its read-only detail view. */
	onOpen?: (job: SubagentViewEntry) => void;
}

export class SubagentViewerComponent implements Component {
	private readonly options: SubagentViewerOptions;
	private jobs: readonly SubagentViewEntry[];
	private selectedIndex: number;
	private height = 24;
	private scrollTop = 0;
	private report: SubagentReportComponent | undefined;

	constructor(jobs: readonly SubagentViewEntry[], options: SubagentViewerOptions) {
		this.jobs = jobs;
		this.options = options;
		this.selectedIndex = Math.max(0, jobs.length - 1);
	}

	invalidate(): void {}

	get selected(): number {
		return this.selectedIndex;
	}

	get selectedJob(): SubagentViewEntry | undefined {
		return this.jobs[this.selectedIndex];
	}

	/** Keep the selected job stable as the producer publishes new progress. */
	updateJobs(jobs: readonly SubagentViewEntry[]): void {
		const id = this.selectedJob?.id;
		this.jobs = jobs;
		const index = jobs.findIndex((job) => job.id === id);
		this.selectedIndex = index >= 0 ? index : Math.max(0, Math.min(this.selectedIndex, jobs.length - 1));
		if (this.selectedJob) this.report?.updateJob(this.selectedJob);
		else this.report = undefined;
		this.options.invalidate?.();
	}

	setHeight(rows: number): void {
		this.height = Math.max(1, Math.floor(rows));
		this.report?.setHeight(this.height);
	}

	handleInput(data: string): void {
		if (this.report) {
			this.report.handleInput(data);
			this.options.invalidate?.();
			return;
		}
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.cancel")) this.options.onClose();
		else if (kb.matches(data, "tui.select.up")) this.move(-1);
		else if (kb.matches(data, "tui.select.down")) this.move(1);
		else if (kb.matches(data, "tui.select.pageUp")) this.move(-this.pageSize());
		else if (kb.matches(data, "tui.select.pageDown")) this.move(this.pageSize());
		else if (kb.matches(data, "tui.select.confirm") && this.selectedJob) {
			const job = this.selectedJob;
			this.report = new SubagentReportComponent(job, this.options.theme, () => {
				this.report = undefined;
				this.options.invalidate?.();
			});
			this.report.setHeight(this.height);
			this.options.onOpen?.(job);
			this.options.invalidate?.();
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.report) return this.report.handleMouse(event);
		if (event.type === "wheel") {
			this.move(event.wheelDelta && event.wheelDelta < 0 ? -1 : 1);
			return { handled: true };
		}
		if (event.type === "click" && event.y >= LIST_START_ROW) {
			const row = event.y - LIST_START_ROW;
			const index = this.scrollTop + Math.floor(row / 2);
			if (row >= this.pageSize() * 2 || index >= this.jobs.length) return undefined;
			this.select(index);
			return { handled: true };
		}
		return undefined;
	}

	private move(delta: number): void {
		if (this.jobs.length > 0) this.select(this.selectedIndex + delta);
	}

	private select(index: number): void {
		const next = Math.max(0, Math.min(index, this.jobs.length - 1));
		if (next === this.selectedIndex) return;
		this.selectedIndex = next;
		this.options.invalidate?.();
	}

	private pageSize(): number {
		return Math.max(1, Math.floor((this.height - DIALOG_CHROME_ROWS - 1) / 2));
	}

	render(width: number): string[] {
		if (this.report) return this.report.render(width);
		const theme = this.options.theme;
		const inner = Math.max(1, width - 2);
		const running = this.jobs.filter((job) => job.status === "running").length;
		const position = this.jobs.length > 0 ? ` · ${this.selectedIndex + 1}/${this.jobs.length}` : "";
		const subtitle = theme.fg("dim", `${running} running · ${this.jobs.length} total${position} · read-only`);
		const body: string[] = [theme.fg("dim", `Local agents (${this.jobs.length})`)];
		const pageSize = this.pageSize();
		this.scrollTop = Math.max(0, Math.min(this.selectedIndex - pageSize + 1, this.jobs.length - pageSize));
		for (const [offset, job] of this.jobs.slice(this.scrollTop, this.scrollTop + pageSize).entries()) {
			const selected = this.scrollTop + offset === this.selectedIndex;
			const cursor = theme.fg("accent", selected ? "›" : " ");
			const mark = theme.fg(statusColor(job.status), statusMark(job.status));
			const label = agentLabel(job.scope);
			const row = `${cursor} ${mark} ${selected ? theme.bold(label) : label}`;
			body.push(fit(row, inner));
			body.push(theme.fg("dim", `    ${statusLabel(job.status)} · ${subagentStats(job, width < 60)} · ${job.id}`));
		}
		if (this.jobs.length === 0) body.push(theme.fg("muted", "No subagents in this session."));
		const hint = `${subagentKeyLabel("tui.select.up")}/${subagentKeyLabel("tui.select.down")} select · ${subagentKeyLabel("tui.select.confirm")} view · ${subagentKeyLabel("tui.select.cancel")} close`;
		return dialogRows("Background tasks", subtitle, body.slice(0, Math.max(0, this.height - DIALOG_CHROME_ROWS)), hint, theme, width, this.height);
	}
}

/** Detail sections wrap the full brief/report; only the viewport clips their rows. */
export function detailLines(job: SubagentViewEntry, theme: Theme, width: number, rows: number): string[] {
	const lines: string[] = [];
	const push = (text: string, color: ThemeColor): void => {
		for (const line of stripAnsi(text).split("\n")) {
			for (const chunk of wrapTextWithAnsi(line, Math.max(1, width))) lines.push(theme.fg(color, chunk));
		}
	};
	if (job.recentActivities?.length) {
		push("Progress", "muted");
		for (const [index, activity] of job.recentActivities.entries()) {
			const latest = index === job.recentActivities.length - 1;
			push(`${latest ? "›" : " "} ${activity}`, latest ? "toolOutput" : "dim");
		}
		lines.push("");
	}
	push("Prompt", "muted");
	push(job.prompt || job.scope || "(unnamed)", "toolOutput");
	lines.push("");
	const hasReport = job.report.trim().length > 0;
	push(hasReport ? (job.status === "completed" ? "Result" : "Error / output") : "Activity", "muted");
	push(hasReport ? job.report : (job.status === "queued" ? "Waiting for dependencies…" : "No report yet."), hasReport && job.status !== "completed" ? "error" : "toolOutput");
	lines.push("");
	push(job.detail, "dim");
	if (job.model) push(`Model: ${job.model}`, "dim");
	return lines.slice(0, Math.max(0, rows));
}

export class SubagentReportComponent implements Component {
	private job: SubagentViewEntry;
	private readonly theme: Theme;
	private readonly onClose: () => void;
	private scrollTop = 0;
	private height = 24;

	constructor(job: SubagentViewEntry, theme: Theme, onClose: () => void) {
		this.job = job;
		this.theme = theme;
		this.onClose = onClose;
	}

	invalidate(): void {}

	updateJob(job: SubagentViewEntry): void {
		this.job = job;
	}

	setHeight(rows: number): void {
		this.height = Math.max(1, Math.floor(rows));
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.cancel")) this.onClose();
		else if (kb.matches(data, "tui.select.up")) this.scrollTop = Math.max(0, this.scrollTop - 1);
		else if (kb.matches(data, "tui.select.down")) this.scrollTop++;
		else if (kb.matches(data, "tui.select.pageUp")) this.scrollTop = Math.max(0, this.scrollTop - this.bodyRows());
		else if (kb.matches(data, "tui.select.pageDown")) this.scrollTop += this.bodyRows();
		else if (kb.matches(data, "tui.editor.cursorLineStart")) this.scrollTop = 0;
		else if (kb.matches(data, "tui.editor.cursorLineEnd")) this.scrollTop = Number.MAX_SAFE_INTEGER;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "wheel") return undefined;
		this.scrollTop = Math.max(0, this.scrollTop + (event.wheelDelta && event.wheelDelta < 0 ? -1 : 1));
		return { handled: true };
	}

	private bodyRows(): number {
		return Math.max(1, this.height - DIALOG_CHROME_ROWS);
	}

	render(width: number): string[] {
		const inner = Math.max(1, width - 2);
		const body = detailLines(this.job, this.theme, inner, Number.MAX_SAFE_INTEGER);
		const rows = this.bodyRows();
		this.scrollTop = Math.min(this.scrollTop, Math.max(0, body.length - rows));
		const subtitle = `${this.theme.fg(statusColor(this.job.status), `${statusMark(this.job.status)} ${statusLabel(this.job.status)}`)}${this.theme.fg("dim", ` · ${subagentStats(this.job, width < 60)} · ${this.job.id}`)}`;
		const hint = `${subagentKeyLabel("tui.select.up")}/${subagentKeyLabel("tui.select.down")} scroll · ${subagentKeyLabel("tui.select.cancel")} back · read-only`;
		return dialogRows(`Agent › ${stripAnsi(this.job.scope).replace(/\s+/g, " ")}`, subtitle, body.slice(this.scrollTop, this.scrollTop + rows), hint, this.theme, width, this.height);
	}
}

export interface SubagentViewerBridge {
	onInput(data: string, context: { isEditorFocused(): boolean }): { consume?: boolean } | undefined;
	open(): void;
	dispose(): void;
}

export interface SubagentViewerBridgeOptions extends SubagentViewerOptions {
	getEditorText(): string;
	open(factory: (done: (result: void) => void, terminalRows: number) => SubagentViewerComponent): void;
	subscribe(listener: (jobs: readonly SubagentViewEntry[]) => void): () => void;
}

export function createSubagentViewerBridge(options: SubagentViewerBridgeOptions): SubagentViewerBridge {
	let latest: readonly SubagentViewEntry[] = [];
	let active: SubagentViewerComponent | undefined;
	let opening = false;
	const unsubscribe = options.subscribe((jobs) => {
		latest = jobs;
		active?.updateJobs(jobs);
	});
	const show = (): void => {
		if (opening) return;
		opening = true;
		options.open((done, terminalRows) => {
			active = new SubagentViewerComponent(latest, {
				...options,
				onClose: () => {
					active = undefined;
					opening = false;
					done();
				},
			});
			active.setHeight(terminalRows);
			return active;
		});
	};
	return {
		onInput(data, context) {
			// A dialog such as the permission selector can be focused over an empty
			// editor. Down must move its selection, not open the viewer underneath.
			if (
				opening ||
				!getKeybindings().matches(data, "tui.editor.cursorDown") ||
				!context.isEditorFocused() ||
				options.getEditorText().length > 0 ||
				latest.length === 0
			)
				return undefined;
			show();
			return { consume: true };
		},
		open: show,
		dispose() {
			active = undefined;
			unsubscribe();
		},
	};
}
