/**
 * In-process bridge between the extra extension and the webui server.
 *
 * The extension and `nanopi webui` share one process and one module instance,
 * so the bridge is a plain singleton: the webui server reads mode state,
 * subscribes to permission prompts, and edits extra settings through it. When a
 * build flavor excludes the module, the bundle scripts replace this module with
 * an inert stub whose `available` is false.
 */

import { type FileApproval, MAX_ACCEPTED_CHARS } from "./accepted-change.ts";
import { type JudgeModel, type JudgeModelRegistry, judgeWithModel } from "./ai-judge.ts";
import { AskBroker, type AskBrokerEvent } from "./ask-broker.ts";
import { type ModeEngine, modeEngine } from "./mode-engine.ts";
import { type AcceptedText, PermissionBroker, type PermissionBrokerEvent } from "./permissions.ts";
import {
	type ExtraSettingsPatch,
	loadExtraSettings,
	type ResolvedExtraSettings,
	saveExtraSettings,
} from "./settings-store.ts";
import type { ExtraStatePayload, RunMode, SubsystemKey, SubsystemStatus } from "./types.ts";
import { isPermissionDecision, isRunMode } from "./types.ts";

declare const NANOPI_BUILD_PLUGIN: boolean | undefined;
// Inlined at build time when NANOPI_BUILD_PLUGIN is defined; source/npm builds keep true.

/** Extension-side hooks registered when the extra extension loads. */
export interface BridgeExtensionHooks {
	/** Live subsystem availability/enabled status for display. */
	subsystemStatus(): SubsystemStatus[];
	/** Immediate in-session effect of a subsystem toggle (tool filtering). */
	applySubsystem(key: SubsystemKey, enabled: boolean): void;
	/** Re-derive the active tool set from the current mode (minimal narrows it). */
	applyModeToolSet(): void;
	/** Leave minimal mode and restore the loadout captured on entry. */
	leaveMinimalMode?(reason: string): void;
	/** The prompt the input box should offer while the gate holds a call, if any. */
	continueSuggestion?(): string | undefined;
}

/** Session-side judge inputs the extension binds for webui-mode AI decisions. */
export interface BridgeJudgeContext {
	model: JudgeModel | undefined;
	registry: JudgeModelRegistry | undefined;
	cwd?: string;
}

type SessionPrompts = { asks: AskBroker; permissions: PermissionBroker };

type SessionPromptEvent = { sessionId: string } & (
	| { kind: "ask"; event: AskBrokerEvent }
	| { kind: "permission"; event: PermissionBrokerEvent }
);

export class ExtraBridge {
	readonly available = true as const;
	/** Accepted text limit for editor draft corrections; installed only in plugin builds. */
	declare readonly maxAcceptedChars: number;
	declare stageFileApproval: (input: object, approval: FileApproval) => void;
	declare takeFileApproval: (input: object) => FileApproval | undefined;
	declare takeAcceptedContent: (sessionId: string, callId: string) => AcceptedText | undefined;
	declare acceptContent: (sessionId: string, callId: string, content: string) => boolean;
	readonly engine: ModeEngine = modeEngine;
	private nextPromptId = 1;
	private readonly prompts = new Map<string, SessionPrompts & { unsubscribe(): void }>();
	private readonly promptListeners = new Set<(event: SessionPromptEvent) => void>();

	/** Whether a webui server is running and can answer asks/permission cards. */
	webuiServerActive = false;

	private binding: { hooks: BridgeExtensionHooks; cwd: string; judge: BridgeJudgeContext } | undefined;

	/** Bind live session actions until this session shuts down or another one replaces it. */
	bindSession(hooks: BridgeExtensionHooks, cwd: string, judge: BridgeJudgeContext): () => void {
		const binding = { hooks, cwd, judge };
		this.binding = binding;
		return () => {
			if (this.binding === binding) this.binding = undefined;
		};
	}

	/** Called by the webui server once at startup. */
	state(): ExtraStatePayload {
		const snapshot = this.engine.snapshot();
		return { available: true, mode: snapshot.mode, yolo: snapshot.yolo };
	}

	/**
	 * Validate and switch the run mode (webui /approval_mode, /extra/mode, and the
	 * `approval_mode` field of /chat).
	 *
	 * The engine notifies live extensions when there is a mode change. Leaving
	 * minimal goes through the bound session's exit first: `setMode` drops the
	 * restore point before it emits.
	 */
	setMode(value: unknown): { ok: true; mode: RunMode } | { ok: false; error: string } {
		if (!isRunMode(value)) return { ok: false, error: `invalid run mode: ${String(value)}` };
		if (this.engine.mode === "minimal" && value !== "minimal") {
			this.binding?.hooks.leaveMinimalMode?.("webui");
		}
		const changed = this.engine.mode !== value;
		this.engine.setMode(value, "webui");
		if (changed) this.binding?.hooks.applyModeToolSet();
		return { ok: true, mode: value };
	}

	/** Validate and persist the default mode for new sessions. */
	setDefaultMode(value: unknown): { ok: true } | { ok: false; error: string } {
		if (!isRunMode(value)) return { ok: false, error: `invalid default mode: ${String(value)}` };
		saveExtraSettings({ defaultMode: value });
		return { ok: true };
	}

