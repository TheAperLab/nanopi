/**
 * Fetch with a bounded number of retries for transient network failures.
 *
 * Model generation fetches several upstream catalogs. A single connect timeout
 * must not fail a `--strict` build: strict exists to catch catalog drift, not
 * to turn a transient blip into a broken build. Persistent failures still
 * reject, so strict mode keeps failing when an API is really down.
 *
 * The budget is sized to outlast an upstream outage, not one dropped packet.
 * CI #1106 lost a build to a Vercel AI Gateway outage of about two minutes:
 * the fetch failed in `pnpm run build`, failed again in `pnpm run check`, and
 * then succeeded in `test.mjs`. Three attempts covered 33s; eight attempts
 * spend up to 80s in 10s undici connect timeouts plus 127s of
 * 1s/2s/4s/8s/16s/32s/64s backoff, about 3.5 minutes.
 */

/** Attempts before a transient failure is reported; see the outage budget above. */
const DEFAULT_ATTEMPTS = 8;

export function isTransientFetchError(error: unknown): boolean {
	if (error instanceof UpstreamStatusError) {
		return error.status === 408 || error.status === 429 || error.status >= 500;
	}
	if (!(error instanceof Error) || error instanceof SyntaxError) return false;
	if (error.name === "AbortError" || error.name === "TimeoutError") return true;
	const cause = (error as Error & { cause?: { code?: string } }).cause;
	return (
		error.message.includes("fetch failed") ||
		cause?.code === "UND_ERR_CONNECT_TIMEOUT" ||
		cause?.code === "UND_ERR_SOCKET" ||
		cause?.code === "ECONNRESET" ||
		cause?.code === "ETIMEDOUT"
	);
}

/** An HTTP failure from an upstream catalog, carrying the status for retry classification. */
export class UpstreamStatusError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "UpstreamStatusError";
		this.status = status;
	}
}

export interface FetchRetryOptions {
	attempts?: number;
	/** Overridable so tests do not wait on real backoff delays. */
	delayMs?: (attempt: number) => number;
	/** Overridable so tests can inject a fetch without touching globalThis. */
	fetchImpl?: typeof fetch;
	onRetry?: (error: unknown, attempt: number, attempts: number, delay: number) => void;
}

export async function fetchJsonWithRetry<T>(url: string, options: FetchRetryOptions = {}): Promise<T> {
	const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
	const fetchImpl = options.fetchImpl ?? fetch;
	const delay = options.delayMs ?? ((attempt: number) => 1000 * 2 ** (attempt - 1));
	let lastError: unknown;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		try {
			const response = await fetchImpl(url);
			if (!response.ok) {
				// Free the connection before retrying, while preserving the HTTP error if cleanup fails.
				await response.body?.cancel().catch(() => {});
				throw new UpstreamStatusError(response.status, `Request to ${url} returned ${response.status}`);
			}
			return (await response.json()) as T;
		} catch (error) {
			lastError = error;
			if (attempt === attempts || !isTransientFetchError(error)) throw error;
			const wait = delay(attempt);
			options.onRetry?.(error, attempt, attempts, wait);
			if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
		}
	}
	throw lastError;
}
