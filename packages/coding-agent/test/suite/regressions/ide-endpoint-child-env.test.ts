import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModuleApi, ModuleToolContext, ToolDefinition } from "../../../src/core/modules/types.ts";
import { clearConfigValueCache, resolveConfigValueUncached } from "../../../src/core/resolve-config-value.ts";
import { type BashSpawnContext, createBashToolDefinition } from "../../../src/core/tools/bash.ts";
import { createFindToolDefinition } from "../../../src/core/tools/find.ts";
import { createGrepToolDefinition } from "../../../src/core/tools/grep.ts";
import subagentMini from "../../../src/modules/pi-subagent-mini/src/index.ts";
import { runCheck } from "../../../src/modules/pi-subagent-mini/src/worktree.ts";
import { withoutSessionEnv } from "../../../src/utils/child-process.ts";
import { createHarness, type Harness } from "../harness.ts";

/**
 * Regression for #1125: the editor channel's capability URL must not travel
 * with the session it was issued to.
 *
 * `NANOPI_IDE_ENDPOINT` is `http://127.0.0.1:<port>/?token=<uuid>`, and the
 * token is the whole check the editor shell does on `GET /ide/context`. A shell
 * command, a subagent and every other child the session spawns would otherwise
 * inherit it: a subagent would pull the parent window's open files into its own
 * `<ide_context>`, and the model's own commands would carry the token in their
 * environment. The session's own metadata (`NANOPI_SESSION_ID` and friends) is
 * the same leak at a smaller scale: an inherited copy makes a nested nanopi look
 * like a continuation of its parent.
 */

const ENDPOINT = "http://127.0.0.1:41001/?token=abcdef01-2345-6789-abcd-ef0123456789";

describe("session env does not leak into children", () => {
	it("drops the editor channel and the session metadata, keeping the rest", () => {
		const env = withoutSessionEnv({
			NANOPI_IDE_ENDPOINT: ENDPOINT,
			NANOPI_SESSION_ID: "parent",
			NANOPI_SESSION_FILE: "/tmp/parent.jsonl",
			NANOPI_PROVIDER: "anthropic",
			NANOPI_MODEL: "claude",
			NANOPI_REASONING_LEVEL: "high",
			NANOPI_OFFLINE: "1",
			PATH: "/usr/bin",
		});
		expect(env).toEqual({ NANOPI_OFFLINE: "1", PATH: "/usr/bin" });
	});

	it("a bash command sees no inherited editor endpoint, exposed session env or not", async () => {
		const previous = process.env.NANOPI_IDE_ENDPOINT;
		process.env.NANOPI_IDE_ENDPOINT = ENDPOINT;
		const captured: Array<NodeJS.ProcessEnv> = [];
		const hook = (ctx: BashSpawnContext) => {
			captured.push(ctx.env);
			return ctx;
		};
		const tool = createBashToolDefinition(process.cwd(), { spawnHook: hook });
		const optedOut = createBashToolDefinition(process.cwd(), { exposeSessionEnvironment: false, spawnHook: hook });
		try {
			const ctx = {
				cwd: process.cwd(),
				sessionManager: {
					getSessionId: () => "session-1",
					getSessionFile: () => undefined,
				},
			} as unknown as ModuleToolContext;
			await tool.execute("bash-env", { command: "true" }, undefined, undefined, ctx);
			await optedOut.execute("bash-no-env", { command: "true" }, undefined, undefined, ctx);
			expect(captured).toHaveLength(2);
			for (const env of captured) expect(env.NANOPI_IDE_ENDPOINT).toBeUndefined();
		} finally {
			if (previous === undefined) delete process.env.NANOPI_IDE_ENDPOINT;
			else process.env.NANOPI_IDE_ENDPOINT = previous;
		}
	});
});

type SubagentTool = ToolDefinition<never, unknown, never>;

