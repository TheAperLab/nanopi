import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { AssistantMessage } from "../src/types.ts";
import {
	isRetryableAssistantError,
	isTerminalFinishReason,
	type RetryPolicy,
	retryAssistantCall,
	retryDelayMs,
} from "../src/utils/retry.ts";

const openAIExplicitRetryMessage =
	"An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID req_******** in your message.";
const bedrockExplicitRetryMessage =
	'{"message":"The system encountered an unexpected error during processing. Try your request again."}';
const nvidiaNIMResourceExhaustedMessage = "ResourceExhausted: Worker local total request limit reached (288/48)";
const bunFetchSocketClosedMessage =
	"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
const openAIResponsesEarlyEofMessage = "OpenAI Responses stream ended before a terminal response event";
const wrappedDnsLookupError =
	"The pending stream has been canceled (caused by: getaddrinfo ENOTFOUND bedrock-runtime.us-east-1.amazonaws.com)";
const azurePeakLoadError =
	"The system is currently experiencing high demand and cannot process your request. Your request exceeds the maximum usage size allowed during peak load. For improved capacity reliability, consider switching to Provisioned Throughput.";
const codexConnectionLimitError =
	"Codex error: Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue.";

describe("provider retry classification", () => {
	// Regression for #12124: the Codex WebSocket lifetime limit is recoverable on a fresh connection.
	it.each([codexConnectionLimitError, "Codex error: websocket_connection_limit_reached"])(
		"matches the Codex websocket connection lifetime limit: %s",
		(errorMessage) => {
			expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(true);
		},
	);

	it("does not match a generic connection limit", () => {
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "connection limit reached" }),
			),
		).toBe(false);
	});

	it("matches explicit provider retry guidance", () => {
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: openAIExplicitRetryMessage }),
			),
		).toBe(true);
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: bedrockExplicitRetryMessage }),
			),
		).toBe(true);
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: nvidiaNIMResourceExhaustedMessage }),
			),
		).toBe(true);
	});

	it("matches Bun fetch socket drop wording", () => {
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: bunFetchSocketClosedMessage }),
			),
		).toBe(true);
	});

	it("matches a stream that was cut short after the reply had begun", () => {
		// The wording says nothing about the transport, and it used to fall through
		// to "not retryable", so the user had to re-send by hand.
		for (const errorMessage of [
			"OpenAI Responses stream was cut short after the reply had begun",
			"Request ended prematurely",
		]) {
			expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(true);
		}
	});

	it("matches node-fetch and stream transport wording that names no cause", () => {
		// `request to ... failed, reason:` is node-fetch's generic wording; the Vertex
		// ADC token fetch surfaces it with an empty reason, so nothing else in the
		// message says the failure was transient.
		for (const errorMessage of [
			"request to https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/endpoints/e:generateContent failed, reason: ",
			"upstream_request_failed",
			"upstream request failed",
			"upstream_stream_read_error",
			"stream was interrupted",
			"http/2 stream failed",
			"HTTP2 stream failed",
			"upstream_error: upstream SSE stream failed",
		]) {
			expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(true);
		}
	});

	it("matches upstream request buffer exhaustion wording", () => {
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "Error: exceeded request buffer limit while retrying upstream",
				}),
			),
		).toBe(true);
	});

	it.each([
		wrappedDnsLookupError,
		"connect ENOTFOUND api.example.com",
		"EAI_AGAIN api.example.com",
		"getaddrinfo failed for api.example.com",
	])("matches DNS transport failure wording: %s", (errorMessage) => {
		expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(true);
	});

	it.each([
		// Regression for #10965 (provider unknown, no status code in the message).
		"The service is temporarily unavailable. Please retry later.",
		// Bedrock ServiceUnavailableException as formatted by formatBedrockError.
		"Service unavailable: The service is temporarily unavailable.",
	])("matches service unavailable wording: %s", (errorMessage) => {
		expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(true);
	});

	it("matches Bedrock throttling wording", () => {
		// ThrottlingException surfaces as "Throttling error: ..." from formatBedrockError.
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "Throttling error: Too many tokens" }),
			),
		).toBe(true);
	});

	it("retries a Google MALFORMED_RESPONSE stop and keeps other Google stops terminal", () => {
		// Native google-generative-ai and google-vertex report a malformed response this way.
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "Provider stopped with: MALFORMED_RESPONSE",
				}),
			),
		).toBe(true);
		for (const errorMessage of ["Provider stopped with: MALFORMED_FUNCTION_CALL", "Provider stopped with: SAFETY"]) {
			expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(false);
		}
	});

	it("matches gateway wording for a closed connection", () => {
		const errorMessage = '{"type":"error","error":{"type":"api_error","message":"Connection closed."}}';
		expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(true);
	});

	it.each([
		"read ECONNRESET",
		"connect ETIMEDOUT 140.82.113.3:443",
		"write EPIPE",
		"connect ECONNREFUSED 127.0.0.1:443",
		"ECONNABORTED",
		"Connection reset by peer",
	])("matches Node socket error codes: %s", (errorMessage) => {
		expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(true);
	});

	it.each(["Invalid value EXECONNRESET", "Unknown field ETIMEDOUTX", "Invalid key ERR_EPIPE_ID"])(
		"does not match socket error codes inside longer identifiers: %s",
		(errorMessage) => {
			expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(false);
		},
	);

	it.each(["The pending stream has been canceled", "The pending stream has been canceled (caused by: socket closed)"])(
		"matches HTTP/2 pending stream cancellation: %s",
		(errorMessage) => {
			// Regression for #10379.
			expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(true);
		},
	);

	it("matches OpenAI Responses streams that end before terminal events", () => {
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: openAIResponsesEarlyEofMessage }),
			),
		).toBe(true);
	});

	it("retries llama.cpp insufficient_system_resource finish reasons (#580)", () => {
		const message = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "Provider finish_reason: insufficient_system_resource",
		});
		expect(isRetryableAssistantError(message)).toBe(true);
	});

	it("retries EOS-only empty completions (#580)", () => {
		const message = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "Provider returned an empty completion (EOS-only)",
		});
		expect(isRetryableAssistantError(message)).toBe(true);
	});

	it("matches Azure peak-load capacity errors", () => {
		// Regression for #9669.
		expect(
			isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage: azurePeakLoadError })),
		).toBe(true);
	});

	it("matches HTTP status codes the provider reports verbatim", () => {
		// Regression for #431: formatProviderError now keeps the status on messages
		// that already carry the body, so a bare "429" is the common shape.
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "429: payload too large" }),
			),
		).toBe(true);
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" }),
			),
		).toBe(true);
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "retry_after=429ms" }),
			),
		).toBe(true);
	});

	it("does not read a status code out of a longer number", () => {
		// Regression for #431: "500" used to match as a substring, so these were retried.
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: '{"error":{"code":"1308"}}' }),
			),
		).toBe(false);
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "request 1500 failed for repo_2500" }),
			),
		).toBe(false);
	});

	it("keeps provider limit errors non-retryable", () => {
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 quota exceeded" }),
			),
		).toBe(false);
	});

	it("keeps the ChatGPT subscription usage limit non-retryable", () => {
		const errorMessage =
			'OpenAI API error (429): {"code":"subscription_sharing_usage_limit_exceeded","message":"Usage limit reached."}';
		expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(false);
	});

	it.each([
		"subscription_sharing_usage_unavailable: Usage cannot be checked.",
		"subscription_sharing_user_unavailable: User cannot be loaded.",
	])("retries temporary ChatGPT subscription errors: %s", (errorMessage) => {
		expect(isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage }))).toBe(true);
	});

	it("classifies assistant error messages", () => {
		expect(
			isRetryableAssistantError(fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" })),
		).toBe(true);
		// Regression for #9627.
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "520 status code (no body)" }),
			),
		).toBe(true);
		expect(
			isRetryableAssistantError(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "524 status code (no body)" }),
			),
		).toBe(true);
		expect(isRetryableAssistantError(fauxAssistantMessage("not an error"))).toBe(false);
	});

	it.each([
		// OpenAI Chat Completions and Responses map these to `stopReason: "error"`.
		["content_filter", "Provider finish_reason: content_filter"],
		["incomplete.content_filter", "Response incomplete: content_filter"],
		["malformed_function_call", "Provider finish_reason: malformed_function_call"],
		["max_time_limit", "Response incomplete: max_time_limit"],
		// Anthropic refusals and safety-flagged turns.
		["refusal", "The model refused to complete the request"],
		["sensitive", "Provider stopped with: sensitive"],
		// Google Generative AI / Vertex uppercase finish reasons.
		["SAFETY", "Provider stopped with: SAFETY"],
		["PROHIBITED_CONTENT", "Provider stopped with: PROHIBITED_CONTENT"],
	])("does not retry deterministic finish reason %s", (rawStopReason, errorMessage) => {
		const message = { ...fauxAssistantMessage("", { stopReason: "error", errorMessage }), rawStopReason };
		expect(isTerminalFinishReason(message)).toBe(true);
		expect(isRetryableAssistantError(message)).toBe(false);
	});

	it("still retries transient failures that carry a finish reason", () => {
		const message = {
			...fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "Provider finish_reason: network_error",
			}),
			rawStopReason: "network_error",
		};
		expect(isTerminalFinishReason(message)).toBe(false);
		expect(isRetryableAssistantError(message)).toBe(true);
	});

	it("does not retry a dangling tool call the provider reported", () => {
		// A model that emitted an unusable tool call repeats it verbatim on retry.
		const message = {
			...fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "OpenAI Responses stream completed with an unfinished tool call: edit (call_1)",
			}),
			rawStopReason: "incomplete.unexpected_tool_call",
		};
		expect(isRetryableAssistantError(message)).toBe(false);
	});

	it("fails fast on caller-supplied non-retryable patterns", () => {
		const message = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "Gateway: 503 monthly allowance exhausted",
		});
		expect(isRetryableAssistantError(message)).toBe(true);
		expect(isRetryableAssistantError(message, { nonRetryableErrorPatterns: ["allowance exhausted"] })).toBe(false);
		// Case-insensitive, trimmed, and empty entries are ignored.
		expect(isRetryableAssistantError(message, { nonRetryableErrorPatterns: ["  MONTHLY Allowance "] })).toBe(false);
		expect(isRetryableAssistantError(message, { nonRetryableErrorPatterns: ["", "  "] })).toBe(true);
	});

	it("uses policy patterns when retrying a call", async () => {
		const calls: number[] = [];
		const response = await retryAssistantCall(
			async () => {
				calls.push(1);
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminal gateway quota" });
			},
			{ enabled: true, maxRetries: 3, baseDelayMs: 0, nonRetryableErrorPatterns: ["gateway quota"] },
			undefined,
		);
		expect(calls).toHaveLength(1);
		expect(response.stopReason).toBe("error");
	});
});

