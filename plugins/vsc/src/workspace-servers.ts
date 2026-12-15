import type { WebuiServer } from "./supervisor.ts";

// One `nanopi webui` child per workspace folder, shared by the webview panel and
// inline completion. Each consumer registers as an owner and releases when it no
// longer needs the server; the child stops when the last owner is gone, so
// closing the panel still tears the process group down.
//
// Completion is an idle owner: it registers with `idleMs` and lets the server go
// after a quiet period, so an editor that is not being typed in does not pin a
// CLI child for the window's lifetime.

interface Entry {
	owners: Set<string>;
	pending?: Promise<WebuiServer | undefined>;
	server?: WebuiServer;
}

export interface AcquireOptions {
	/** Release this owner after it has been idle this long. */
	idleMs?: number;
}

export class WorkspaceServers {
	readonly #entries = new Map<string, Entry>();
	readonly #idleTimers = new Map<string, NodeJS.Timeout>();
	readonly #start: (cwd: string) => Promise<WebuiServer>;

	constructor(start: (cwd: string) => Promise<WebuiServer>) {
		this.#start = start;
	}

	/** The server for `cwd`, started on first use. Undefined when the start failed. */
	async acquire(cwd: string, owner: string, options: AcquireOptions = {}): Promise<WebuiServer | undefined> {
		let entry = this.#entries.get(cwd);
		if (!entry) {
			entry = { owners: new Set() };
			this.#entries.set(cwd, entry);
		}
		entry.owners.add(owner);
		this.#touchIdle(cwd, owner, options.idleMs);
		if (entry.server) return entry.server;
		entry.pending ??= this.#start(cwd).then(
			(server) => {
				if (this.#entries.get(cwd) !== entry) {
					void server.stop();
					return undefined;
				}
				entry.server = server;
				return server;
			},
			() => undefined,
		);
		const server = await entry.pending;
		if (server === undefined && this.#entries.get(cwd) === entry && entry.owners.size === 1) {
			this.#entries.delete(cwd);
		}
		return server;
	}

	#touchIdle(cwd: string, owner: string, idleMs: number | undefined): void {
		const key = `${cwd}\0${owner}`;
		const previous = this.#idleTimers.get(key);
		if (previous !== undefined) clearTimeout(previous);
		if (idleMs === undefined) {
			this.#idleTimers.delete(key);
			return;
		}
		const timer = setTimeout(() => {
			this.#idleTimers.delete(key);
			void this.release(cwd, owner);
		}, idleMs);
		timer.unref?.();
		this.#idleTimers.set(key, timer);
	}

	/** Drop one owner; stops the child once no owner is left. */
	async release(cwd: string, owner: string): Promise<void> {
		const key = `${cwd}\0${owner}`;
		const timer = this.#idleTimers.get(key);
		if (timer !== undefined) clearTimeout(timer);
		this.#idleTimers.delete(key);
		const entry = this.#entries.get(cwd);
		if (!entry) return;
		entry.owners.delete(owner);
		if (entry.owners.size > 0) return;
		this.#entries.delete(cwd);
		const server = await entry.pending?.catch(() => undefined);
		await (entry.server ?? server)?.stop();
	}

	/** Stop every child. */
	async stopAll(): Promise<void> {
		for (const timer of this.#idleTimers.values()) clearTimeout(timer);
		this.#idleTimers.clear();
		for (const cwd of [...this.#entries.keys()]) {
			const entry = this.#entries.get(cwd);
			if (!entry) continue;
			this.#entries.delete(cwd);
			const server = await entry.pending?.catch(() => undefined);
			await (entry.server ?? server)?.stop();
		}
	}
}
