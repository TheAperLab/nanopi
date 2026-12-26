import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { findExecutable } from "../src/executables.ts";
import {
	buildSandboxCommand,
	createSandboxedBashOperations,
	DEFAULT_SANDBOX_CONFIG,
	describeSandboxCall,
	detectSandbox,
	normalizeSandboxConfig,
	resolveSandboxHome,
	sandboxIsUnattended,
	shellQuote,
} from "../src/sandbox.ts";
import { normalizeExtraSettings } from "../src/types.ts";

const bwrapAvailable: { available: true; kind: "bwrap"; launcher: string } = {
	available: true,
	kind: "bwrap",
	launcher: "/usr/bin/bwrap",
};

describe("sandbox config", () => {
	test("drops non-boolean and non-string entries", () => {
		expect(normalizeSandboxConfig({ writable: ["/tmp", "", 7], allowNetwork: "yes", engine: "jail" })).toEqual({
			engine: undefined,
			home: undefined,
			writable: ["/tmp"],
			allowNetwork: false,
		});
	});

	test("settings carry an optional sandbox block", () => {
		expect(normalizeExtraSettings({}).sandbox).toBeUndefined();
		expect(normalizeExtraSettings({ sandbox: null }).sandbox).toBeUndefined();
		expect(normalizeExtraSettings({ sandbox: { allowNetwork: true } }).sandbox).toEqual({
			engine: undefined,
			home: undefined,
			writable: [],
			allowNetwork: true,
		});
	});

	test("home defaults under the agent dir", () => {
		expect(resolveSandboxHome(DEFAULT_SANDBOX_CONFIG, { NANOPI_CODING_AGENT_DIR: "/agent" })).toBe("/agent/sandbox");
	});
});

