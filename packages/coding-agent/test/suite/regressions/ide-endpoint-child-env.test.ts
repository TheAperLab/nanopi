import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModuleApi, ModuleToolContext, ToolDefinition } from "../../../src/core/modules/types.ts";
import { type BashSpawnContext, createBashToolDefinition } from "../../../src/core/tools/bash.ts";
import subagentMini from "../../../src/modules/pi-subagent-mini/src/index.ts";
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

		for (let i = 0; i < 400 && !existsSync(envDump); i++) await new Promise((r) => setTimeout(r, 10));
		expect(readFileSync(envDump, "utf8")).toBe("unset");
	});
});
