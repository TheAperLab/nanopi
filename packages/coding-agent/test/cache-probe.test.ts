import {
	type CacheTelemetry,
	type Message,
	type Model,
	normalizeContext,
	type SimpleStreamOptions,
	type Tool,
	type Usage,
} from "@nanopi/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { CacheProbe } from "../src/core/cache-probe.ts";

const model: Model<"anthropic-messages"> = {
	id: "test",
	name: "Test",
	provider: "anthropic",
	api: "anthropic-messages",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 100_000,
	maxTokens: 8_000,
	promptCache: { short: 300, long: 3600 },
};
const usage: Usage = {
	input: 100,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	cacheReported: true,
	cacheUnknown: 0,
	totalTokens: 110,
	cost: { input: 0.0003, output: 0.00015, cacheRead: 0, cacheWrite: 0, total: 0.00045 },
};
const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });
const system = (content: string, toolsAdded?: Tool[]): Message => ({
	role: "system",
	content,
	toolsAdded,
	timestamp: 0,
});
const tool = (name: string, parameters: Tool["parameters"] = Type.Object({ path: Type.String() })): Tool => ({
	name,
	description: `Run ${name}`,
	parameters,
});

function observe(
	probe: CacheProbe,
	messages: Message[],
	previous?: CacheTelemetry,
	params: {
		model?: Model<"anthropic-messages">;
		options?: SimpleStreamOptions;
		usage?: Usage;
		idleMs?: number;
		bodyChange?: CacheTelemetry["bodyChange"];
		contextReset?: boolean;
	} = {},
): CacheTelemetry {
	return probe
		.observe(params.model ?? model, normalizeContext({ messages }), params.options, {
			previous: previous
				? {
						usage: { ...usage, input: 0, cacheWrite: usage.input, cache: previous },
						finishedAt: Date.now() - (params.idleMs ?? 0),
						entryId: "prev",
					}
				: undefined,
			bodyChange: params.bodyChange,
			contextReset: params.contextReset,
		})!
		.finish(params.usage ?? usage);
}

