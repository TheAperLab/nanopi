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
			.mockResolvedValueOnce({ snapshot: { fromSeq: 11, state: { turns: [] } } }),
		onAction: undefined as ((envelope: JsonObject) => void) | undefined,
		dispatch: vi.fn().mockReturnValue(1),
		close: vi.fn(),
	};
	open.mockResolvedValue(relay);
	const chat = await CloudChat.open(
		new GitHubCloud("test-token"),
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
		expect(chat.transcript()).toContain("Shell\n!pwd\n\nOutput\n/workspaces/test\nExit code: 0");

		chat.send("write a plan", "test-model");
		expect(relay.dispatch).toHaveBeenLastCalledWith(
			channel,
			expect.objectContaining({
				message: { text: "write a plan", origin: { kind: "user" }, model: { id: "test-model" } },
			}),
		);
	} finally {
		chat.close();
	}
});
