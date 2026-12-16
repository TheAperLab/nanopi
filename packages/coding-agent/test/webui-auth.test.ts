import { afterEach, describe, expect, test, vi } from "vitest";
import {
	bearerTokenMatches,
	describeProviderError,
	parseTokenTtl,
	parseWebuiPort,
	reasoningEffortOf,
	scheduleTokenExpiryLog,
	tokenWithinTtl,
} from "../src/modes/webui/webui-server.ts";

describe("webui bearerTokenMatches", () => {
	const token = "a".repeat(48);

	test("accepts the exact bearer token", () => {
		expect(bearerTokenMatches(token, `Bearer ${token}`)).toBe(true);
	});

	test("rejects wrong token, missing header, and non-bearer schemes", () => {
		expect(bearerTokenMatches(token, `Bearer ${"b".repeat(48)}`)).toBe(false);
		expect(bearerTokenMatches(token, undefined)).toBe(false);
		expect(bearerTokenMatches(token, token)).toBe(false);
		expect(bearerTokenMatches(token, `Basic ${token}`)).toBe(false);
	});

	test("rejects length-mismatched tokens without throwing", () => {
		// timingSafeEqual throws on length mismatch; the helper must guard it.
		expect(bearerTokenMatches(token, "Bearer short")).toBe(false);
		expect(bearerTokenMatches("short", `Bearer ${token}`)).toBe(false);
	});
});

describe("webui token TTL", () => {
	// Issue #1072: the launch URL may carry a short-lived token when the webui
	// sits behind a remote tunnel, so an old URL stops working on its own.
	test("parses durations with unit suffixes", () => {
		expect(parseTokenTtl("30s")).toBe(30_000);
		expect(parseTokenTtl("5m")).toBe(300_000);
		expect(parseTokenTtl("2h")).toBe(7_200_000);
		expect(parseTokenTtl("1d")).toBe(86_400_000);
		expect(parseTokenTtl(" 2h ")).toBe(7_200_000);
	});

	test("rejects malformed, zero, negative, and oversized durations", () => {
		// Issue #1072 review: `nanopi webui --token-ttl` with no value passes
		// undefined here; it must reject, not throw from value.trim().
		expect(parseTokenTtl(undefined)).toBeUndefined();
		expect(parseTokenTtl("30")).toBeUndefined();
		expect(parseTokenTtl("0s")).toBeUndefined();
		expect(parseTokenTtl("-1h")).toBeUndefined();
		expect(parseTokenTtl("2w")).toBeUndefined();
		expect(parseTokenTtl("1.5h")).toBeUndefined();
		expect(parseTokenTtl("366d")).toBeUndefined();
	});

	test("expires only after the lifetime has elapsed", () => {
		const issuedAt = 1_000_000;
		expect(tokenWithinTtl(issuedAt + 29_999, issuedAt, 30_000)).toBe(true);
		expect(tokenWithinTtl(issuedAt + 30_000, issuedAt, 30_000)).toBe(false);
		expect(tokenWithinTtl(issuedAt + 10 * 86_400_000, issuedAt, undefined)).toBe(true);
	});
});

describe("webui port parsing", () => {
	// Issue #1105: the VS Code panel starts `nanopi webui -p 0` and reads the
	// real port from the banner, so 0 has to be a valid port rather than the
	// "Invalid webui port" exit it was.
	test("accepts 0 as an OS-assigned port and the whole valid range", () => {
		expect(parseWebuiPort("0")).toBe(0);
		expect(parseWebuiPort("5335")).toBe(5335);
		expect(parseWebuiPort("65535")).toBe(65535);
	});

	test("rejects negative, oversized, non-numeric, and missing values", () => {
		expect(parseWebuiPort("-1")).toBeUndefined();
		expect(parseWebuiPort("65536")).toBeUndefined();
		expect(parseWebuiPort("")).toBeUndefined();
		expect(parseWebuiPort(undefined)).toBeUndefined();
		expect(parseWebuiPort("abc")).toBeUndefined();
	});

	// Review of #1105: `Number.parseInt` reads the digits at the front of
	// `0.5`, `0abc`, `0x10` and `8080abc`, so a typo passed the range check.
	test("rejects a numeric prefix with trailing junk", () => {
		expect(parseWebuiPort("8080abc")).toBeUndefined();
		expect(parseWebuiPort("0abc")).toBeUndefined();
		expect(parseWebuiPort("0x10")).toBeUndefined();
		expect(parseWebuiPort("0.5")).toBeUndefined();
		expect(parseWebuiPort(" 8080")).toBeUndefined();
	});
});

describe("webui token expiry log", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	// Issue #1072 review: a one-year TTL is ~3.15e10 ms, past setTimeout's
	// signed-32-bit limit, so a single setTimeout would log "expired" at boot.
	test("does not log early for a TTL beyond setTimeout's 2^31-1 ms limit", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const log = vi.fn();
		const expiresAt = 365 * 86_400_000;
		scheduleTokenExpiryLog(expiresAt, log);
		vi.advanceTimersByTime(2 ** 31 - 1);
		expect(log).not.toHaveBeenCalled();
		vi.advanceTimersByTime(expiresAt - (2 ** 31 - 1));
		expect(log).toHaveBeenCalledTimes(1);
	});

	test("logs exactly once at expiry", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const log = vi.fn();
		scheduleTokenExpiryLog(30_000, log);
		vi.advanceTimersByTime(29_999);
		expect(log).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(log).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(60_000);
		expect(log).toHaveBeenCalledTimes(1);
	});
});

describe("describeProviderError", () => {
	test("keeps the provider status as a numeric code", () => {
		expect(describeProviderError("401: invalid api key")).toEqual({
			message: "invalid api key",
			code: 401,
		});
		expect(describeProviderError("OpenAI (429): rate limited")).toEqual({
			message: "rate limited",
			code: 429,
		});
	});

	test("leaves messages without a status untouched", () => {
		expect(describeProviderError("socket hang up")).toEqual({ message: "socket hang up" });
		expect(describeProviderError(undefined).code).toBeUndefined();
	});
});

describe("webui reasoningEffortOf", () => {
	const session = { provider: "anthropic", id: "claude-haiku-5-5" };
	const stored = (provider: string, id: string) =>
		provider === "anthropic" && id === "claude-haiku-5-5" ? "low" : undefined;

	// Issue #82: the sheet writes through setThinkingLevel (transcript), so
	// reading the per-model setting reported the level from before the pick.
	test("reports the live session level for the active model", () => {
		expect(reasoningEffortOf(session, session, "high", stored)).toBe("high");
	});

	test("falls back to the stored setting for other models", () => {
		expect(reasoningEffortOf(session, { provider: "google", id: "gemini-3-flash" }, "high", stored)).toBe("low");
		expect(reasoningEffortOf(session, undefined, "high", stored)).toBe("low");
	});

	test("stays undefined when nothing was ever picked", () => {
		expect(reasoningEffortOf({ provider: "x", id: "y" }, session, "high", stored)).toBeUndefined();
	});
});
