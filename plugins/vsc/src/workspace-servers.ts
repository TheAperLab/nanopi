import type { WebuiServer } from "./supervisor.ts";

// One `nanopi webui` child per workspace folder, shared by the webview panel and
// inline completion. Each consumer registers as an owner and releases when it no
// longer needs the server; the child stops when the last owner is gone, so
// closing the panel tears the process group down once completion has not claimed
// it. The completion provider only claims a server on its first request, so a
// window whose editor is never completed in never spawns a CLI child.

interface Entry {
	owners: Set<string>;
	pending?: Promise<WebuiServer | undefined>;
	server?: WebuiServer;
}

export class WorkspaceServers {
	readonly #entries = new Map<string, Entry>();
	readonly #start: (cwd: string) => Promise<WebuiServer>;
	readonly #onExit: ((cwd: string, server: WebuiServer) => void) | undefined;

	constructor(start: (cwd: string) => Promise<WebuiServer>, onExit?: (cwd: string, server: WebuiServer) => void) {
		this.#start = start;
		this.#onExit = onExit;
	}

	/** The server for `cwd`, started on first use. Undefined when the start failed. */
	async acquire(cwd: string, owner: string): Promise<WebuiServer | undefined> {
		let entry = this.#entries.get(cwd);
		if (entry?.server?.running === false) entry = undefined;
		if (!entry) {
			entry = { owners: new Set() };
			this.#entries.set(cwd, entry);
		}
		entry.owners.add(owner);
		if (entry.server) return entry.server;
		if (!entry.pending) {
			entry.pending = this.#start(cwd).then(
				(server) => {
					if (this.#entries.get(cwd) !== entry) {
						void server.stop();
						return undefined;
					}
					if (!server.running) return undefined;
					entry.server = server;
					void server.exited.then(() => {
						if (this.#entries.get(cwd) !== entry) return;
						this.#entries.delete(cwd);
						this.#onExit?.(cwd, server);
					});
					return server;
				},
				() => undefined,
			);
		}
		const server = await entry.pending;
		if (server === undefined) {
			entry.owners.delete(owner);
			if (entry.owners.size === 0 && this.#entries.get(cwd) === entry) this.#entries.delete(cwd);
		}
		return server;
	}

	/**
	 * The running server for `cwd`, without claiming it or starting one. The
	 * panel's diff view reads the URL off it: opening a diff is a click on an
	 * existing card, not a reason to start a CLI child.
	 */
	peek(cwd: string): WebuiServer | undefined {
		const server = this.#entries.get(cwd)?.server;
		return server?.running ? server : undefined;
	}

	/** Drop one owner; stops the child once no owner is left. */
	async release(cwd: string, owner: string): Promise<void> {
		const entry = this.#entries.get(cwd);
		if (!entry?.owners.delete(owner)) return;
		if (entry.owners.size > 0) return;
		this.#entries.delete(cwd);
		const server = await entry.pending?.catch(() => undefined);
		await (entry.server ?? server)?.stop();
	}

	/** Stop every child. */
	async stopAll(): Promise<void> {
		for (const cwd of [...this.#entries.keys()]) {
			const entry = this.#entries.get(cwd);
			if (!entry) continue;
			this.#entries.delete(cwd);
			const server = await entry.pending?.catch(() => undefined);
			await (entry.server ?? server)?.stop();
		}
	}
}
