/**
 * Per-call permission gating (non-yolo, non-plan sessions).
 *
 * Five answers per prompt: allow once, allow this session (per tool), allow the
 * call that was asked about after reading an explanation of it, reject, or let
 * the model decide. "Let the model decide" keys the class by
 * tool + first shell command and caches one verdict per class for the rest of
 * the session: the class never prompts again.
 *
 * `allow_once` is the answer to the prompt the user sees after reading an
 * explanation: this call runs, the gate keeps no memory of it, and the next call
 * of the same kind asks again. `deny` is single-shot too — nothing is remembered
 * about a refusal — while `ai_decide` covers the whole class for the session.
 *
 * The explanation prompt drops `allow_session` to `allow_once`. The user read an
 * explanation of *this* call; "allow this session" there would whitelist the
 * tool for calls they never saw described, and `check()` gates hazardous calls
 * anyway, so the only thing it could buy is skipping the next ordinary prompt —
 * exactly the decision nobody made.
 *
 * A call that carries a hazard (`git reset --hard` in the current checkout) is
 * gated even in a session whose tool was allowed for good, and the hazard is
 * part of its class key: a model verdict on `bash::git` must not quietly cover it.
 */

import type { PermissionCallInfo, PermissionOutcome } from "./permission-types.ts";
import type { PermissionDecision } from "./types.ts";

export type { PermissionCallInfo, PermissionDecision, PermissionOutcome };

/**
 * How the gate asks.
 *
 * Resolves `undefined` when the prompt was dismissed or cannot be shown, and
 * `"explain"` for a UI whose prompt offers that answer: the call is then paused
 * (see `PermissionGate.explain`) and the gate asks again afterwards.
 */
export type PermissionPrompter = (
	info: PermissionCallInfo,
	signal?: AbortSignal,
) => Promise<PermissionDecision | "explain" | undefined>;

/** The prompt to reuse while a call is paused: it delivers the answer given after the explanation. */
export type PermissionExplanationPrompter = (
	info: PermissionCallInfo,
) => Promise<PermissionDecision | "explain" | undefined>;

/** Model-side judgment injected into the gate (see ai-judge.ts). */
export type PermissionJudge = (info: PermissionCallInfo) => Promise<PermissionOutcome>;

export type JudgeVerdict = PermissionOutcome;

function classKey(info: PermissionCallInfo): string {
	const base = info.firstCommand ? `${info.toolName}::${info.firstCommand}` : info.toolName;
	return info.hazard ? `${base}::${info.hazard}` : base;
}

export class PermissionGate {
	private readonly sessionAllowedTools = new Set<string>();
	private readonly judgedClasses = new Map<string, JudgeVerdict>();
	/** Calls approved out-of-band through `approveOnce()`, consumed by `check()`. */
	private readonly approvedCalls = new Set<string>();
	/** Calls whose prompt already led to an explanation. */
	private readonly explainedCalls = new Set<string>();
	private readonly prompter: PermissionPrompter;
	/**
	 * Prompter that may also answer `"explain"`; see `explain()`. A UI without one
	 * (the TUI dialog) still offers Explain, so the gate falls back to asking the
	 * ordinary prompter again once the explanation landed.
	 */
	private readonly explanationPrompter: PermissionExplanationPrompter | undefined;
	/** Called when the gate pauses a call on `"explain"`, before it asks again. */
	private readonly onExplain: ((info: PermissionCallInfo) => void) | undefined;
	private readonly judge: PermissionJudge;

	constructor(
		prompter: PermissionPrompter,
		judge: PermissionJudge,
		explanationPrompter?: PermissionExplanationPrompter,
		onExplain?: (info: PermissionCallInfo) => void,
	) {
		this.prompter = prompter;
		this.judge = judge;
		this.explanationPrompter = explanationPrompter;
		this.onExplain = onExplain;
	}

	/** Whether the UI can ask for an explanation, which is what makes `explain()` useful. */
	get canExplain(): boolean {
		return this.explanationPrompter !== undefined;
	}

	/** Remember a session-wide allowance (used when the webui answers out-of-band). */
	allowToolForSession(toolName: string): void {
		this.sessionAllowedTools.add(toolName);
	}

