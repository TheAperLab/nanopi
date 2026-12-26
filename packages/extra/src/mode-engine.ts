/**
 * Process-wide run-mode state shared by the WebUI bridge and live sessions.
 *
 * Mode changes notify subscribers (footer badges, webui SSE mirrors); applying
 * tool-set side effects is the extension's job (see extension.ts).
 */

import { isRunMode, type RunMode } from "./types.ts";

export interface ModeSnapshot {
	mode: RunMode;
	yolo: boolean;
	revision: number;
	/** Why the current mode was set, shown in mode-change notifications. */
	reason: string | undefined;
}

export type ModeListener = (snapshot: ModeSnapshot) => void;

export class ModeEngine {
	private current: RunMode = "standard";
	private yoloFlag = false;
	private revision = 0;
	private currentReason: string | undefined;
	private readonly listeners = new Set<ModeListener>();

	get mode(): RunMode {
		return this.current;
	}

	get yolo(): boolean {
		return this.yoloFlag;
	}

	get reason(): string | undefined {
		return this.currentReason;
	}

	snapshot(): ModeSnapshot {
		return { mode: this.current, yolo: this.yoloFlag, reason: this.currentReason, revision: this.revision };
	}

	setYolo(enabled: boolean): void {
		if (this.yoloFlag === enabled) return;
		this.yoloFlag = enabled;
		this.emit();
	}

	setMode(mode: RunMode, reason?: string): void {
		if (!isRunMode(mode)) throw new Error(`invalid run mode: ${String(mode)}`);
		if (this.current === mode) return;
		this.current = mode;
		this.currentReason = reason;
		this.emit();
	}

	subscribe(listener: ModeListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(): void {
		this.revision++;
		const snapshot = this.snapshot();
		for (const listener of this.listeners) listener(snapshot);
	}
}

/** Shared engine instance used by the extension and the webui bridge. */
export const modeEngine = new ModeEngine();
