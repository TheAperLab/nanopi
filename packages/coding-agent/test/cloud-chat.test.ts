import { expect, it, vi } from "vitest";
import { CloudChat } from "../src/cloud/chat.ts";
import { GitHubCloud, type JsonObject } from "../src/cloud/github.ts";
import type * as Relay from "../src/cloud/relay.ts";

const open = vi.hoisted(() => vi.fn());
vi.mock("../src/cloud/relay.ts", async (original) => ({
	...(await original<typeof Relay>()),
	CloudRelay: { open },
}));

it("reads remote settings, uses server-confirmed changes, and sends shell commands and model selections to the host", async () => {
	const signal = new AbortController().signal;
	const session = {
		taskId: "task",
		environmentId: "env",
		sessionId: "session",
		sessionUri: "ahp-session:/session",
	};
	const channel = "ahp-chat:/chat";
	const relay = {
		request: vi
			.fn()
			.mockResolvedValueOnce({ protocolVersion: "1.0.0", terminalCommandPrefix: "!" })
			.mockResolvedValueOnce({})
			.mockResolvedValueOnce({
				snapshot: {
					fromSeq: 10,
					state: {
						lifecycle: "ready",
						title: "Initial cloud title",
						defaultChat: channel,
						config: {
							schema: {
								properties: {
									mode: { sessionMutable: true, enum: ["interactive", "plan"] },
									approvalMode: { sessionMutable: true, enum: ["manual", "assisted", "allow-all"] },
								},
							},
							values: {
								mode: "interactive",
								approvalMode: "assisted",
								effectiveApprovalMode: "assisted",
								availableApprovalModes: ["manual", "assisted"],
							},
						},
					},
				},
			})
			.mockResolvedValueOnce({
				snapshot: {
					fromSeq: 11,
					state: {
						turns: [
							{
								id: "previous",
								message: { text: "previous prompt", model: { id: "hidden-model" } },
								responseParts: [
									{
										kind: "error",
										error: {
											errorType: "query",
											message: 'Execution failed: Model "hidden-model" is not available.',
										},
									},
								],
								usage: {
									inputTokens: 1_200,
									outputTokens: 80,
									cacheReadTokens: 400,
									model: "hidden-model",
									contextInfo: {
										currentTokens: 32_000,
										tokenLimit: 128_000,
										systemTokens: 3_000,
										conversationTokens: 25_000,
										toolDefinitionsTokens: 4_000,
									},
								},
							},
						],
					},
				},
			})
			.mockResolvedValue({
				snapshot: {
					state: {
						agents: [
							{
								provider: "copilot",
								models: [
									{
										id: "test-model",
										name: "Host model",
										maxContextWindow: 200_000,
										maxPromptTokens: 180_000,
									},
									{ id: "prompt-only", name: "Prompt only", maxPromptTokens: 64_000 },
									{ id: "unbounded", name: "Unbounded" },
									{ id: "alias-window", name: "Alias", maxContextWindowTokens: 64_000 },
								],
							},
						],
					},
				},
			}),
		onAction: undefined as ((envelope: JsonObject) => void) | undefined,
		dispatch: vi.fn().mockReturnValue(1),
		close: vi.fn(),
	};
	open.mockResolvedValue(relay);
	const github = new GitHubCloud("test-token");
	const catalog = vi.spyOn(github, "listModels").mockResolvedValue([]);
	const chat = await CloudChat.open(
		github,
		session,
		{
			create: false,
			credentials: {
				relayUrl: new URL("wss://relay.example"),
				clientId: "client",
				sealedToken: "sealed",
				toHost: "host",
				toClient: "client",
				broadcast: "broadcast",
			},
			progress: vi.fn(),
		},
		signal,
	);
	try {
		expect(chat.supportsShell).toBe(true);
		await expect(chat.listModels(github, signal)).resolves.toEqual([
			{ id: "test-model", name: "Host model", maxContextWindow: 200_000, maxPromptTokens: 180_000 },
			{ id: "prompt-only", name: "Prompt only", maxPromptTokens: 64_000 },
			{ id: "unbounded", name: "Unbounded" },
			{ id: "alias-window", name: "Alias", maxContextWindow: 64_000 },
		]);
		expect(catalog).not.toHaveBeenCalled();
		// The model catalog is the only source of window limits for /context, so the
		// root-state field names have to be pinned here; a model that advertises only
		// the prompt allowance still reports one, and one that advertises neither is left out.
		await expect(chat.modelLimits(signal)).resolves.toEqual(
			new Map([
				["test-model", { maxContextWindow: 200_000, maxPromptTokens: 180_000 }],
				["prompt-only", { maxPromptTokens: 64_000 }],
				["alias-window", { maxContextWindow: 64_000 }],
			]),
		);
		expect(chat.turns.get("previous")).toMatchObject({
			stopReason: "error",
			errorMessage: '[query] Execution failed: Model "hidden-model" is not available.',
			usage: {
				input: 1_200,
				output: 80,
				cacheRead: 400,
				model: "hidden-model",
				context: {
					currentTokens: 32_000,
					tokenLimit: 128_000,
					systemTokens: 3_000,
					conversationTokens: 25_000,
					toolDefinitionsTokens: 4_000,
				},
			},
		});
		expect(chat.approvalModes).toEqual(["manual", "assisted"]);
		expect(() => chat.setApprovalMode("allow-all")).toThrow(/does not offer/);
		chat.setPlanMode(true);
		expect(chat.mode).toBe("interactive");
		expect(() => chat.send("write a plan")).toThrow(/confirm/);
		expect(relay.dispatch).toHaveBeenLastCalledWith(session.sessionUri, {
			type: "session/configChanged",
			config: { mode: "plan" },
		});
		relay.onAction?.({
			channel: session.sessionUri,
			serverSeq: 12,
			action: { type: "session/configChanged", config: { mode: "plan" } },
		});
		expect(chat.mode).toBe("plan");

		chat.setApprovalMode("manual");
		relay.onAction?.({
			channel: session.sessionUri,
			serverSeq: 13,
			origin: { clientId: "client", clientSeq: 1 },
			action: { type: "session/configChanged", config: { approvalMode: "manual" } },
			rejectionReason: "policy",
		});
		expect(chat.approvalMode).toBe("assisted");
		expect(chat.status()).toMatch(/rejected/);

		chat.send("!pwd", "test-model");
		const shell = relay.dispatch.mock.calls.at(-1)?.[1];
		expect(shell?.message).toEqual({ text: "!pwd", origin: { kind: "user" } });
		relay.onAction?.({
			channel,
			serverSeq: 14,
			action: {
				type: "chat/toolCallComplete",
				turnId: shell.turnId,
				toolCallId: "shell",
				result: { content: [{ type: "terminal", result: { preview: "/workspaces/test", exitCode: 0 } }] },
			},
		});
		relay.onAction?.({ channel, serverSeq: 15, action: { type: "chat/turnComplete", turnId: shell.turnId } });
		expect(chat.turns.get(shell.turnId)).toMatchObject({
			prompt: "!pwd",
			shellOutput: "/workspaces/test",
			shellExitCode: 0,
		});
		chat.onModelUnavailable = vi.fn();
		chat.send("write a plan", "test-model");
		expect(relay.dispatch).toHaveBeenLastCalledWith(
			channel,
			expect.objectContaining({
				message: { text: "write a plan", origin: { kind: "user" }, model: { id: "test-model" } },
			}),
		);
		const selected = relay.dispatch.mock.calls.at(-1)?.[1];
		relay.onAction?.({
			channel,
			serverSeq: 16,
			action: {
				type: "chat/error",
				turnId: selected.turnId,
				part: {
					error: {
						errorType: "query",
						message: 'Execution failed: Model "test-model" is not available.',
					},
				},
			},
		});
		expect(chat.onModelUnavailable).toHaveBeenCalledExactlyOnceWith("test-model");
		expect(chat.turns.get(selected.turnId)?.errorMessage).toBe(
			'[query] Execution failed: Model "test-model" is not available.',
		);
		chat.retry("auto");
		expect(relay.dispatch).toHaveBeenLastCalledWith(
			channel,
			expect.objectContaining({
				message: { text: "write a plan", origin: { kind: "user" }, model: { id: "auto" } },
			}),
		);
		const retry = relay.dispatch.mock.calls.at(-1)?.[1];
		relay.onAction?.({
			channel,
			serverSeq: 17,
			action: {
				type: "chat/error",
				turnId: retry.turnId,
				part: { resumable: true, error: { message: "Temporary error" } },
			},
		});
		const oldSize = chat.turns.size;
		chat.retry("auto");
		const resume = { type: "chat/turnResume", turnId: retry.turnId };
		expect(relay.dispatch).toHaveBeenLastCalledWith(channel, resume);
		relay.onAction?.({ channel, serverSeq: 18, action: resume, rejectionReason: "busy" });
		expect(chat.busy).toBe(false);
		expect(chat.turns.get(retry.turnId)?.errorMessage).toBe("Temporary error");
		chat.retry("auto");
		relay.onAction?.({ channel, serverSeq: 19, action: resume });
		expect(chat.activeTurnId).toBe(retry.turnId);
		expect(chat.turns.size).toBe(oldSize);
		expect(chat.turns.get(retry.turnId)?.errorMessage).toBeUndefined();
		const toolEvent = (serverSeq: number, action: JsonObject) =>
			relay.onAction?.({ channel, serverSeq, action: { turnId: retry.turnId, toolCallId: "inspect", ...action } });
		toolEvent(21, { type: "chat/responsePart", part: { kind: "markdown", id: "before", content: "Checking" } });
		toolEvent(22, { type: "chat/toolCallStart", toolName: "view", displayName: "Read files" });
		toolEvent(23, { type: "chat/toolCallDelta", content: '{"path":' });
		toolEvent(24, { type: "chat/toolCallDelta", content: '"README.md"}' });
		const parts = chat.turns.get(retry.turnId)?.parts;
		expect(parts?.get("inspect")).toMatchObject({ input: '{"path":"README.md"}', status: "streaming" });
		toolEvent(25, { type: "chat/toolCallReady", confirmed: "not-needed", toolInput: '{"path":"README.md"}' });
		toolEvent(26, { type: "chat/toolCallContentChanged", content: [{ type: "text", text: "Reading" }] });
		expect(parts?.get("inspect")).toMatchObject({ output: "Reading", status: "running" });
		toolEvent(27, { type: "chat/toolCallComplete", result: { success: false, error: { message: "Read failed" } } });
		toolEvent(28, {
			type: "chat/responsePart",
			part: { kind: "markdown", id: "after", content: "Couldn't read it" },
		});
		expect([...(parts?.keys() ?? [])]).toEqual(["before", "inspect", "after"]);
		expect(parts?.get("inspect")).toMatchObject({ status: "completed", output: "Read failed", isError: true });

		// A live session reports usage only through chat/usage actions; the snapshot
		// field covers resumed turns.
		relay.onAction?.({
			channel,
			serverSeq: 29,
			action: {
				type: "chat/usage",
				turnId: shell.turnId,
				usage: { inputTokens: 250, outputTokens: 40, cacheReadTokens: 1_000, model: "test-model" },
			},
		});
		expect(chat.turns.get(shell.turnId)?.usage).toEqual({
			input: 250,
			output: 40,
			cacheRead: 1_000,
			model: "test-model",
		});

		expect(chat.title).toBe("Initial cloud title");
		chat.setTitle("Renamed cloud session");
		const rename = { type: "session/titleChanged", title: "Renamed cloud session" };
		expect(relay.dispatch).toHaveBeenLastCalledWith(session.sessionUri, rename);
		expect(chat.title).toBe("Initial cloud title");
		relay.onAction?.({ channel: session.sessionUri, serverSeq: 20, action: rename });
		expect(chat.title).toBe("Renamed cloud session");
	} finally {
		chat.close();
	}
});
