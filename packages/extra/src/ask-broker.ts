/**
 * Structured-input broker: the ask-lite questionnaire, surfaced to the webui.
 *
 * The tool renders itself with `ctx.ui.custom()` in the TUI, which the webui
 * (a headless session, no dialog-capable UI) cannot do — so in a webui session
 * every ask_user_question call used to fail with "UI not available". The webui
 * already ships a card for exactly this payload (the webui UserInputCard,
 * fed by `user_input_request` SSE and answered at `/chat/user-input`); only the
 * daemon-side half was missing.
 *
 * Same shape as PermissionBroker: one outstanding request, answers matched by
 * request id, session shutdown drops the queue.
 */

/** One question, in the webui's wire shape (see UserInputQuestion in api.ts). */
export interface AskBrokerQuestion {
	header: string;
	question: string;
	mode: "single" | "multiple" | "text";
	options: Array<{ label: string; description?: string }>;
	custom?: boolean;
}

/** One answer body, in the webui's wire shape (see UserInputResponseBody). */
export interface AskBrokerAnswer {
	declined: boolean;
	selected: string[];
	text: string | null;
}

/** `responses` for a batch request, or a single flat answer. */
export type AskBrokerResolution =
	| { type: "single"; answer: AskBrokerAnswer }
	| { type: "batch"; answers: AskBrokerAnswer[] };

export type AskBrokerEvent =
	| { type: "prompt"; requestId: number; questions: AskBrokerQuestion[] }
	| { type: "resolved"; requestId: number };

interface BrokerEntry {
	requestId: number;
	questions: AskBrokerQuestion[];
	resolve: (resolution: AskBrokerResolution | undefined) => void;
	/** Removes the abort listener once the entry settles, so a long session keeps no handlers. */
	cleanup?: () => void;
}

export class AskBroker {
	private nextRequestId = 1;
	private queue: BrokerEntry[] = [];
	private active: BrokerEntry | undefined;
	private readonly listeners = new Set<(event: AskBrokerEvent) => void>();

	subscribe(listener: (event: AskBrokerEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Ask the webui and wait. Resolves undefined when the request is dropped
	 * (session shutdown, `signal`, or an answer with a `declined` payload).
	 *
	 * `signal` is what keeps a session with no webui attached from hanging: nothing
	 * subscribes, the prompt is emitted into the void, and before the signal arrived
	 * the promise never settled, not even on abort. A prompt nobody can show is not a
	 * question, so an already-aborted signal never enqueues at all.
	 */
	ask(questions: AskBrokerQuestion[], options?: { signal?: AbortSignal }): Promise<AskBrokerResolution | undefined> {
		if (questions.length === 0) return Promise.resolve(undefined);
		const signal = options?.signal;
		if (signal?.aborted) return Promise.resolve(undefined);
		return new Promise((resolve) => {
			const entry: BrokerEntry = { requestId: this.nextRequestId++, questions, resolve };
			if (signal) {
				const onAbort = () => this.cancel(entry.requestId);
				signal.addEventListener("abort", onAbort, { once: true });
				entry.cleanup = () => signal.removeEventListener("abort", onAbort);
			}
			this.queue.push(entry);
			this.pump();
		});
	}

	/** Drop one pending request by id. The waiter resolves undefined, as for a shutdown. */
	cancel(requestId: number): boolean {
		const queued = this.queue.findIndex((entry) => entry.requestId === requestId);
		if (queued !== -1) {
			const [entry] = this.queue.splice(queued, 1);
			if (!entry) return false;
			entry.cleanup?.();
			entry.resolve(undefined);
			return true;
		}
		const active = this.active;
		if (!active || active.requestId !== requestId) return false;
		this.active = undefined;
		active.cleanup?.();
		this.emit({ type: "resolved", requestId });
		active.resolve(undefined);
		this.pump();
		return true;
	}

	private pump(): void {
		if (this.active) return;
		this.active = this.queue.shift();
		if (!this.active) return;
		this.emit({ type: "prompt", requestId: this.active.requestId, questions: this.active.questions });
	}

	/** Answer the outstanding request. Returns false when the id does not match. */
	answer(requestId: number, resolution: AskBrokerResolution): boolean {
		const active = this.active;
		if (!active || active.requestId !== requestId) return false;
		this.active = undefined;
		active.cleanup?.();
		this.emit({ type: "resolved", requestId });
		active.resolve(resolution);
		this.pump();
		return true;
	}

	/** Drop every pending request (session shutdown, abort). */
	cancelAll(): void {
		const all = this.active ? [this.active, ...this.queue] : [...this.queue];
		this.active = undefined;
		this.queue = [];
		for (const entry of all) {
			entry.cleanup?.();
			this.emit({ type: "resolved", requestId: entry.requestId });
			entry.resolve(undefined);
		}
	}

	private emit(event: AskBrokerEvent): void {
		for (const listener of this.listeners) listener(event);
	}
}
