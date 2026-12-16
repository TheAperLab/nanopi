import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";

// The channel an embedded shell gives the CLI child it started: the editor's
// state is readable from the child at a loopback URL whose token is in that
// child's environment. Nothing is written to disk and no other local process
// has the token, so there is no lock directory to clean up after a crash and no
// "which window does this port belong to" question.
//
// The shell starts a listener before it spawns the child, passes the endpoint
// in the child's env, and closes the listener when its last child exits.

/** The env variable a shell puts its channel URL in for the CLI child. */
export const IDE_ENDPOINT_ENV = "NANOPI_IDE_ENDPOINT";

/** What the shell serves for one editor window. */
export interface IdeChannelSnapshot {
	/** Workspace-relative paths of the open text files, active file first. */
	files: string[];
	active?: string;
}

/** Produces the current snapshot on each request: the editor's state is not cached. */
export type IdeSnapshotProvider = () => Promise<IdeChannelSnapshot> | IdeChannelSnapshot;

export interface IdeChannel {
	/** `http://127.0.0.1:<port>/?token=<uuid>` — set as `NANOPI_IDE_ENDPOINT` on the child. */
	readonly endpoint: string;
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

/**
 * Start the loopback listener a CLI child reads its editor state from.
 *
 * One listener per shell, one child: the token in the endpoint is created here
 * and never reused, so a stale URL from an earlier child opens nothing.
 */
export async function startIdeChannel(options: StartIdeChannelOptions): Promise<IdeChannel> {
	const token = randomUUID();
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
				const snapshot = typeof options.snapshot === "function" ? await options.snapshot() : options.snapshot;
				res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
				res.end(JSON.stringify(snapshot));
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
	return {
		endpoint: `http://127.0.0.1:${port}/?token=${token}`,
		close: () => closeServer(server),
	};
}

/** Stop accepting new requests and drop the connections that are idle. */
function closeServer(server: Server): Promise<void> {
	return new Promise<void>((resolve) => {
		server.close(() => resolve());
		server.closeIdleConnections();
	});
}