describe("cache request fingerprints", () => {
	it("keeps request-order tool signatures and ignores schema key insertion order", () => {
		const probe = new CacheProbe();
		const a = tool("a", Type.Object({ first: Type.String(), second: Type.Number() }));
		const b = tool("b");
		const input = user("prompt secret");
		const previous = observe(probe, [system("system secret", [a, b]), input]);
		const parameters = Object.fromEntries(Object.entries(a.parameters).reverse()) as Tool["parameters"];
		const equivalent = { ...a, parameters };
		const same = observe(probe, [system("system secret", [equivalent, b]), input], previous);
		const reordered = observe(probe, [system("system secret", [b, a]), input], same);
		expect(previous).toMatchObject({ primaryReason: "cold_start", expected: true, coldStart: true });
		expect(same.prefixHash).toBe(previous.prefixHash);
		expect(reordered).toMatchObject({
			primaryReason: "tools_changed",
			expected: false,
			previousEntryId: "prev",
			carriedMessages: 1,
		});
		expect(reordered.toolsHash).not.toBe(same.toolsHash);
		expect(reordered.toolSchemaTokens).toBeGreaterThan(0);
		expect(JSON.stringify(reordered)).not.toContain("secret");
	});

	it("folds system updates for a collapsed adapter and keeps declared mid-conversation updates in the tail", () => {
		const initial = system("base", [tool("a")]);
		const prompt = user("one");
		const added = system("new system text", [tool("b")]);
		const body = [initial, prompt];
		const probe = new CacheProbe();
		const previous = observe(probe, body);
		const changed = observe(probe, [...body, added], previous);
		expect(changed.reasons).toEqual(["system_changed", "tools_changed"]);
		expect(changed.bodyHash).toBe(previous.bodyHash);

		const mid = { ...model, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } };
		const before = observe(probe, body, undefined, { model: mid });
		const after = observe(probe, [...body, added], before, { model: mid });
		expect(after.prefixHash).toBe(before.prefixHash);
		expect(after).toMatchObject({ bodyMessages: 2, carriedMessages: 1, bodyChanged: false });
	});

	it.each(["context_edit", "rewind", "body_unreported"] as const)(
		"labels %s with the first changed message",
		(bodyChange) => {
			const probe = new CacheProbe();
			const persisted = [user("kept"), user("before"), user("tail")];
			const previous = observe(probe, persisted);
			const edited = observe(probe, [persisted[0], user("after"), persisted[2]], previous, { bodyChange });
			expect(edited).toMatchObject({
				primaryReason: "body_rewrite",
				carriedMessages: 1,
				bodyChanged: true,
				bodyChange,
				firstChangedMessage: 1,
				expected: bodyChange !== "body_unreported",
			});
			expect(edited.previousEntryId).toBe(bodyChange === "rewind" ? undefined : "prev");
		},
	);

	// PR #75: edits replace messages so identity-based memoization cannot return stale digests.
	it("invalidates the prefix and body when their messages are replaced", () => {
		const probe = new CacheProbe();
		const messages = [system("original", [tool("a")]), user("kept"), user("before")];
		const previous = observe(probe, messages);
		messages[0] = system("updated", [tool("b")]);
		messages[2] = user("after");
		const updated = observe(probe, messages, previous);
		expect(updated.prefixHash).not.toBe(previous.prefixHash);
		expect(updated.systemHash).not.toBe(previous.systemHash);
		expect(updated.toolsHash).not.toBe(previous.toolsHash);
		expect(updated.bodyHash).not.toBe(previous.bodyHash);
		expect(updated).toMatchObject({ carriedMessages: 1, bodyChanged: true, firstChangedMessage: 1 });
	});

	it("does not call changes proven to be append-only a body rewrite, including replay without the chain", () => {
		const body = [user("a"), user("b")];
		const previous = observe(new CacheProbe(), body);
		const extended = observe(new CacheProbe(), [...structuredClone(body), user("c")], previous);
		expect(extended).toMatchObject({
			bodyMessages: 3,
			carriedMessages: 2,
			bodyChanged: false,
			primaryReason: "provider_unattributed",
		});
	});

	it("only hashes one new message after a thousand-message append", () => {
		const probe = new CacheProbe();
		let reads = 0;
		const message = (text: string): Message => ({
			role: "user",
			get content() {
				reads++;
				return text;
			},
			timestamp: 0,
		});
		const history = Array.from({ length: 1000 }, (_, i) => message(`message ${i}`));
		const previous = observe(probe, history);
		expect(reads).toBe(1000);
		const next = observe(probe, [...history, message("new")], previous);
		expect(reads).toBe(1001);
		expect(next).toMatchObject({ carriedMessages: 1000, bodyChanged: false });
		expect(next.bodyHash).not.toBe(previous.bodyHash);
	});

	it("orders unknown, reset, model/policy changes and expiry without inventing misses", () => {
		const probe = new CacheProbe();
		const body = [system("old"), user("a")];
		const before = observe(probe, body);
		expect(
			observe(probe, body, before, { usage: { ...usage, cacheReported: false, cacheUnknown: usage.input } })
				.primaryReason,
		).toBe("unknown_split");
		expect(observe(probe, body, undefined, { contextReset: true })).toMatchObject({
			primaryReason: "context_reset",
			expected: true,
			coldStart: false,
		});
		const switched = observe(probe, [system("new"), body[1]], before, {
			model: { ...model, id: "other" },
			options: { reasoning: "high", cacheRetention: "long" },
		});
		expect(switched.reasons).toEqual(["model_changed", "thinking_changed", "retention_changed", "system_changed"]);
		expect(switched.expected).toBe(true);
		const expired = observe(probe, body, before, { idleMs: 271_000, options: { cacheRetention: "short" } });
		expect(expired).toMatchObject({ primaryReason: "cache_expired", expected: true });
		const warm = observe(probe, [...body, user("append")], before, { usage: { ...usage, cacheRead: 100 } });
		expect(warm.primaryReason).toBe("none");
	});
});