	/**
	 * Run one call without remembering anything.
	 *
	 * The call arrives as a token so a stale approval cannot be replayed: `check()`
	 * deletes the token when it consumes it, and the tokens of calls that never
	 * reach the gate (the turn was interrupted, the model rerouted the call) are
	 * dropped on the way out of `check()`.
	 */
	approveOnce(callId: string): void {
		this.approvedCalls.add(callId);
	}

	/**
	 * Pause a call for an explanation, keeping the call itself pending.
	 *
	 * Called from `check()` *after* the prompt was shown, never before it: the
	 * pause is an answer the prompt offers ("explain"), so a caller that pauses
	 * first parks on a prompt nobody has seen and the card never appears.
	 *
	 * Resolves `undefined` for a pause or a dismissal (nothing ran, the call still
	 * waits for its answer and `check()` asks again), or the outcome the prompt
	 * settled with. Only one pause per call: a second "explain" for the same
	 * callId is refused, which keeps two explanation turns off one blocked call.
	 */
	async explain(info: PermissionCallInfo): Promise<PermissionOutcome | undefined> {
		// Claimed before the wait so a second pause cannot start while this one
		// is in flight; a repeated claim is what `check()` reads as "paused", so an
		// unclaimed pause would spin its retry loop forever.
		if (!this.explainedCalls.add(info.callId)) return undefined;
		try {
			this.onExplain?.(info);
			const prompter = this.explanationPrompter;
			// No dedicated explanation prompter: the pause still has to end here, or
			// `check()` asks again with the answer that caused it and spins. Nothing
			// ran, so a dismissal is the honest outcome.
			const decision = prompter ? await prompter(info) : undefined;
			// `undefined` covers "explain" too: the webui prompter turns that answer
			// into a pause, not an answer. Nothing ran and the call still waits.
			if (decision === "explain" || decision === undefined) return undefined;
			if (this.approvedCalls.delete(info.callId)) return { action: "allow" };
			return this.settle(info, decision, "explanation");
		} finally {
			this.explainedCalls.delete(info.callId);
		}
	}

	/** The one place a decision turns into an outcome, shared by both prompters. */
	private async settle(
		info: PermissionCallInfo,
		decision: PermissionDecision | undefined,
		/** `"explanation"` for the prompt that follows an explanation; see the header. */
		prompt: "ordinary" | "explanation" = "ordinary",
	): Promise<PermissionOutcome> {
		switch (decision) {
			// `allow_once` is the same outcome as `allow` — run this call, remember
			// nothing — and stays a separate answer because the flow offers it after
			// an explanation, where "once" is what the user just agreed to.
			case "allow_once":
			case "allow":
				return { action: "allow" };
			case "allow_session":
				// After an explanation the answer is about the call in front of the
				// user, not the tool: remember nothing, run this one.
				if (prompt === "explanation") return { action: "allow" };
				this.sessionAllowedTools.add(info.toolName);
				return { action: "allow" };
			case "ai_decide": {
				const verdict = await this.judge(info);
				this.judgedClasses.set(classKey(info), verdict);
				return verdict;
			}
			case "deny":
				return { action: "deny", reason: `The user declined this ${info.toolName} call` };
			default:
				return {
					action: "deny",
					reason: `The permission prompt for this ${info.toolName} call was dismissed`,
				};
		}
	}

	async check(info: PermissionCallInfo, signal?: AbortSignal): Promise<PermissionOutcome> {
		// Claim the approval before anything can ask: an approved call must not
		// prompt underneath a dialog the user already answered.
		if (this.approvedCalls.delete(info.callId)) return { action: "allow" };

		// A session-wide allowance covers the tool the user was shown, not a
		// command that would destroy work they did not have in mind.
		if (!info.hazard && this.sessionAllowedTools.has(info.toolName)) return { action: "allow" };

		const key = classKey(info);
		const judged = this.judgedClasses.get(key);
		if (judged) return judged;

		// The prompt is what carries the "explain" answer, so a UI that can pause
		// for one gets the chance here, after the prompt is up. A pause resolves
		// `undefined` and the loop asks again for the real answer, which is the
		// card's next message.
		for (;;) {
			if (signal?.aborted) return this.settle(info, undefined);
			const decision = await this.prompter(info, signal);
			if (signal?.aborted) return this.settle(info, undefined);
			// An approval for this call that arrived while the prompt was up (the
			// user read the explanation and continued) wins: no second prompt.
			if (this.approvedCalls.delete(info.callId)) return { action: "allow" };
			if (decision === "explain") {
				const paused = await this.explain(info);
				if (paused) return paused;
				continue;
			}
			return this.settle(info, decision);
		}
	}
}

