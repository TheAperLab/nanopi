/** Regression for issue #824: the pi-extensions pick keeps its pure contracts. */
import { describe, expect, test } from "vitest";
import { formatHostname } from "../src/core/hostname.ts";
import { buildCliArgs, parsePreferredCli } from "../src/modules/pi-subagent-mini/src/cli-adapter.ts";

describe("pi-extensions port", () => {
	test("hostname drops the trailing dot and DNS domain", () => {
		expect(formatHostname("mini.local.")).toBe("mini");
		expect(formatHostname("host.example.com")).toBe("host");
	});

	test("preferred CLI aliases resolve and unknown values are ignored", () => {
		expect(parsePreferredCli("claude-code")).toBe("claude");
		expect(parsePreferredCli("antigravity")).toBe("agy");
		expect(parsePreferredCli("cbc")).toBe("codebuddy-code");
		expect(parsePreferredCli("codebuddy")).toBe("codebuddy-code");
		expect(parsePreferredCli("bogus")).toBeUndefined();
	});

	test("agy CLI takes the brief with -p and keeps a plain conversation id", () => {
		const launch = buildCliArgs("agy", { brief: "do the thing", cwd: "/repo", sessionId: "conv-1" });
		expect(launch.cmd).toBe("agy");
		expect(launch.stdin).toBe(false);
		expect(launch.args).toContain("--add-dir");
		expect(launch.args).toContain("--conversation");
		expect(launch.args.slice(-2)).toEqual(["-p", "do the thing"]);
	});

	test("codebuddy-code prints Claude-shaped events with the brief as a positional", () => {
		const launch = buildCliArgs("codebuddy-code", { brief: "do the thing", cwd: "/repo" });
		expect(launch.cmd).toBe("codebuddy");
		expect(launch.stdin).toBe(false);
		expect(launch.args.slice(0, 3)).toEqual(["-p", "--output-format", "stream-json"]);
		expect(launch.args.at(-1)).toBe("do the thing");
	});

	test("devin prints raw text with the brief after --", () => {
		const launch = buildCliArgs("devin", { brief: "do the thing", cwd: "/repo", sessionId: "conv-1" });
		expect(launch.cmd).toBe("devin");
		expect(launch.stdin).toBe(false);
		expect(launch.args).toContain("--resume");
		expect(launch.args.slice(-2)).toEqual(["--", "do the thing"]);
	});

	test("devin continues the latest conversation when no session id is known", () => {
		const launch = buildCliArgs("devin", { brief: "do the thing", cwd: "/repo", resumeLatest: true });
		expect(launch.args).toContain("-c");
		expect(launch.args).not.toContain("--resume");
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
});
