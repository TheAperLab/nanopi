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
});