describe("detectSandbox", () => {
	test("reports the platform mismatch before looking for a launcher", () => {
		const availability = detectSandbox({ ...DEFAULT_SANDBOX_CONFIG, engine: "bwrap" }, {});
		if (process.platform === "linux") {
			expect(availability.available ? availability.kind : availability.reason).toBe(
				availability.available
					? "bwrap"
					: "bubblewrap not found; install it (for example `apt install bubblewrap`)",
			);
		} else {
			expect(availability).toEqual({ available: false, kind: "bwrap", reason: "bubblewrap is Linux-only" });
		}
	});

	test("finds a launcher through PATH", () => {
		const dir = mkdtempSync(join(tmpdir(), "nanopi-sandbox-"));
		try {
			expect(findExecutable("bwrap", { PATH: dir })).toBeUndefined();
			expect(detectSandbox({ ...DEFAULT_SANDBOX_CONFIG, engine: "sandbox-exec" }, { PATH: dir })).toMatchObject({
				available: false,
				kind: "sandbox-exec",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("sandbox command", () => {
	test("bwrap mounts the tree read-only and binds the writable roots", () => {
		const cwd = mkdtempSync(join(tmpdir(), "nanopi-sandbox-cwd-"));
		const home = mkdtempSync(join(tmpdir(), "nanopi-sandbox-home-"));
		try {
			const { argv } = buildSandboxCommand(DEFAULT_SANDBOX_CONFIG, { cwd, home }, bwrapAvailable);
			expect(argv.slice(0, 1)).toEqual(["/usr/bin/bwrap"]);
			expect(argv).toContain("--unshare-net");
			expect(argv.join(" ")).toContain(`--bind ${cwd} ${cwd}`);
			expect(argv.join(" ")).toContain(`--setenv HOME ${home}`);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("--network drops the network namespace", () => {
		const cwd = mkdtempSync(join(tmpdir(), "nanopi-sandbox-cwd-"));
		try {
			const { argv } = buildSandboxCommand(
				{ ...DEFAULT_SANDBOX_CONFIG, allowNetwork: true },
				{ cwd, home: cwd },
				bwrapAvailable,
			);
			expect(argv).not.toContain("--unshare-net");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("unavailable launcher throws instead of running bare", () => {
		expect(() =>
			buildSandboxCommand(
				DEFAULT_SANDBOX_CONFIG,
				{ cwd: "/", home: "/" },
				{
					available: false,
					reason: "bubblewrap not found",
				},
			),
		).toThrow("bubblewrap not found");
	});
});

describe("seatbelt profile", () => {
	// `(allow default)` permits the network too, so a profile that merely omits
	// `(allow network*)` still reaches it: macOS commands ran online while
	// describeSandboxCall reported a cut network.
	const profile = (allowNetwork: boolean): string => {
		const cwd = mkdtempSync(join(tmpdir(), "nanopi-seatbelt-"));
		try {
			const { argv } = buildSandboxCommand(
				{ ...DEFAULT_SANDBOX_CONFIG, allowNetwork },
				{ cwd, home: cwd },
				{ available: true, kind: "sandbox-exec", launcher: "/usr/bin/sandbox-exec" },
			);
			return argv[argv.indexOf("-p") + 1] ?? "";
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	};

	test("denies the network explicitly unless it is allowed", () => {
		expect(profile(false)).toContain("(deny network*)");
		expect(profile(true)).not.toContain("network");
	});
});

describe("shellQuote", () => {
	test("quotes spaces and embedded single quotes", () => {
		expect(shellQuote("ls -la")).toBe("'ls -la'");
		expect(shellQuote("echo 'hi'")).toBe(`'echo '\\''hi'\\'''`);
	});
});

describe("createSandboxedBashOperations", () => {
	test("wraps the command and keeps the caller's exec", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "nanopi-sandbox-cwd-"));
		const seen: string[] = [];
		let seenEnv: NodeJS.ProcessEnv | undefined;
		try {
			const backend = createSandboxedBashOperations({
				config: DEFAULT_SANDBOX_CONFIG,
				availability: bwrapAvailable,
				home: cwd,
				exec: async (command, _cwd, options) => {
					seen.push(command);
					seenEnv = options.env;
					return { exitCode: 0 };
				},
			});
			const result = await backend.exec("echo hi", cwd, {
				onData: () => {},
				env: { PATH: "/bin", HOME: "/real/home" },
			});
			expect(result).toEqual({ exitCode: 0 });
			expect(seen[0]).toContain(`/bin/sh -c 'echo hi'`);
			expect(seen[0]?.startsWith("'/usr/bin/bwrap'")).toBe(true);
			expect(seenEnv).toEqual({ PATH: "/bin", HOME: cwd });
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("sets HOME in env for sandbox-exec, whose profile cannot set env vars", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "nanopi-sandbox-exec-home-"));
		let seenEnv: NodeJS.ProcessEnv | undefined;
		try {
			const backend = createSandboxedBashOperations({
				config: DEFAULT_SANDBOX_CONFIG,
				availability: { available: true, kind: "sandbox-exec", launcher: "/usr/bin/sandbox-exec" },
				home: cwd,
				exec: async (_command, _cwd, options) => {
					seenEnv = options.env;
					return { exitCode: 0 };
				},
			});
			await backend.exec("echo hi", cwd, { onData: () => {}, env: { HOME: "/real/home" } });
			expect(seenEnv?.HOME).toBe(cwd);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("reports a missing launcher as a failed command, not a fallback", async () => {
		const chunks: string[] = [];
		const backend = createSandboxedBashOperations({
			config: DEFAULT_SANDBOX_CONFIG,
			availability: { available: false, reason: "bubblewrap not found" },
			home: "/tmp",
			exec: async () => {
				throw new Error("must not run");
			},
		});
		const result = await backend.exec("echo hi", "/tmp", { onData: (data) => chunks.push(data.toString()) });
		expect(result.exitCode).toBe(1);
		expect(chunks.join("")).toContain("sandbox unavailable");
	});
});

describe("describeSandboxCall", () => {
	test("mentions the cut network only for bash, which is the sandboxed tool", () => {
		expect(describeSandboxCall(DEFAULT_SANDBOX_CONFIG, "bash")).toBe("network blocked by sandbox");
		expect(describeSandboxCall(DEFAULT_SANDBOX_CONFIG, "powershell")).toBeUndefined();
		expect(describeSandboxCall(DEFAULT_SANDBOX_CONFIG, "read")).toBeUndefined();
		expect(describeSandboxCall({ ...DEFAULT_SANDBOX_CONFIG, allowNetwork: true }, "bash")).toBeUndefined();
	});
});

describe("sandboxIsUnattended", () => {
	test("treats headless modes as unattended", () => {
		expect(sandboxIsUnattended("print", false)).toBe(true);
		expect(sandboxIsUnattended("json", undefined)).toBe(true);
		expect(sandboxIsUnattended("rpc", false)).toBe(true);
	});

	test("keeps interactive and webui sessions attended", () => {
		expect(sandboxIsUnattended("tui", true)).toBe(false);
		expect(sandboxIsUnattended("webui", true)).toBe(false);
		expect(sandboxIsUnattended("tui", false)).toBe(false);
	});
});
