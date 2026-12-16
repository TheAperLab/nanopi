import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@nanopi/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import type { SessionStartEvent } from "../src/index.ts";

function git(cwd: string, args: string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
	return (result.stdout ?? "").trim();
}

describe("/newtree runtime cwd", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		while (cleanups.length > 0) cleanups.pop()?.();
	});

	it("creates the replacement session at the worktree cwd with cwd-bound services", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "nanopi-newtree-runtime-"));
		git(tempDir, ["init", "-q"]);
		git(tempDir, ["config", "user.email", "test@example.com"]);
		git(tempDir, ["config", "user.name", "Test"]);
		git(tempDir, ["config", "commit.gpgsign", "false"]);
		writeFileSync(join(tempDir, "AGENTS.md"), "# repo\n");
		git(tempDir, ["add", "AGENTS.md"]);
		git(tempDir, ["commit", "-qm", "init"]);
		const worktree = join(tmpdir(), `nanopi-newtree-runtime-wt-${Date.now()}`);
		git(tempDir, ["worktree", "add", "--detach", worktree, "HEAD"]);

		cleanups.push(() => {
			git(tempDir, ["worktree", "remove", "--force", worktree]);
			rmSync(tempDir, { recursive: true, force: true });
		});

		const faux = registerFauxProvider();
		faux.setResponses([fauxAssistantMessage("one")]);
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await ModelRuntime.create({
			credentials: authStorage,
			modelsPath: join(tempDir, "models.json"),
		});
		const model = faux.getModel();
		modelRuntime.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			api: model.api,
			models: [
				{
					id: model.id,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					baseUrl: model.baseUrl,
				},
			],
		});
		const runtimeOptions = {
			agentDir: tempDir,
			modelRuntime,
			resourceLoaderOptions: { modules: [], noSkills: true, noPromptTemplates: true, noThemes: true },
		};
		const starts: SessionStartEvent[] = [];
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			if (sessionStartEvent) starts.push(sessionStartEvent);
			const services = await createAgentSessionServices({ ...runtimeOptions, cwd });
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: faux.getModel(),
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.create(tempDir),
		});
		cleanups.push(() => runtime.dispose());
		cleanups.push(() => faux.unregister());
		await runtime.session.bindModules({});

		await runtime.session.prompt("hello");
		const previousSessionFile = runtime.session.sessionFile;
		const result = await runtime.newSession({ cwdOverride: worktree });
		expect(result.cancelled).toBe(false);
		expect(runtime.cwd).toBe(worktree);
		expect(runtime.services.cwd).toBe(worktree);
		expect(runtime.session.sessionManager.getCwd()).toBe(worktree);
		expect(runtime.session.sessionFile).not.toBe(previousSessionFile);
		expect(starts.at(-1)).toMatchObject({ type: "session_start", reason: "new", previousSessionFile });
	});
});
