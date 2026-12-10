import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	InputEvent,
	ModuleContext,
	ModuleEventsSurface,
	ModuleHandler,
	SessionEvent,
} from "../src/core/modules/types.ts";
import type { UsageCheckResult } from "../src/modules/builtin-commands/usage-checks.ts";
import quotaGuard from "../src/modules/quota-guard/index.ts";

vi.mock("../src/modules/builtin-commands/usage-checks.ts", () => ({
	runUsageChecks: vi.fn(),
}));

import { runUsageChecks } from "../src/modules/builtin-commands/usage-checks.ts";

const runUsageChecksMock = vi.mocked(runUsageChecks);

function harness() {
	const handlers = new Map<string, ModuleHandler<never, never>[]>();
	const pi = {
		on: (event: string, handler: ModuleHandler<never, never>) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	} as unknown as ModuleEventsSurface;

	const statuses = new Map<string, string | undefined>();
	const notifications: string[] = [];
	const ctx = {
		ui: {
			setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
			notify: (message: string) => notifications.push(message),
		},
		modelRegistry: {},
		getAgentDir: () => "/nonexistent",
		signal: undefined,
	} as unknown as ModuleContext;

	quotaGuard(pi);

	async function emit<E>(event: E): Promise<unknown> {
		const list = handlers.get((event as { type: string }).type) ?? [];
		const results: unknown[] = [];
		for (const handler of list) {
			results.push(await (handler as (event: E, ctx: ModuleContext) => unknown)(event, ctx));
		}
		return results.at(-1);
	}

	return { emit, statuses, notifications };
}

function resultsFor(percent: number): UsageCheckResult[] {
	return [{ provider: "anthropic", label: "Anthropic", windows: [{ label: "5h", remainingPercent: percent }] }];
}

describe("quota-guard module", () => {
	it("writes the quota hint to the footer on session start", async () => {
		const { emit, statuses } = harness();
		runUsageChecksMock.mockResolvedValueOnce([
			{ provider: "devin", label: "Devin", windows: [{ label: "day", remainingPercent: 12 }] },
		]);
		await emit({ type: "session_start", reason: "startup" } satisfies SessionEvent);
		await vi.waitFor(() => expect(statuses.get("quota")).toBe("daily: 12% left"));
	});

	it("reserves the quota footer slot before the startup check resolves", async () => {
		const { emit, statuses } = harness();
		let resolveCheck!: (value: UsageCheckResult[]) => void;
		runUsageChecksMock.mockImplementation(
			() => new Promise<UsageCheckResult[]>((resolve) => (resolveCheck = resolve)),
		);
		await emit({ type: "session_start", reason: "startup" } satisfies SessionEvent);
		// The key exists synchronously, so it sits before pi-rewind's key in the
		// status Map. An empty placeholder is skipped by the footer renderer.
		expect([...statuses.keys()]).toContain("quota");
		expect(statuses.has("quota")).toBe(true);
		expect(statuses.get("quota")).toBe("");

		resolveCheck(resultsFor(12));
		await vi.waitFor(() => expect(statuses.get("quota")).toBe("5h: 12% left"));
		// Updating an existing key does not change its insertion position.
		expect([...statuses.keys()][0]).toBe("quota");
	});

	it("blocks a prompt sent before the startup check finishes applying", async () => {
		const { emit, notifications } = harness();
		let resolveStartup!: (value: UsageCheckResult[]) => void;
		// The startup check stays pending; once it applies a 1% stop, the gated
		// prompt's recovery recheck should resolve from the default mock value.
		runUsageChecksMock.mockImplementationOnce(
			() => new Promise<UsageCheckResult[]>((resolve) => (resolveStartup = resolve)),
		);
		runUsageChecksMock.mockResolvedValue(resultsFor(0.5));
		await emit({ type: "session_start", reason: "startup" } satisfies SessionEvent);

		// Fire the prompt while the startup check is still in flight. It must
		// wait for fetch AND apply, then see the 1% stop from that check.
		const prompt = emit({ type: "input", text: "hello", source: "interactive" } satisfies InputEvent);
		await new Promise((resolve) => setImmediate(resolve));
		resolveStartup(resultsFor(0.5));
		const result = (await prompt) as { action: string } | undefined;
		expect(result?.action).toBe("handled");
		expect(notifications.at(-1)).toContain("Quota too low to continue");
	});

	it("blocks a prompt when a background check found a fresh 1% stop", async () => {
		const { emit, notifications } = harness();
		runUsageChecksMock.mockResolvedValue(resultsFor(0.5));
		await emit({ type: "session_start", reason: "startup" } satisfies SessionEvent);
		await vi.waitFor(() => expect(runUsageChecksMock).toHaveBeenCalled());
		await new Promise((resolve) => setImmediate(resolve));
		const callsBefore = runUsageChecksMock.mock.calls.length;
		const result = (await emit({
			type: "input",
			text: "hello",
			source: "interactive",
		} satisfies InputEvent)) as { action: string } | undefined;
		expect(result?.action).toBe("handled");
		expect(notifications.at(-1)).toContain("Quota too low to continue");
		// A gated prompt is a recovery attempt, so it rechecks the quota.
		expect(runUsageChecksMock.mock.calls.length).toBe(callsBefore + 1);
	});

	it("releases the gate once the stopped window recovers above 85%", async () => {
		const { emit } = harness();
		runUsageChecksMock.mockResolvedValue(resultsFor(0));
		await emit({ type: "session_start", reason: "startup" } satisfies SessionEvent);
		await emit({ type: "input", text: "hello", source: "interactive" } satisfies InputEvent);

		runUsageChecksMock.mockResolvedValueOnce(resultsFor(70));
		const blocked = (await emit({
			type: "input",
			text: "/retry",
			source: "interactive",
		} satisfies InputEvent)) as { action: string } | undefined;
		expect(blocked?.action).toBe("handled");

		runUsageChecksMock.mockResolvedValueOnce(resultsFor(90));
		const allowed = await emit({
			type: "input",
			text: "/retry",
			source: "interactive",
		} satisfies InputEvent);
		expect(allowed).toBeUndefined();
	});

	it("does not recheck the quota for a prompt when no stop is active", async () => {
		const { emit } = harness();
		runUsageChecksMock.mockResolvedValue(resultsFor(60));
		await emit({ type: "session_start", reason: "startup" } satisfies SessionEvent);
		await vi.waitFor(() => expect(runUsageChecksMock).toHaveBeenCalled());
		await new Promise((resolve) => setImmediate(resolve));
		const callsBefore = runUsageChecksMock.mock.calls.length;
		const result = await emit({
			type: "input",
			text: "hello",
			source: "interactive",
		} satisfies InputEvent);
		expect(result).toBeUndefined();
		expect(runUsageChecksMock.mock.calls.length).toBe(callsBefore);
	});

	it("passes through non-user input sources", async () => {
		const { emit } = harness();
		const result = await emit({ type: "input", text: "hello", source: "rpc" } satisfies InputEvent);
		expect(result).toBeUndefined();
		expect(runUsageChecksMock).not.toHaveBeenCalled();
	});
});

afterEach(() => {
	runUsageChecksMock.mockReset();
});
