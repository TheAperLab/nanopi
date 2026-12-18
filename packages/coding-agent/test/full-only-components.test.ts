import { afterEach, describe, expect, it, vi } from "vitest";
import { runCloudCommand } from "../src/cli/cloud-command-disabled.ts";
import { completeInline, MAX_PREFIX_CHARS, trimPrompt } from "../src/inline-completion/index-disabled.ts";
import { main } from "../src/main.ts";

// Issue #1120: `cloud` is a full-flavor component and `inline-completion` is
// plugin-flavor-only. A bundle whose flavor drops one swaps the module for the stand-in beside it
// (scripts/build-components.mjs), and `main.ts` refuses the `cloud` subcommand
// before dispatching to the stub. These cases pin both halves: the runtime
// gate in `main.ts`, and the stubs' "not included in this build" errors.

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("builds without the cloud component", () => {
	it("refuses the cloud subcommand with the component error", async () => {
		vi.stubGlobal("NANOPI_BUILD_COMPONENTS", { cloud: false });
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const exit = vi.spyOn(process, "exit").mockImplementation((() => {
			throw new Error("exit 1");
		}) as never);

		await expect(main(["cloud", "--provider", "github-copilot"])).rejects.toThrow("exit 1");
		expect(exit).toHaveBeenCalledWith(1);
		expect(error).toHaveBeenCalledWith(expect.stringContaining('component "cloud" is disabled'));
	});

	it("refuses the cloud sign-in before reaching the OAuth flow", async () => {
		vi.stubGlobal("NANOPI_BUILD_COMPONENTS", { cloud: false });
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const previousExitCode = process.exitCode;
		try {
			await main(["auth", "login", "--provider", "openai", "--cloud"]);
			expect(error).toHaveBeenCalledWith(expect.stringContaining('component "cloud" is disabled'));
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = previousExitCode;
		}
	});

	it("answers a direct cloud call with the not-included error", async () => {
		await expect(runCloudCommand(["--provider", "github-copilot"], false)).rejects.toThrow(
			'component "cloud" is disabled',
		);
	});
});

describe("builds without the inline-completion component", () => {
	it("refuses to complete and keeps the module's export surface", async () => {
		await expect(
			completeInline({ prefix: "const a = 1;", suffix: "" }, { modelRuntime: {} as never, settings: {} }),
		).rejects.toThrow('component "inline-completion" is disabled');
		expect(MAX_PREFIX_CHARS).toBe(6_000);
		expect(trimPrompt("a", "b")).toEqual({ prefix: "a", suffix: "b" });
	});
});