describe("a subagent child does not inherit the parent's editor channel", () => {
	const cleanups: (() => void)[] = [];

	afterEach(() => {
		while (cleanups.length > 0) cleanups.pop()?.();
	});

	it("spawns the child without NANOPI_IDE_ENDPOINT", async () => {
		const previous = process.env.NANOPI_IDE_ENDPOINT;
		process.env.NANOPI_IDE_ENDPOINT = ENDPOINT;
		cleanups.push(() => {
			if (previous === undefined) delete process.env.NANOPI_IDE_ENDPOINT;
			else process.env.NANOPI_IDE_ENDPOINT = previous;
		});

		const dir = mkdtempSync(join(tmpdir(), "nanopi-subagent-env-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const envDump = join(dir, "env.txt");
		const child = join(dir, "child.sh");
		writeFileSync(
			child,
			`#!/bin/sh\nprintf '%s' "\${NANOPI_IDE_ENDPOINT-unset}" > ${JSON.stringify(envDump)}\n` +
				`echo '{"type":"message_end","message":{"role":"assistant","stopReason":"endTurn","content":[{"type":"text","text":"ok"}]}}'\n`,
		);
		chmodSync(child, 0o755);

		const captured: { tool?: SubagentTool } = {};
		const harness: Harness = await createHarness({
			modules: [
				{
					name: "pi-subagent-mini",
					factory: (nanopi: ModuleApi) => {
						const registerTool = nanopi.registerTool.bind(nanopi);
						nanopi.registerTool = (definition) => {
							if (definition.name === "subagent") captured.tool = definition as unknown as SubagentTool;
							registerTool(definition);
						};
						subagentMini(nanopi);
					},
				},
			],
		});
		cleanups.push(() => harness.cleanup());
		if (!captured.tool) throw new Error("subagent tool was not registered");

		const ctx = {
			cwd: harness.tempDir,
			ui: { setWidget: () => {}, setStatus: () => {} },
			model: harness.getModel(),
			getAgentDir: () => join(harness.tempDir, "agent"),
			isProjectTrusted: () => true,
			resolveHostEntry: () => ({ cmd: child, args: [] }),
			sessionManager: harness.sessionManager,
		} as never;
		await captured.tool.execute(
			"call-1",
			{ action: "spawn", task: "Task: read env" } as never,
			undefined,
			undefined,
			ctx,
		);

		let dumped = "";
		for (let i = 0; i < 400; i++) {
			if (existsSync(envDump)) {
				dumped = readFileSync(envDump, "utf8");
				// The shell creates the file on redirection before printf writes it.
				if (dumped.length > 0) break;
			}
			await new Promise((r) => setTimeout(r, 10));
		}
		expect(dumped).toBe("unset");
	});
});

/**
 * The other two spawn sites the capability reached: the `grep`/`find` tools'
 * ripgrep and fd children, and the `pnpm run check` the subagent's worktree gate
 * runs. A fake binary on `PATH` answers both by writing what it inherited.
 */
describe("tool and worktree children drop the editor channel", () => {
	const cleanups: (() => void)[] = [];

	afterEach(() => {
		while (cleanups.length > 0) cleanups.pop()?.();
	});

	/** Put the endpoint in this process's env and restore it after the test. */
	function setEndpointInParent(previous: string | undefined) {
		process.env.NANOPI_IDE_ENDPOINT = ENDPOINT;
		cleanups.push(() => {
			if (previous === undefined) delete process.env.NANOPI_IDE_ENDPOINT;
			else process.env.NANOPI_IDE_ENDPOINT = previous;
		});
	}

	it("grep's ripgrep and find's fd children run without NANOPI_IDE_ENDPOINT", async () => {
		if (process.platform === "win32") return;
		const previousPath = process.env.PATH;
		setEndpointInParent(process.env.NANOPI_IDE_ENDPOINT);
		const dir = mkdtempSync(join(tmpdir(), "nanopi-rg-fd-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const repo = join(dir, "repo");
		const fakeBin = join(dir, "bin");
		mkdirSync(repo, { recursive: true });
		mkdirSync(fakeBin, { recursive: true });
		writeFileSync(join(repo, "a.txt"), "needle\n");
		for (const name of ["rg", "fd"]) {
			const script = join(fakeBin, name);
			writeFileSync(
				script,
				`#!/bin/sh\nprintf '%s' "\${NANOPI_IDE_ENDPOINT-unset}" > "${join(dir, `${name}.env`)}"\n`,
			);
			chmodSync(script, 0o755);
		}
		process.env.PATH = `${fakeBin}:${previousPath ?? ""}`;
		cleanups.push(() => {
			process.env.PATH = previousPath;
		});

		const ctx = { cwd: repo } as Parameters<ReturnType<typeof createGrepToolDefinition>["execute"]>[4];
		await createGrepToolDefinition(repo).execute("grep-env", { pattern: "needle" }, undefined, undefined, ctx);
		await createFindToolDefinition(repo).execute("find-env", { pattern: "*" }, undefined, undefined, ctx);
		expect(readFileSync(join(dir, "rg.env"), "utf8")).toBe("unset");
		expect(readFileSync(join(dir, "fd.env"), "utf8")).toBe("unset");
	});

	it("a config `!command` value runs without NANOPI_IDE_ENDPOINT", () => {
		setEndpointInParent(process.env.NANOPI_IDE_ENDPOINT);
		clearConfigValueCache();
		cleanups.push(() => clearConfigValueCache());
		const command = "!node -e \"console.log(process.env.NANOPI_IDE_ENDPOINT ?? 'unset')\"";
		expect(resolveConfigValueUncached(command)).toBe("unset");
	});

	it("the subagent worktree gate's pnpm run check runs without NANOPI_IDE_ENDPOINT", () => {
		setEndpointInParent(process.env.NANOPI_IDE_ENDPOINT);
		const dir = mkdtempSync(join(tmpdir(), "nanopi-gate-env-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const script = "node -e \"require('fs').writeFileSync('gate-env.txt', String(process.env.NANOPI_IDE_ENDPOINT))\"";
		writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "fixture", scripts: { check: script } })}\n`);

		expect(runCheck(dir).status).toBe("passed");
		expect(readFileSync(join(dir, "gate-env.txt"), "utf8")).toBe("undefined");
	});
});
