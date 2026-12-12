import { describe, expect, it } from "vitest";
import {
	buildHttpResponsesContinuationScope,
	clearHttpResponsesContinuation,
	getHttpResponsesWindowId,
	httpResponsesContinuationDelta,
	isPreviousResponseNotFoundError,
	setHttpResponsesContinuation,
	withoutPreviousResponseId,
} from "../src/api/http-responses-continuation.ts";

const scope = buildHttpResponsesContinuationScope({
	api: "openai-responses",
	baseUrl: "https://api.openai.com/v1",
	model: "gpt-5.4",
	apiKey: "sk-1",
	sessionId: "s1",
	windowId: "s1:0",
});

const body = {
	model: "gpt-5.4",
	input: [{ role: "user", content: "hi" }],
	store: false,
	stream: true,
};
const responseItems = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] }];

describe("http responses continuation", () => {
	it("returns a delta when the prefix and all other fields match", () => {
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

	it("rejects a different window, credential, model or base URL", () => {
		setHttpResponsesContinuation(scope, "resp_1", body, responseItems);
		const next = {
			...body,
			input: [...body.input, ...responseItems, { role: "user", content: "next" }],
		};
		for (const changed of [
			{ ...scope, windowId: "s1:1" },
			{ ...scope, credential: "different" },
			{ ...scope, model: "gpt-5.5" },
			{ ...scope, baseUrl: "https://proxy.example/v1" },
			{ ...scope, sessionId: "s2" },
		]) {
			expect(httpResponsesContinuationDelta(changed, next)).toBeUndefined();
		}
	});

	it("rejects a changed non-input field and a changed prefix", () => {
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
