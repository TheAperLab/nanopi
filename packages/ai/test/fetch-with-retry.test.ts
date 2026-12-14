import { describe, expect, it, vi } from "vitest";
import { type FetchRetryOptions, fetchJsonWithRetry, isTransientFetchError } from "../scripts/fetch-with-retry.ts";

function connectTimeout(): Error {
	return new Error("fetch failed", {
		cause: { code: "UND_ERR_CONNECT_TIMEOUT" },
	});
}

function jsonResponse(payload: unknown): Response {
	return new Response(JSON.stringify(payload), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

const noDelay: FetchRetryOptions["delayMs"] = () => 0;

describe("fetchJsonWithRetry", () => {
	it("retries a transient connect timeout and returns the successful response", async () => {
		const fetchImpl = vi
			.fn<typeof fetch>()
			.mockRejectedValueOnce(connectTimeout())
			.mockResolvedValueOnce(jsonResponse({ data: [{ id: "model-a" }] }));
		const onRetry = vi.fn();

		const result = await fetchJsonWithRetry<{ data: { id: string }[] }>("https://example.test/models", {
			fetchImpl,
			delayMs: noDelay,
			onRetry,
		});

		expect(result.data[0].id).toBe("model-a");
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(onRetry).toHaveBeenCalledTimes(1);
	});

	it("does not retry a non-transient error", async () => {
		const failure = new Error("schema validation failed");
		const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(failure);

		await expect(fetchJsonWithRetry("https://example.test/models", { fetchImpl, delayMs: noDelay })).rejects.toBe(
			failure,
		);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it("throws after exhausting attempts on a persistent transient failure", async () => {
		const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(connectTimeout());

		await expect(
			fetchJsonWithRetry("https://example.test/models", { fetchImpl, attempts: 3, delayMs: noDelay }),
		).rejects.toThrow("fetch failed");
		expect(fetchImpl).toHaveBeenCalledTimes(3);
	});

	it("retries an HTTP error status like any other transient failure", async () => {
		const fetchImpl = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
			.mockResolvedValueOnce(jsonResponse({ ok: true }));

		const result = await fetchJsonWithRetry<{ ok: boolean }>("https://example.test/models", {
			fetchImpl,
			delayMs: noDelay,
		});

		expect(result.ok).toBe(true);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});
});

describe("isTransientFetchError", () => {
	it("recognizes undici connect timeouts", () => {
		expect(isTransientFetchError(connectTimeout())).toBe(true);
	});

	it("rejects ordinary errors", () => {
		expect(isTransientFetchError(new Error("boom"))).toBe(false);
	});
});