describe("retryDelayMs", () => {
	it("preserves fractional base delays before applying the cap", () => {
		expect(retryDelayMs({ baseDelayMs: 500.5 }, 1)).toBe(500.5);
		expect(retryDelayMs({ baseDelayMs: 500.5 }, 2)).toBe(1001);
	});

	it("caps agent retry delay", () => {
		// Regression for #8826.
		expect(retryDelayMs({ baseDelayMs: 2000 }, 6)).toBe(60000);
		expect(retryDelayMs({ baseDelayMs: 2000, maxAgentDelayMs: 5000 }, 5)).toBe(5000);
		expect(retryDelayMs({ baseDelayMs: 2000, maxAgentDelayMs: 0 }, 5)).toBe(0);
	});

	it("floors backoff with the server retry hint", () => {
		// Issue #1080: a 429 asking to wait 30s must not be retried after the 15s backoff.
		const policy = { baseDelayMs: 15000, maxAgentDelayMs: 60000 };
		expect(retryDelayMs(policy, 1, 30000)).toBe(30000);
		expect(retryDelayMs(policy, 2, 30000)).toBe(30000);
		expect(retryDelayMs(policy, 3, 30000)).toBe(60000);
		// A shorter hint never shortens the backoff.
		expect(retryDelayMs(policy, 1, 1000)).toBe(15000);
		// The cap still wins over an oversized hint.
		expect(retryDelayMs(policy, 1, 120000)).toBe(60000);
	});

	it("ignores invalid server retry hints", () => {
		const policy = { baseDelayMs: 15000, maxAgentDelayMs: 60000 };
		for (const hint of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
			expect(retryDelayMs(policy, 1, hint)).toBe(15000);
		}
	});
});

