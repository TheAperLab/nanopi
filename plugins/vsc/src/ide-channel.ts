import { randomUUID } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";

// The channel an embedded shell gives the CLI: the editor's state is readable
// from a loopback URL whose token is in the environment. Nothing is written to
// disk and no other local process has the token, so there is no lock directory
// to clean up after a crash and no "which window does this port belong to"
// question.
//
// Two ways to read it. `GET /ide/context` answers the snapshot at the moment of
// the request, which is what a session started by hand can do. `GET
// /ide/context/events` keeps the answer open and pushes a new snapshot whenever
// the editor changes, coalesced: a session that holds the stream sees the
// user's tab and caret without asking, and the snapshot is still computed by
// the editor, never stored.

/** The env variable a shell puts its channel URL in for the CLI. */
export const IDE_ENDPOINT_ENV = "NANOPI_IDE_ENDPOINT";

/** What the shell serves for one editor window. */
export interface IdeChannelSnapshot {
	/** Workspace-relative paths of the open text files, active file first. */
	files: string[];
	active?: string;
	/** Caret and selection of the active editor, when it has one. */
	cursor?: {
		position: { line: number; character: number };
		selection?: {
			start: { line: number; character: number };
			end: { line: number; character: number };
			text: string;
			truncated: boolean;
		};
	};
}

/** Produces the current snapshot on each request: the editor's state is not cached. */
export type IdeSnapshotProvider = () => Promise<IdeChannelSnapshot> | IdeChannelSnapshot;

export interface IdeChannel {
	/** `http://127.0.0.1:<port>/?token=<uuid>` — set as `NANOPI_IDE_ENDPOINT` on the child. */
	readonly endpoint: string;
	/** Port of the loopback listener, for a caller that needs the bare origin. */
	readonly port: number;
	/**
	 * Tell the subscribers the editor changed: each open `GET
	 * /ide/context/events` stream gets the snapshot their next read computes. The
	 * snapshot is not cached here — the store would be the thing that goes stale.
	 */
	notify(): void;
	close(): Promise<void>;
}

export interface StartIdeChannelOptions {
	/**
	 * The editor state, resolved per request; a throw is a 500 and never taken as
	 * "no editor". A snapshot object is accepted for the case where the state
	 * does not change (a test, or a caller that has one fixed list).
	 */
	snapshot: IdeSnapshotProvider | IdeChannelSnapshot;
	/** Test hook: pick a fixed port. Default is an OS-assigned one. */
	port?: number;
}

interface Subscriber {
	blocked: boolean;
	pending?: string;
}

function sendSnapshot(response: ServerResponse, subscriber: Subscriber, frame: string): void {
	if (subscriber.blocked) {
		subscriber.pending = frame;
		return;
	}
	subscriber.blocked = !response.write(frame);
}

/**
 * Start the loopback listener a CLI client reads its editor state from.
 *
 * One listener per workspace folder, one token: the token is created here and
 * never reused, so a stale URL from an earlier window opens nothing.
 */
export async function startIdeChannel(options: StartIdeChannelOptions): Promise<IdeChannel> {
	const token = randomUUID();
	const subscribers = new Map<ServerResponse, Subscriber>();
	const read = async (): Promise<IdeChannelSnapshot> =>
		typeof options.snapshot === "function" ? await options.snapshot() : options.snapshot;
	const server = createServer(async (req, res) => {
		try {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			// Token first: an unauthenticated request learns nothing, not even which
			// routes exist. The comparison is the whole query string, so a prefix of a
			// valid token is refused.
			if (url.searchParams.get("token") !== token) {
				res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ error: "not found" }));
				return;
			}
			if (url.pathname === "/ide/context" && req.method === "GET") {
				// Read before writing the status line: a snapshot that throws is the 500
				// below, not a half-sent 200.
				const snapshot = await read();
				res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify(snapshot));
				return;
			}
			if (url.pathname === "/ide/context/events" && req.method === "GET") {
				// The first event is the snapshot the subscription starts from, so a
				// subscriber never has to pull first to have a state to show. Read first
				// for the same reason as the pull above.
				const snapshot = await read();
				res.writeHead(200, {
					"content-type": "text/event-stream; charset=utf-8",
					"cache-control": "no-store",
					connection: "keep-alive",
				});
				const subscriber: Subscriber = { blocked: false };
				subscribers.set(res, subscriber);
				res.on("close", () => subscribers.delete(res));
				res.on("drain", () => {
					subscriber.blocked = false;
					const pending = subscriber.pending;
					if (pending === undefined) return;
					subscriber.pending = undefined;
					sendSnapshot(res, subscriber, pending);
				});
				sendSnapshot(res, subscriber, `data: ${JSON.stringify(snapshot)}\n\n`);
				return;
			}
			res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ error: "not found" }));
		} catch (error) {
			res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
		}
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	let notifying = false;
	let dirty = false;
	async function notifySubscribers(): Promise<void> {
		notifying = true;
		try {
			while (dirty && subscribers.size > 0) {
				dirty = false;
				const snapshot = await read().catch(() => undefined);
				if (!snapshot) continue;
				const frame = `data: ${JSON.stringify(snapshot)}\n\n`;
				for (const [response, subscriber] of subscribers) sendSnapshot(response, subscriber, frame);
			}
		} finally {
			notifying = false;
		}
	}
	return {
		endpoint: `http://127.0.0.1:${port}/?token=${token}`,
		port,
		notify: () => {
			dirty = true;
			if (!notifying) void notifySubscribers();
		},
		close: () => closeServer(server, subscribers),
	};
}

/** Stop accepting new requests and drop the connections that are idle. */
function closeServer(server: Server, subscribers: Map<ServerResponse, Subscriber>): Promise<void> {
	for (const [response, subscriber] of subscribers) {
		if (subscriber.blocked) response.destroy();
		else response.end();
	}
	subscribers.clear();
	return new Promise<void>((resolve) => {
		server.close(() => resolve());
		server.closeIdleConnections();
	});
}