// ============================================================================
// Webui bridge side: the broker queues prompts and matches answers.
// ============================================================================

export type PermissionBrokerEvent =
	| { type: "prompt"; requestId: number; info: PermissionCallInfo }
	/** The user asked for an explanation of the outstanding prompt. */
	| { type: "explain"; requestId: number; info: PermissionCallInfo }
	| { type: "resolved"; requestId: number; decision: PermissionDecision | undefined };

interface BrokerEntry {
	requestId: number;
	info: PermissionCallInfo;
	signal?: AbortSignal;
	drop: () => void;
	/** Ordinary answer path: the gate settles the call with it. */
	resolve: (decision: PermissionPromptAnswer | undefined) => void;
	/** Explanation path: the card's answer, delivered to `explanationPrompter`. */
	resolveChoice: (answer: PermissionDecision | undefined) => void;
	explanationGranted?: boolean;
}

/** Answers a card can send: the decisions, or `"explain"` for a pause. */
export type PermissionPromptAnswer = PermissionDecision | "explain";

/** What a diff view sent back for one call: the corrected text and the left side it was drawn against. */
export interface AcceptedText {
	content: string;
	/** The left side of the diff the user approved: the file's text when the change was shown. */
	shown?: string;
}

/**
 * A session's permission prompts for the webui. Only one is outstanding at a time.
 */
export class PermissionBroker {
	private queue: BrokerEntry[] = [];
	private active: BrokerEntry | undefined;
	private readonly listeners = new Set<(event: PermissionBrokerEvent) => void>();
	private readonly explanationAnswers = new WeakMap<PermissionCallInfo, Promise<PermissionDecision | undefined>>();
	/**
	 * Content the user accepted in an editor's diff view, keyed by the call it
	 * answers. The approval and the corrected text travel together: the gate's
	 * answer stays a plain decision, and the tool call handler applies this text
	 * to the arguments before the tool runs.
	 *
	 * Keyed by `call_id`, so the text does not have to ride on a prompt's answer:
	 * a call the gate lets through without prompting (`allow_session` for the tool
	 * already, or a judged class) has no prompt to answer, and a diff view still
	 * has to be able to hand over the text. `acceptContent()` is that path;
	 * `answer()` writes the same map.
	 *
	 * Each entry also remembers the left side of the diff the user was looking
	 * at, when the editor sent it: the text the accepted change was checked
	 * against. The file on disk has to still hold that text when the call runs,
	 * or the accepted text would be laid over a version nobody saw.
	 */
	private readonly acceptedContent = new Map<string, AcceptedText>();
	private nextRequestId = 1;
	private readonly allocateRequestId: () => number;

	constructor(allocateRequestId = () => this.nextRequestId++) {
		this.allocateRequestId = allocateRequestId;
	}

	get pending(): { requestId: number; info: PermissionCallInfo; explaining: boolean } | undefined {
		const entry = this.active;
		return entry
			? { requestId: entry.requestId, info: entry.info, explaining: entry.explanationGranted === true }
			: undefined;
	}