describe("retryAssistantCall", () => {
	const disabled: RetryPolicy = { enabled: false, maxRetries: 3, baseDelayMs: 0 };
	const enabled: RetryPolicy = { enabled: true, maxRetries: 3, baseDelayMs: 0 };

	it("waits for the server hint on a failed turn", async () => {
		// Issue #1080: retryAssistantCall must read the structured field on the response,
		// not just the exponential policy, or a 30s rate limit is retried after 15s.
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void) => {
			callback();
			return 0 as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout);
		const scheduled: number[] = [];
		const failed: AssistantMessage = {
			...fauxAssistantMessage("", { stopReason: "error", errorMessage: "rate limit" }),
			retryAfterMs: 30000,
		};
		const produce = vi
			.fn<() => Promise<typeof failed>>()
			.mockResolvedValueOnce(failed)
			.mockResolvedValueOnce(fauxAssistantMessage("ok"));

		const res = await retryAssistantCall(produce, { enabled: true, maxRetries: 1, baseDelayMs: 15000 }, undefined, {
			onRetryScheduled: (_attempt, _max, delayMs) => {
				scheduled.push(delayMs);
			},
		});

		expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 30000);
		setTimeoutSpy.mockRestore();
		expect(scheduled).toEqual([30000]);
		expect(res.content).toEqual([{ type: "text", text: "ok" }]);
	});

	it("returns a successful response immediately without retrying", async () => {
		const produce = vi.fn(async () => fauxAssistantMessage("ok"));
		const res = await retryAssistantCall(produce, enabled, undefined);
		expect(res.content).toEqual([{ type: "text", text: "ok" }]);
		expect(produce).toHaveBeenCalledTimes(1);
	});

	it("does not retry an aborted message", async () => {
		const produce = vi.fn(async () => fauxAssistantMessage("", { stopReason: "aborted" }));
		const onRetryScheduled = vi.fn();
		const res = await retryAssistantCall(produce, enabled, undefined, { onRetryScheduled });
		expect(res.stopReason).toBe("aborted");
		expect(produce).toHaveBeenCalledTimes(1);
		expect(onRetryScheduled).not.toHaveBeenCalled();
	});

	it("does not retry a non-retryable error (quota/billing)", async () => {
		const produce = vi.fn(async () =>
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "insufficient_quota" }),
		);
		const onRetryScheduled = vi.fn();
		const onRetryFinished = vi.fn();
		const res = await retryAssistantCall(produce, enabled, undefined, { onRetryScheduled, onRetryFinished });
		expect(res.stopReason).toBe("error");
		expect(produce).toHaveBeenCalledTimes(1);
		expect(onRetryScheduled).not.toHaveBeenCalled();
		expect(onRetryFinished).not.toHaveBeenCalled();
	});

	it("retries a transient error up to maxRetries then returns the final error", async () => {
		const produce = vi.fn(async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" }));
		const onRetryScheduled = vi.fn();
		const onRetryFinished = vi.fn();
		const res = await retryAssistantCall(produce, enabled, undefined, { onRetryScheduled, onRetryFinished });
		expect(res.stopReason).toBe("error");
		expect(produce).toHaveBeenCalledTimes(4); // 1 initial + 3 retries
		expect(onRetryScheduled).toHaveBeenCalledTimes(3);
		expect(onRetryFinished).toHaveBeenCalledWith(false, 3, "terminated");
	});

	it("reports capped retry delays", async () => {
		// Regression for #8826.
		let n = 0;
		const policy: RetryPolicy = { enabled: true, maxRetries: 4, baseDelayMs: 10, maxAgentDelayMs: 15 };
		const produce = vi.fn(async () => {
			n++;
			return n < 5
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" })
				: fauxAssistantMessage("recovered");
		});
		const onRetryScheduled = vi.fn();

		await retryAssistantCall(produce, policy, undefined, { onRetryScheduled });

		expect(onRetryScheduled.mock.calls.map((call) => call[2])).toEqual([10, 15, 15, 15]);
	});

	// #10506: a completed backoff must release its abort listener, not keep it on the caller's signal.
	it("stops retrying once a call succeeds and removes backoff abort listeners", async () => {
		const controller = new AbortController();
		let n = 0;
		const produce = vi.fn(async () => {
			n++;
			return n < 4
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" })
				: fauxAssistantMessage("recovered");
		});
		const onRetryFinished = vi.fn();
		const res = await retryAssistantCall(produce, enabled, controller.signal, { onRetryFinished });
		expect(res.content).toEqual([{ type: "text", text: "recovered" }]);
		expect(produce).toHaveBeenCalledTimes(4);
		expect(onRetryFinished).toHaveBeenCalledWith(true, 3);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});

	it("reports an aborted retried call as unsuccessful", async () => {
		let n = 0;
		const produce = vi.fn(async () => {
			n++;
			return n === 1
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" })
				: fauxAssistantMessage("", { stopReason: "aborted" });
		});
		const onRetryFinished = vi.fn();
		const res = await retryAssistantCall(produce, enabled, undefined, { onRetryFinished });
		expect(res.stopReason).toBe("aborted");
		expect(produce).toHaveBeenCalledTimes(2);
		expect(onRetryFinished).toHaveBeenCalledWith(false, 1);
	});

	it("does not retry when policy is disabled", async () => {
		const produce = vi.fn(async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" }));
		const onRetryScheduled = vi.fn();
		const onRetryFinished = vi.fn();
		const res = await retryAssistantCall(produce, disabled, undefined, { onRetryScheduled, onRetryFinished });
		expect(res.stopReason).toBe("error");
		expect(produce).toHaveBeenCalledTimes(1);
		expect(onRetryScheduled).not.toHaveBeenCalled();
		expect(onRetryFinished).not.toHaveBeenCalled();
	});

	it("emits onRetryAttemptStart after backoff before each retried call", async () => {
		const events: string[] = [];
		let n = 0;
		const produce = vi.fn(async () => {
			events.push(`produce:${n}`);
			n++;
			return n < 3
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" })
				: fauxAssistantMessage("recovered");
		});
		const onRetryScheduled = vi.fn((attempt: number) => {
			events.push(`retry:${attempt}`);
		});
		const onRetryAttemptStart = vi.fn(() => {
			events.push("attempt-start");
		});
		const res = await retryAssistantCall(produce, enabled, undefined, { onRetryScheduled, onRetryAttemptStart });
		expect(res.content).toEqual([{ type: "text", text: "recovered" }]);
		expect(onRetryScheduled).toHaveBeenCalledTimes(2);
		expect(onRetryAttemptStart).toHaveBeenCalledTimes(2);
		expect(events).toEqual([
			"produce:0",
			"retry:1",
			"attempt-start",
			"produce:1",
			"retry:2",
			"attempt-start",
			"produce:2",
		]);
	});

	it("aborts backoff sleep via signal, returns an aborted message, and emits onRetryFinished(false)", async () => {
		const controller = new AbortController();
		const produce = vi.fn(async () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" }));
		const policy: RetryPolicy = { enabled: true, maxRetries: 5, baseDelayMs: 10_000 };
		const onRetryFinished = vi.fn();
		const p = retryAssistantCall(produce, policy, controller.signal, { onRetryFinished });
		// Let one error call resolve and the first backoff sleep start, then abort.
		await vi.waitFor(() => expect(produce).toHaveBeenCalled());
		controller.abort();
		const res = await p;
		expect(res.stopReason).toBe("aborted");
		expect(res.errorMessage).toBeUndefined();
		expect(produce).toHaveBeenCalledTimes(1);
		expect(onRetryFinished).toHaveBeenCalledWith(false, 1, "terminated");
	});
});