	/**
	 * Prompt to offer in the input box while a permission prompt is holding a call.
	 *
	 * Feature-detected by the caller: a build flavor that excludes this module
	 * substitutes `{}` for the bridge, so the method is absent rather than inert.
	 */
	continueSuggestion?(): string | undefined {
		return this.binding?.hooks.continueSuggestion?.();
	}

	/** Bind new prompts to their originating session, even when it has no streaming turn. */
	promptsForSession(sessionId: string): SessionPrompts {
		const existing = this.prompts.get(sessionId);
		if (existing) return existing;
		// A stale card cannot match a different session (or a recreated broker) by id.
		const allocate = () => this.nextPromptId++;
		const asks = new AskBroker(allocate);
		const permissions = new PermissionBroker(allocate);
		const unsubscribeAsk = asks.subscribe((event) => {
			for (const listener of this.promptListeners) listener({ sessionId, kind: "ask", event });
		});
		const unsubscribePermission = permissions.subscribe((event) => {
			for (const listener of this.promptListeners) listener({ sessionId, kind: "permission", event });
		});
		const prompts = {
			asks,
			permissions,
			unsubscribe() {
				unsubscribeAsk();
				unsubscribePermission();
			},
		};
		this.prompts.set(sessionId, prompts);
		return prompts;
	}

	findSessionPrompts(sessionId: string): SessionPrompts | undefined {
		return this.prompts.get(sessionId);
	}

	answerPermission(
		sessionId: string,
		requestId: number,
		decision: unknown,
		acceptedContent?: unknown,
		file?: FileApproval,
	): boolean {
		if (decision !== "explain" && !isPermissionDecision(decision)) return false;
		if (typeof NANOPI_BUILD_PLUGIN === "undefined" || NANOPI_BUILD_PLUGIN) {
			const accepted = typeof acceptedContent === "string" ? { content: acceptedContent } : undefined;
			return this.findSessionPrompts(sessionId)?.permissions.answer(requestId, decision, accepted, file) ?? false;
		}
		return this.findSessionPrompts(sessionId)?.permissions.answer(requestId, decision) ?? false;
	}

	clearSessionPrompts(sessionId: string): void {
		const prompts = this.prompts.get(sessionId);
		if (!prompts) return;
		this.prompts.delete(sessionId);
		prompts.asks.cancelAll();
		prompts.permissions.cancelAll();
		prompts.unsubscribe();
	}

	subscribeSessionPrompts(listener: (event: SessionPromptEvent) => void): () => void {
		this.promptListeners.add(listener);
		return () => this.promptListeners.delete(listener);
	}

	settings(): ResolvedExtraSettings {
		return loadExtraSettings(this.binding?.cwd ?? process.cwd());
	}

	updateSettings(patch: ExtraSettingsPatch): ReturnType<typeof saveExtraSettings> {
		return saveExtraSettings(patch);
	}

	subsystemStatus(): SubsystemStatus[] {
		return this.binding?.hooks.subsystemStatus() ?? [];
	}

	/** Toggle a subsystem: persist the extra switch and apply the in-session tool effect. */
	setSubsystem(key: SubsystemKey, enabled: boolean): SubsystemStatus[] {
		saveExtraSettings({ subsystems: { [key]: enabled } });
		this.binding?.hooks.applySubsystem(key, enabled);
		return this.subsystemStatus();
	}

	/** Judge a gated call with the bound session model (webui-mode AI decisions). */
	judge(info: Parameters<typeof judgeWithModel>[0]): ReturnType<typeof judgeWithModel> {
		const binding = this.binding;
		return judgeWithModel(info, binding?.judge.model, binding?.judge.registry, {
			cwd: binding?.judge.cwd ?? binding?.cwd,
		});
	}
}

// Editable-draft approval state exists only in the plugin flavor; the block is
// folded out of full/base/minimal bundles by NANOPI_BUILD_PLUGIN.
if (typeof NANOPI_BUILD_PLUGIN === "undefined" || NANOPI_BUILD_PLUGIN) {
	const fileApprovals = new WeakMap<object, FileApproval>();
	Object.defineProperty(ExtraBridge.prototype, "maxAcceptedChars", { value: MAX_ACCEPTED_CHARS });
	Object.assign(ExtraBridge.prototype, {
		stageFileApproval(this: ExtraBridge, input: object, approval: FileApproval): void {
			fileApprovals.set(input, approval);
		},
		takeFileApproval(this: ExtraBridge, input: object): FileApproval | undefined {
			const approval = fileApprovals.get(input);
			fileApprovals.delete(input);
			return approval;
		},
		takeAcceptedContent(this: ExtraBridge, sessionId: string, callId: string): AcceptedText | undefined {
			return this.findSessionPrompts(sessionId)?.permissions.takeAcceptedContent(callId);
		},
		acceptContent(this: ExtraBridge, sessionId: string, callId: string, content: string): boolean {
			const prompts = this.findSessionPrompts(sessionId);
			if (prompts?.permissions.pending?.info.callId !== callId) return false;
			prompts.permissions.acceptContent(callId, content);
			return true;
		},
	});
}

/** Shared bridge instance; aliased to an inert stub when the flavor excludes the module. */
export const extraBridge = new ExtraBridge();