	subscribe(listener: (event: PermissionBrokerEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Prompter used by the gate when no interactive UI exists (webui sessions).
	 *
	 * Queues the card and resolves with whatever answer settles it, `"explain"`
	 * included: that answer keeps the entry active, so the gate pauses the call
	 * and the card's real answer arrives through `explanationPrompter`.
	 */
	readonly prompter: PermissionPrompter = (info, signal) => {
		if (signal?.aborted) return Promise.resolve(undefined);
		return new Promise((resolve) => {
			const entry: BrokerEntry = {
				requestId: this.allocateRequestId(),
				info,
				signal,
				resolve,
				resolveChoice: () => {},
				drop: () => {
					if (this.active === entry) this.active = undefined;
					else this.queue = this.queue.filter((queued) => queued !== entry);
					this.settle(entry, undefined);
					this.pump();
				},
			};
			this.queue.push(entry);
			signal?.addEventListener("abort", entry.drop, { once: true });
			this.pump();
		});
	};

	/**
	 * Prompter behind the gate's `explain()`: resolves with the card's next
	 * answer, which may be another "explain". The entry stays active across the
	 * explanation turn, so the card keeps waiting for its real answer, and that
	 * answer lands here.
	 */
	readonly explanationPrompter: PermissionExplanationPrompter = (info) => {
		const answer = this.explanationAnswers.get(info);
		this.explanationAnswers.delete(info);
		return answer ?? Promise.resolve(undefined);
	};

	private pump(): void {
		if (this.active || this.queue.length === 0) return;
		this.active = this.queue.shift();
		if (!this.active) return;
		this.emit({ type: "prompt", requestId: this.active.requestId, info: this.active.info });
	}

	/**
	 * Answer the outstanding prompt. Returns false when nothing matches.
	 *
	 * `"explain"` does not settle the prompt: it hands `"explain"` to the gate,
	 * which pauses the call on it, and emits `explain` so the listener can put
	 * the card into its explained state. The entry stays active for the real
	 * answer.
	 */
	answer(requestId: number, decision: PermissionPromptAnswer, acceptedContent?: string | AcceptedText): boolean {
		const active = this.active;
		if (!active || active.requestId !== requestId) return false;
		// An empty string is a text, not the absence of one: the user emptying the
		// right-hand side of a diff accepts an empty file. The extension only sends
		// the field when it differs from what the model proposed.
		//
		// Not gated on the decision: a rejection carries corrections too. The user
		// fixed the text in the diff and then declined the call, and the text is the
		// one thing they wrote — dropping it because the call was refused loses work
		// no later step repeats. The call is still refused, so the text is never
		// applied to it; it is only handed back under the call's id like any other
		// accepted text.
		if (acceptedContent !== undefined) {
			this.acceptedContent.set(
				active.info.callId,
				typeof acceptedContent === "string" ? { content: acceptedContent } : acceptedContent,
			);
		}
		if (decision === "explain") {
			// One explanation per prompt: asking twice would stack two turns on the
			// same blocked call.
			if (active.explanationGranted) return false;
			active.explanationGranted = true;
			// Record the second wait before emitting. The answer can arrive before the
			// gate resumes, and another request may reuse the provider's tool call ID.
			const answer = Promise.withResolvers<PermissionDecision | undefined>();
			this.explanationAnswers.set(active.info, answer.promise);
			active.resolveChoice = answer.resolve;
			// The gate first receives "explain" and then takes the exact request's answer.
			const pending = active.resolve;
			active.resolve = () => {};
			this.emit({ type: "explain", requestId, info: active.info });
			pending(decision);
			return true;
		}
		this.active = undefined;
		this.settle(active, decision);
		this.pump();
		return true;
	}

	/**
	 * Record the text the user accepted for one call, with no prompt involved.
	 *
	 * The gate does not always ask: `allow_session` on the tool, or a verdict the
	 * model gave for the class, lets the next call through without a card. An
	 * editor that opened the change from the card of an earlier call still lets the
	 * user correct it, and the text has to reach the call it was written against
	 * even though there is no prompt whose answer could carry it.
	 */
	acceptContent(callId: string, content: string, shown?: string): void {
		this.acceptedContent.set(callId, shown === undefined ? { content } : { content, shown });
	}

	/**
	 * The text the user accepted for one call, consumed by the first reader: the
	 * call that asked for it is the only one it can apply to, and a second read
	 * would find nothing.
	 */
	takeAcceptedContent(callId: string): AcceptedText | undefined {
		const accepted = this.acceptedContent.get(callId);
		if (accepted === undefined) return undefined;
		this.acceptedContent.delete(callId);
		return accepted;
	}

	/** Drop every pending prompt (session shutdown, abort); resolves them as dismissed. */
	cancelAll(): void {
		const all = this.active ? [this.active, ...this.queue] : [...this.queue];
		this.active = undefined;
		this.queue = [];
		this.acceptedContent.clear();
		for (const entry of all) this.settle(entry, undefined);
	}

	private settle(entry: BrokerEntry, decision: PermissionDecision | undefined): void {
		entry.signal?.removeEventListener("abort", entry.drop);
		this.emit({ type: "resolved", requestId: entry.requestId, decision });
		entry.resolve(decision);
		entry.resolveChoice(decision);
	}

	private emit(event: PermissionBrokerEvent): void {
		for (const listener of this.listeners) listener(event);
	}
}
