import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubCloud } from "../src/cloud/github.ts";
import { authenticateCloud, readNetrcToken } from "../src/cloud/github-auth.ts";

const mocks = vi.hoisted(() => ({ gh: vi.fn(), stored: vi.fn(), device: vi.fn() }));
vi.mock("node:child_process", () => ({
	execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: mocks.gh }),
}));
vi.mock("../src/core/auth-storage.ts", () => ({ readStoredCredential: mocks.stored }));
vi.mock("@nanopi/pi-ai/utils/github-device-login", () => ({ loginGitHubDevice: mocks.device }));

const fakeGh = "gho_fake_cli_secret";
const fakeStored = "ghu_fake_provider_secret";
const fakeEnv = "gho_fake_environment_secret";
const signal = new AbortController().signal;
const task = { id: "task-1", sessions: [{ id: "session-1", environment_id: "environment-1" }] };
const cloudSession = {
	taskId: "task-1",
	environmentId: "environment-1",
	sessionId: "session-1",
	sessionUri: "ahp-session:/session-1",
};

describe("GitHub cloud credentials", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.stubEnv("GH_TOKEN", fakeEnv);
		vi.stubEnv("GITHUB_TOKEN", undefined);
		vi.stubEnv("COPILOT_GITHUB_TOKEN", undefined);
		vi.stubEnv("NETRC", "/invalid-netrc-path-for-test");
		mocks.gh.mockResolvedValue({ stdout: `${fakeGh}\n` });
		mocks.stored.mockReturnValue({ type: "oauth", refresh: fakeStored });
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	it.each([true, false])("lists selectable models from GitHub (picker flags present: %s)", async (showPicker) => {
		const github = new GitHubCloud(fakeGh);
		const fetch = vi.fn().mockResolvedValue(
			Response.json({
				data: [
					{ id: "picker", name: "Picker", model_picker_enabled: showPicker, policy: { state: "enabled" } },
					{ id: "hidden", name: "Enabled", policy: { state: "enabled" } },
					{ id: "disabled", model_picker_enabled: true, policy: { state: "disabled" } },
					{
						id: "no-tools",
						model_picker_enabled: true,
						policy: { state: "enabled" },
						capabilities: { supports: { tool_calls: false } },
					},
					{ id: "unconfigured", policy: { state: "unconfigured" } },
				],
			}),
		);
		vi.stubGlobal("fetch", fetch);
		await expect(github.listModels(signal)).resolves.toEqual(showPicker ? [{ id: "picker", name: "Picker" }] : []);
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			"https://api.githubcopilot.com/models",
			expect.objectContaining({
				method: "GET",
				redirect: "error",
				headers: expect.objectContaining({ Authorization: `Bearer ${fakeGh}` }),
			}),
		);
	});

	it("uses the stored gh login ahead of ENV and does not expose credentials in creation options", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ login: "owner" }))
			.mockResolvedValueOnce(Response.json(task, { status: 201 }));
		vi.stubGlobal("fetch", fetch);
		const { session } = await authenticateCloud({ repo: "owner/project" }, signal);
		expect(session.sessionUri).toBe("ahp-session:/session-1");
		expect(mocks.gh).toHaveBeenCalledWith("gh", ["auth", "token", "--hostname", "github.com"], expect.any(Object));
		expect(mocks.gh.mock.calls[0][2].env).not.toHaveProperty("GH_TOKEN");
		expect(mocks.stored).not.toHaveBeenCalled();
		expect(mocks.device).not.toHaveBeenCalled();
		for (const [, request] of fetch.mock.calls) {
			expect(request.headers.Authorization).toBe(`Bearer ${fakeGh}`);
			expect(request.redirect).toBe("error");
		}
		expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
			environment_id: "github-sandbox",
			repositories: [{ owner: "owner", name: "project" }],
		});
	});

	it("tries a saved GitHub user token before ENV after supported-app rejection", async () => {
		const calls: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, request: RequestInit) => {
				const credential = new Headers(request.headers).get("Authorization")?.slice(7);
				if (request.method === "GET") return Response.json({ login: "owner" });
				calls.push(credential ?? "");
				return credential === fakeEnv
					? Response.json(task, { status: 201 })
					: Response.json(
							{
								message: `sandbox sessions require a supported GitHub App or OAuth App token: ${credential}`,
							},
							{ status: 403 },
						);
			}),
		);
		await authenticateCloud({}, signal);
		expect(calls).toEqual([fakeGh, fakeStored, fakeEnv]);
	});

	it("prints the GitHub device URL and code when no credentials are available", async () => {
		mocks.gh.mockRejectedValue(new Error("No gh login"));
		mocks.stored.mockReturnValue(undefined);
		vi.stubEnv("GH_TOKEN", undefined);
		mocks.device.mockImplementation(async (_signal: AbortSignal, onCode: (code: string) => void) => {
			onCode("ABCD-1234");
			return fakeStored;
		});
		const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ login: "owner" }))
			.mockResolvedValueOnce(Response.json(task, { status: 201 }));
		vi.stubGlobal("fetch", fetch);
		const streams = [process.stdin, process.stdout];
		const originals = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
		try {
			for (const stream of streams) Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
			await authenticateCloud({}, signal);
			expect(output).toHaveBeenCalledWith(
				expect.stringContaining("https://github.com/login/device and enter ABCD-1234"),
			);
		} finally {
			output.mockRestore();
			for (const [index, stream] of streams.entries()) {
				const original = originals[index];
				if (original) Object.defineProperty(stream, "isTTY", original);
				else Reflect.deleteProperty(stream, "isTTY");
			}
		}
		expect(mocks.device).toHaveBeenCalledOnce();
		expect(fetch.mock.calls[1][1].headers.Authorization).toBe(`Bearer ${fakeStored}`);
	});

	it("does not retry a creation with a different account after an unrelated error", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ login: "owner" }))
			.mockResolvedValueOnce(Response.json({ message: fakeGh }, { status: 403 }));
		vi.stubGlobal("fetch", fetch);
		await expect(authenticateCloud({}, signal)).rejects.toThrow(/^Cloud sandbox creation failed \(HTTP 403\)\.$/u);
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("surfaces a repository refusal without creating a blank sandbox", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ login: "owner" }))
			.mockResolvedValueOnce(Response.json({ message: `repository access denied: ${fakeGh}` }, { status: 403 }));
		vi.stubGlobal("fetch", fetch);
		await expect(authenticateCloud({ repo: "NixOS/nixpkgs" }, signal)).rejects.toThrow(
			/^Cloud sandbox creation failed \(HTTP 403\)\. GitHub did not allow a cloud sandbox for this repository with the current login\.$/u,
		);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(JSON.parse(fetch.mock.calls[1][1].body).repositories).toEqual([{ owner: "NixOS", name: "nixpkgs" }]);
	});

	it("only reads GitHub machine entries from netrc", () => {
		expect(
			readNetrcToken(`default login account password default-secret
machine example.com login account password unrelated
macdef init
machine github.com login account password macro-secret

machine github.com login account password "${fakeEnv}" # comment`),
		).toBe(fakeEnv);
		expect(readNetrcToken(`machine example.com password ${fakeEnv}`)).toBeUndefined();
		expect(readNetrcToken("machine github.com login account password regular-password")).toBeUndefined();
	});

	it("uses .netrc after the environment credential is rejected", async () => {
		const directory = await mkdtemp(join(tmpdir(), "nanopi-cloud-auth-"));
		try {
			mocks.gh.mockResolvedValue({ stdout: "" });
			mocks.stored.mockReturnValue(undefined);
			const netrc = join(directory, ".netrc");
			const fakeNetrc = "gho_fake_netrc_secret";
			await writeFile(netrc, `machine github.com login user password ${fakeNetrc}\n`, { mode: 0o600 });
			vi.stubEnv("NETRC", netrc);
			const fetch = vi
				.fn()
				.mockResolvedValueOnce(Response.json({ message: fakeEnv }, { status: 401 }))
				.mockResolvedValueOnce(Response.json({ login: "owner" }))
				.mockResolvedValueOnce(Response.json(task, { status: 201 }));
			vi.stubGlobal("fetch", fetch);
			await authenticateCloud({}, signal);
			expect(fetch.mock.calls.map(([, request]) => request.headers.Authorization)).toEqual([
				`Bearer ${fakeEnv}`,
				`Bearer ${fakeNetrc}`,
				`Bearer ${fakeNetrc}`,
			]);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("tries the next login when the current one can read a task but cannot connect", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(Response.json(task))
			.mockResolvedValueOnce(Response.json({ message: fakeGh }, { status: 401 }))
			.mockResolvedValueOnce(Response.json(task))
			.mockResolvedValueOnce(
				Response.json({
					wps_endpoint: "https://example.webpubsub.azure.com/client/hubs/cloud",
					access_token: "relay-secret",
					encrypted_github_token: "copilot-sealed.v1.agent-secret",
					client_id: "client-1",
					groups: { to_host: "host", to_client: "client", broadcast: "broadcast" },
				}),
			);
		vi.stubGlobal("fetch", fetch);
		const { github, session, credentials } = await authenticateCloud({ resume: "task-1" }, signal);
		expect(session.taskId).toBe("task-1");
		expect(credentials?.clientId).toBe("client-1");
		expect(fetch.mock.calls[3][1].headers.Authorization).toBe(`Bearer ${fakeStored}`);
		expect(github.redact(`${fakeStored} relay-secret copilot-sealed.v1.agent-secret`)).toBe(
			"[redacted] [redacted] [redacted]",
		);
	});

	it("rejects an unexpected relay host before sending any connection credentials", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(Response.json(task))
			.mockResolvedValueOnce(
				Response.json({
					wps_endpoint: "https://webpubsub.azure.com.example.org/client/hubs/cloud",
					access_token: "relay-secret",
					encrypted_github_token: "copilot-sealed.v1.agent-secret",
					client_id: "client-1",
					groups: { to_host: "host", to_client: "client", broadcast: "broadcast" },
				}),
			);
		vi.stubGlobal("fetch", fetch);
		const client = new GitHubCloud(fakeGh);
		const session = await client.resume("task-1", signal);
		await expect(client.connect(session, signal)).rejects.toThrow(
			/^GitHub returned an unexpected sandbox relay endpoint\.$/u,
		);
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("lists recent interactive sandbox tasks from the chat and repository collections", async () => {
		const task = { remote_steerable: true, current_environment: { kind: "managed-sandbox" } };
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(
				Response.json({
					tasks: [
						{ ...task, id: "chat", name: "Cloud chat" },
						{ ...task, id: "archived", archived_at: "2026-01-01" },
					],
				}),
			)
			.mockResolvedValueOnce(
				Response.json({
					tasks: [
						{ ...task, id: "repo", updated_at: "2026-01-01", repository: { full_name: "owner/repo" } },
						{ ...task, id: "background", remote_steerable: false },
					],
				}),
			);
		vi.stubGlobal("fetch", fetch);
		const sessions = await new GitHubCloud(fakeGh).listSessions(signal);
		expect(sessions.map(({ id }) => id)).toEqual(["repo", "chat"]);
		expect(sessions[0]?.repository).toBe("owner/repo");
		expect(fetch.mock.calls.map(([url]) => url)).toEqual([
			"https://api.githubcopilot.com/agents/tasks?per_page=100&type=chat",
			"https://api.githubcopilot.com/agents/tasks?per_page=100&with_repo=true&include_environment_kinds=managed-sandbox",
		]);
	});

	it("uses the account credit counter and the latest single-session checkpoint in credit units", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(
				Response.json({
					token_based_billing: true,
					quota_snapshots: {
						chat: { credits_used: 32.5 },
						premium_interactions: { credits_used: "32.5", entitlement: 100, percent_remaining: 67.5 },
					},
				}),
			)
			.mockResolvedValueOnce(Response.json({ ...task, session_count: 1 }))
			.mockResolvedValueOnce(
				Response.json({
					total: 3,
					events: [
						{ type: "session.usage_checkpoint", data: { totalNanoAiu: 500_000_000 } },
						{ type: "assistant.usage", data: { cost: 3 } },
						{ type: "session.usage_checkpoint", data: { totalNanoAiu: 1_250_000_000 } },
					],
				}),
			);
		vi.stubGlobal("fetch", fetch);
		const client = new GitHubCloud(fakeGh);
		await expect(client.accountCredits(signal)).resolves.toEqual({ used: 32.5, limit: 100 });
		await expect(client.sessionCredits(cloudSession, signal)).resolves.toEqual({ used: 1.25 });
	});

	it.each([
		{ credits_used: 0, entitlement: 0, unlimited: false },
		{ credits_used: 0 },
		{ credits_used: 0, entitlement: 0, has_quota: false },
		{ credits_used: 20, entitlement: 200, token_based_billing: false },
	])("uses the chat credit balance when the premium bucket is inactive (%j)", async (premium) => {
		const fetch = vi.fn().mockResolvedValue(
			Response.json({
				token_based_billing: true,
				quota_snapshots: {
					chat: { credits_used: "5.6", entitlement: 200, has_quota: true },
					premium_interactions: premium,
				},
			}),
		);
		vi.stubGlobal("fetch", fetch);
		await expect(new GitHubCloud(fakeGh).accountCredits(signal)).resolves.toEqual({ used: 5.6, limit: 200 });
	});

	it("does not label legacy request quotas as AI credits", async () => {
		const fetch = vi.fn().mockResolvedValue(
			Response.json({
				quota_snapshots: { chat: { credits_used: 4, entitlement: 200, token_based_billing: false } },
			}),
		);
		vi.stubGlobal("fetch", fetch);
		await expect(new GitHubCloud(fakeGh).accountCredits(signal)).resolves.toEqual({});
	});

	it("counts only the latest credit report for each turn in the selected cloud session", async () => {
		const usage = (seq: number, turnId: string, nano: number, sessionId = cloudSession.sessionId) => ({
			seq,
			ns: "ahp",
			session_id: sessionId,
			environment_id: cloudSession.environmentId,
			payload: {
				data: {
					action: {
						type: "chat/usage",
						turnId,
						usage: {
							_meta: { "copilot.turnUsage": { totalNanoAiu: nano }, "copilot.usageDetail": { cost: 3 } },
						},
					},
				},
			},
		});
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ ...task, session_count: 2 }))
			.mockResolvedValueOnce(
				Response.json({
					total: 4,
					events: [
						usage(3, "turn-1", 700_000_000),
						usage(1, "turn-1", 100_000_000),
						usage(4, "turn-1", 50_000_000_000, "different-session"),
						usage(5, "turn-2", 300_000_000),
					],
				}),
			);
		vi.stubGlobal("fetch", fetch);
		await expect(new GitHubCloud(fakeGh).sessionCredits(cloudSession, signal)).resolves.toEqual({
			used: 1,
			reportedTurns: true,
		});
		expect(fetch.mock.calls[1][1].headers.Accept).toBe("application/vnd.github.ahp+json");
	});
});
