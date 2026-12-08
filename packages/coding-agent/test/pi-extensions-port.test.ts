/** Regression for issue #824: the pi-extensions pick keeps its pure contracts. */
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { formatHostname } from "../src/core/hostname.ts";
import type { ModuleApi, ModuleCommandContext } from "../src/core/modules/types.ts";
import { UsageLedgerIndex } from "../src/core/usage-ledger.ts";
import { parseGitLog, sizeOk, splitForChunking } from "../src/modules/pi-git-tools/src/index.ts";
import { buildCliArgs, parsePreferredCli } from "../src/modules/pi-subagent-mini/src/cli-adapter.ts";
import tokenUsage, { periodStart } from "../src/modules/pi-token-usage/src/index.ts";

describe("pi-extensions port", () => {
	test("hostname drops the trailing dot and DNS domain", () => {
		expect(formatHostname("mini.local.")).toBe("mini");
		expect(formatHostname("host.example.com")).toBe("host");
	});

	test("git log parser keeps multi-line bodies as one record", () => {
		const entries = parseGitLog("abc\u0001date\u0001author\u0001subject\u0001body line 1\nbody line 2\u0000");
		expect(entries).toHaveLength(1);
		expect(entries[0].body).toBe("body line 1\nbody line 2");
	});

	test("meat chunks split at file boundaries and preserve the header", () => {
		const diff = ["diff --git a/x.ts b/x.ts", "--- a/x.ts", "+++ b/x.ts", "@@ -1,1 +1,1 @@", "-old", "+new"].join(
			"\n",
		);
		expect(sizeOk(diff)).toBe(true);
		const chunks = splitForChunking(diff);
		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toContain("diff --git a/x.ts b/x.ts");
	});

	test("preferred CLI aliases resolve and unknown values are ignored", () => {
		expect(parsePreferredCli("claude-code")).toBe("claude");
		expect(parsePreferredCli("antigravity")).toBe("agy");
		expect(parsePreferredCli("bogus")).toBeUndefined();
	});

	test("codex CLI sends the brief as a positional after --", () => {
		const launch = buildCliArgs("codex", { brief: "do the thing", cwd: "/repo" });
		expect(launch.stdin).toBe(false);
		expect(launch.args.slice(-2)).toEqual(["--", "do the thing"]);
		expect(launch.args).toContain("-C");
	});

	test("claude CLI sends the brief over stdin", () => {
		const launch = buildCliArgs("claude", { brief: "do the thing", cwd: "/repo" });
		expect(launch.stdin).toBe(true);
		expect(launch.args).toContain("stream-json");
	});

	test("token-usage periods start at local midnight", () => {
		const now = new Date(2026, 10, 26, 15, 30);
		expect(new Date(periodStart("today", now)).getHours()).toBe(0);
		expect(new Date(periodStart("month", now)).getDate()).toBe(1);
	});
});

describe("/token-usage rendering", () => {
	const agentDir = join("/tmp", "test-agent");
	const sessionsDir = join(agentDir, "sessions");
	const standardSessionFile = join(sessionsDir, "--project--", "session.jsonl");

	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function renderTokenUsage(sessionFile: string | undefined): Promise<string> {
		const registerCommand = vi.fn<ModuleApi["registerCommand"]>();
		tokenUsage({ registerCommand } as unknown as ModuleApi);
		const [name, { handler }] = registerCommand.mock.calls[0]!;
		expect(name).toBe("token-usage");
		const notify = vi.fn<ModuleCommandContext["ui"]["notify"]>();
		await handler("all", {
			getAgentDir: () => agentDir,
			sessionManager: { getEntries: () => [], getSessionFile: () => sessionFile },
			ui: { notify },
		} as unknown as ModuleCommandContext);
		expect(notify).toHaveBeenCalledTimes(1);
		const [message, type] = notify.mock.calls[0]!;
		expect(type).toBe("info");
		return message;
	}

	test.each([
		{
			name: "mixed known and unreported usage",
			sessionFile: standardSessionFile,
			usage: { input: 130, output: 20, cacheRead: 300, cacheWrite: 20, cacheUnknown: 50, cost: 1.75 },
			billed: "470 tokens (in 130, out 20, cache read 300), $1.75",
			cache: "cache hit: 75.0%",
		},
		{
			name: "reported zero hits",
			sessionFile: standardSessionFile,
			usage: {},
			billed: "60 tokens (in 50, out 10), $0.50",
			cache: "cache hit: 0.0%",
		},
		{
			name: "unreported cache with a custom session file",
			sessionFile: join("/tmp", "custom", "project", "session.jsonl"),
			usage: { cacheUnknown: 50, reportedCacheFiles: 0 },
			billed: "60 tokens (in 50, out 10), $0.50",
			cache: "cache not reported",
		},
	])("renders $name from the standard sessions root", async ({ sessionFile, usage, billed, cache }) => {
		const refresh = vi.spyOn(UsageLedgerIndex.prototype, "refresh").mockResolvedValue(undefined);
		vi.spyOn(UsageLedgerIndex.prototype, "totals").mockReturnValue({
			files: 1,
			updatedAt: null,
			totals: {
				input: 50,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cacheUnknown: 0,
				cost: 0.5,
				reportedCacheFiles: 1,
				models: 1,
				responses: 1,
				...usage,
			},
		});

		const output = await renderTokenUsage(sessionFile);
		expect(refresh.mock.calls).toEqual([[sessionsDir]]);
		expect(output).toContain(`all sessions (1): ${billed}\n${cache}\nmodels seen: 1`);
	});

	test("does not scan the ledger for an in-memory session", async () => {
		const refresh = vi.spyOn(UsageLedgerIndex.prototype, "refresh").mockResolvedValue(undefined);
		const output = await renderTokenUsage(undefined);
		expect(refresh).not.toHaveBeenCalled();
		expect(output).not.toContain("all sessions");
		expect(output).toContain("this session since all: 0 tokens (in 0, out 0), $0.00");
	});
});
