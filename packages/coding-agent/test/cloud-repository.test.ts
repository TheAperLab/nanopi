import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CloudChat } from "../src/cloud/chat.ts";
import { GitHubCloud } from "../src/cloud/github.ts";
import type * as Relay from "../src/cloud/relay.ts";
import { AhpError } from "../src/cloud/relay.ts";
import { detectGitHubRepository, githubRepositoryFromRemote } from "../src/cloud/repository.ts";

const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("../src/cloud/relay.ts", async (original) => ({
	...(await original<typeof Relay>()),
	CloudRelay: { open: mocks.open },
}));

it.each([
	["https://user:temporary-secret@github.com/NixOS/nixpkgs.git", "NixOS/nixpkgs"],
	["git@github.com:NixOS/nixpkgs.git", "NixOS/nixpkgs"],
	["ssh://git@github.com/NixOS/nixpkgs.git", "NixOS/nixpkgs"],
	["https://github.com.example.org/NixOS/nixpkgs.git", undefined],
	["file:///home/github.com/NixOS/nixpkgs.git", undefined],
])("identifies the repository from %s", (url, expected) => {
	expect(githubRepositoryFromRemote(url)).toBe(expected);
});

it("uses the sole remote, origin, or the branch's configured remote inside a real checkout", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "nanopi-cloud-repository-"));
	const signal = new AbortController().signal;
	const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
	try {
		await expect(detectGitHubRepository(cwd, signal)).resolves.toBeUndefined();
		git("init", "-b", "topic");
		git("remote", "add", "upstream", "git@github.com:NixOS/nixpkgs.git");
		await expect(detectGitHubRepository(cwd, signal)).resolves.toBe("NixOS/nixpkgs");
		git("remote", "add", "origin", "https://github.com/my-user/nixpkgs.git");
		await expect(detectGitHubRepository(cwd, signal)).resolves.toBe("my-user/nixpkgs");
		git("config", "branch.topic.remote", "upstream");
		await expect(detectGitHubRepository(cwd, signal)).resolves.toBe("NixOS/nixpkgs");
		git("remote", "set-url", "upstream", "https://example.org/another/project.git");
		await expect(detectGitHubRepository(cwd, signal)).resolves.toBeUndefined();
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

it.each([true, false])(
	"uses the remote checkout as the chat workspace (already provisioned: %s)",
	async (alreadyProvisioned) => {
		const signal = new AbortController().signal;
		const repo = "NixOS/nixpkgs";
		const session = {
			taskId: "task-1",
			environmentId: "env-1",
			sessionId: "session-1",
			sessionUri: "ahp-session:/session-1",
		};
		const project = {
			id: "project-1",
			remoteUrl: `https://github.com/${repo}.git`,
			path: "/workspaces/nixpkgs",
			git: true,
			status: "ready",
		};
		const request = vi
			.fn()
			.mockResolvedValueOnce({ protocolVersion: "1.0.0" })
			.mockResolvedValueOnce({})
			.mockRejectedValueOnce(new AhpError("subscribe", -32001))
			.mockResolvedValueOnce({
				snapshot: { state: { config: { values: { copilot: { projects: alreadyProvisioned ? [project] : [] } } } } },
			});
		if (!alreadyProvisioned) request.mockResolvedValueOnce({ project });
		request
			.mockResolvedValueOnce({})
			.mockResolvedValueOnce({ snapshot: { state: { lifecycle: "ready", defaultChat: "ahp-chat:/chat-1" } } })
			.mockResolvedValueOnce({ snapshot: { state: { turns: [] } } });
		mocks.open.mockResolvedValue({ request, close: vi.fn() });
		const github = new GitHubCloud("fake-token");
		const credentials = {
			relayUrl: new URL("wss://example.invalid"),
			clientId: "client-1",
			sealedToken: "sealed",
			toHost: "host",
			toClient: "client",
			broadcast: "broadcast",
		};
		const chat = await CloudChat.open(
			github,
			session,
			{ create: true, repo, credentials, progress: vi.fn() },
			signal,
		);
		if (alreadyProvisioned)
			expect(request).not.toHaveBeenCalledWith("extensions/cloneProject", expect.anything(), signal);
		else
			expect(request).toHaveBeenCalledWith(
				"extensions/cloneProject",
				{ url: `https://github.com/${repo}`, depth: 1 },
				expect.any(AbortSignal),
			);
		expect(request).toHaveBeenCalledWith(
			"createSession",
			{ channel: session.sessionUri, provider: "copilot", workingDirectories: ["file:///workspaces/nixpkgs"] },
			signal,
		);
		chat.close();
	},
);
