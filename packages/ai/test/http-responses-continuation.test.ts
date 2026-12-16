import { afterEach, describe, expect, it, vi } from "vitest";
import {
	backOffHttpResponsesContinuation,
	clearHttpResponsesContinuation,
	getHttpResponsesWindowId,
	httpResponsesContinuationDelta,
	isPreviousResponseNotFoundError,
	prepareHttpResponsesContinuation,
	setHttpResponsesContinuation,
	withoutPreviousResponseId,
} from "../src/api/http-responses-continuation.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";

const request = {
	api: "openai-responses",
	url: "https://api.openai.com/v1/responses",
	model: "gpt-5.4",
	headers: new Headers({ authorization: "Bearer sk-1" }),
	sessionId: "s1",
	windowId: "s1:0",
};

const body = {
	model: "gpt-5.4",
	input: [{ role: "user", content: "hi" }],
	store: false,
	stream: true,
};
const responseItems = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] }];

function prepareScope(overrides: Partial<typeof request> = {}) {
	const scope = prepareHttpResponsesContinuation({ ...request, ...overrides });
	if (!scope) throw new Error("Expected a continuation scope");
	return scope;
}

afterEach(() => {
	cleanupSessionResources();
	vi.useRealTimers();
});

describe("http responses continuation", () => {
	it("returns a delta when the prefix and all other fields match", () => {
		const scope = prepareScope();
		setHttpResponsesContinuation(scope, "resp_1", body, responseItems);
		const next = {
			...body,
			input: [...body.input, ...responseItems, { role: "user", content: "next" }],
		};
		expect(httpResponsesContinuationDelta(scope, next)).toEqual({
			previousResponseId: "resp_1",
			input: [{ role: "user", content: "next" }],
		});
	});

	it("rejects a different credential, model, URL or session", () => {
		const scope = prepareScope();
		setHttpResponsesContinuation(scope, "resp_1", body, responseItems);
		const next = {
			...body,
			input: [...body.input, ...responseItems, { role: "user", content: "next" }],
		};
		for (const overrides of [
			{ headers: new Headers({ authorization: "Bearer sk-2" }) },
			{ model: "gpt-5.5" },
			{ url: "https://proxy.example/v1/responses" },
			{ sessionId: "s2" },
		]) {
			expect(httpResponsesContinuationDelta(prepareScope(overrides), next)).toBeUndefined();
		}
		expect(httpResponsesContinuationDelta(scope, next)?.previousResponseId).toBe("resp_1");
	});

	it("releases the old checkpoint on a window change and discards its in-flight writes", () => {
		const previous = prepareScope();
		const next = { ...body, input: [...body.input, ...responseItems, { role: "user", content: "next" }] };
		setHttpResponsesContinuation(previous, "resp_old", body, responseItems);
		const current = prepareScope({ windowId: "s1:1" });
		expect(httpResponsesContinuationDelta(previous, next)).toBeUndefined();
		expect(httpResponsesContinuationDelta(current, next)).toBeUndefined();

		setHttpResponsesContinuation(current, "resp_new", body, responseItems);
		setHttpResponsesContinuation(previous, "resp_late", body, responseItems);
		expect(httpResponsesContinuationDelta(previous, next)).toBeUndefined();
		expect(httpResponsesContinuationDelta(current, next)?.previousResponseId).toBe("resp_new");
		expect(httpResponsesContinuationDelta(prepareScope(), next)).toBeUndefined();
	});

	it("backs off the same route across windows and accepts fresh checkpoints after cooldown", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		const scope = prepareScope();
		setHttpResponsesContinuation(scope, "resp_1", body, responseItems);
		backOffHttpResponsesContinuation(scope, "resp_1");
		setHttpResponsesContinuation(scope, "resp_replay", body, responseItems);

		vi.setSystemTime(start + 299_999);
		const continued = { ...request, windowId: "s1:1" };
		expect(prepareHttpResponsesContinuation(continued)).toBeUndefined();
		expect(
			prepareHttpResponsesContinuation({ ...continued, headers: new Headers({ authorization: "Bearer sk-2" }) }),
		).toBeDefined();

		vi.setSystemTime(start + 300_000);
		const refreshed = prepareScope({ windowId: continued.windowId });
		const next = { ...body, input: [...body.input, ...responseItems, { role: "user", content: "next" }] };
		expect(httpResponsesContinuationDelta(refreshed, next)).toBeUndefined();
		setHttpResponsesContinuation(refreshed, "resp_fresh", body, responseItems);
		expect(httpResponsesContinuationDelta(refreshed, next)?.previousResponseId).toBe("resp_fresh");
	});

	it("rejects a changed non-input field and a changed prefix", () => {
		const scope = prepareScope();
		setHttpResponsesContinuation(scope, "resp_1", body, responseItems);
		const prefix = [...body.input, ...responseItems];
		expect(
			httpResponsesContinuationDelta(scope, {
				...body,
				temperature: 0.5,
				input: [...prefix, { role: "user", content: "next" }],
			}),
		).toBeUndefined();
		expect(
			httpResponsesContinuationDelta(scope, {
				...body,
				input: [body.input[0], { type: "message", role: "assistant" }, { role: "user", content: "next" }],
			}),
		).toBeUndefined();
	});

	it("rejects an equal-length input and clears state", () => {
		const scope = prepareScope();
		setHttpResponsesContinuation(scope, "resp_1", body, responseItems);
		expect(httpResponsesContinuationDelta(scope, body)).toBeUndefined();
		clearHttpResponsesContinuation(scope);
		expect(httpResponsesContinuationDelta(scope, body)).toBeUndefined();
	});

	it("reads the window id from request metadata", () => {
		expect(getHttpResponsesWindowId({ "nanopi.requestIdentity": { windowId: "s1:2" } })).toBe("s1:2");
		expect(getHttpResponsesWindowId({})).toBe("");
	});

	it("strips previous_response_id from baselines and comparisons", () => {
		const scope = prepareScope();
		const full = { ...body, previous_response_id: "resp_stale" };
		expect(withoutPreviousResponseId(full)).toEqual(body);
		setHttpResponsesContinuation(scope, "resp_1", full, responseItems);
		const next = {
			...body,
			previous_response_id: "resp_stale",
			input: [...body.input, ...responseItems, { role: "user", content: "next" }],
		};
		expect(httpResponsesContinuationDelta(scope, next)).toEqual({
			previousResponseId: "resp_1",
			input: [{ role: "user", content: "next" }],
		});
	});

	it("recognizes a previous-response-not-found error", () => {
		expect(isPreviousResponseNotFoundError({ status: 404, message: "previous_response_not_found: resp_1" })).toBe(
			true,
		);
		expect(isPreviousResponseNotFoundError({ status: 400, message: "previous_response_not_found" })).toBe(true);
		expect(isPreviousResponseNotFoundError({ status: 404, message: "not found" })).toBe(false);
		expect(isPreviousResponseNotFoundError({ status: 500, message: "previous_response_not_found" })).toBe(false);
	});
});
