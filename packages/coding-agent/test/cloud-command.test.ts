import type * as Tui from "@nanopi/pi-tui";
import { expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { runCloudCommand } from "../src/cli/cloud-command.ts";
import * as repository from "../src/cloud/repository.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";

const mocks = vi.hoisted(() => ({
	terminal: undefined as VirtualTerminal | undefined,
	open: vi.fn(),
	authenticate: vi.fn(),
}));

vi.mock("@nanopi/pi-tui", async (original) => ({
	...(await original<typeof Tui>()),
	ProcessTerminal: class extends VirtualTerminal {
		constructor() {
			super(96, 30);
			mocks.terminal = this;
		}
	},
}));
vi.mock("../src/cloud/github-auth.ts", () => ({
	authenticateCloud: mocks.authenticate,
}));
vi.mock("../src/cloud/chat.ts", () => ({ CloudChat: { open: mocks.open } }));
vi.mock("../src/core/settings-manager.ts", () => ({
	SettingsManager: {
		create: () => ({
			getShowHardwareCursor: () => false,
			getEditorPaddingX: () => 1,
			getAutocompleteMaxVisible: () => 5,
		}),
	},
}));

it("mounts the cloud composer only on readiness and restores its draft on reconnection", async () => {
	mocks.authenticate.mockResolvedValue({
		github: {
			redact: (text: string) => text,
			accountCredits: async () => ({ used: 30.25, limit: 100 }),
			sessionCredits: async () => ({ used: 1.5 }),
			listModels: async () => [{ id: "model-1", name: "Test cloud model" }],
		},
		session: { taskId: "test-task" },
	});
	const discover = vi.spyOn(repository, "detectGitHubRepository").mockResolvedValue("NixOS/nixpkgs");
	const closed = Promise.withResolvers<void>();
	const chat = {
		closed: closed.promise,
		status: () => "Cloud conversation ready",
		transcript: () => "",
		close: vi.fn(),
		cancel: vi.fn(),
		send: vi.fn(),
		supportsShell: true,
		mode: "interactive",
		approvalMode: "assisted",
		requestedApprovalMode: "assisted",
		approvalModes: ["assisted", "manual", "allow-all"],
		setPlanMode: vi.fn(),
		setApprovalMode: vi.fn(),
	};
	const initial = Promise.withResolvers<typeof chat>();
	const reconnect = Promise.withResolvers<typeof chat>();
	mocks.open.mockReset().mockReturnValueOnce(initial.promise).mockReturnValueOnce(reconnect.promise);
	const screen = async () => (await mocks.terminal?.flushAndGetViewport())?.join("\n") ?? "";
	const streams = [process.stdin, process.stdout];
	const isTTY = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
	for (const stream of streams) Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
	const localKeys = vi.spyOn(KeybindingsManager, "create").mockReturnValue(new KeybindingsManager());
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	const command = runCloudCommand([], false);
	try {
		await vi.waitFor(async () => expect(await screen()).toContain("Connecting to cloud chat"));
		const terminal = mocks.terminal;
		if (!terminal) throw new Error("Cloud command did not start the terminal");
		expect(mocks.authenticate).toHaveBeenCalledExactlyOnceWith(
			{ repo: "NixOS/nixpkgs", resume: undefined },
			expect.any(AbortSignal),
		);
		expect(mocks.open).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			expect.objectContaining({ repo: "NixOS/nixpkgs" }),
			expect.any(AbortSignal),
		);
		terminal.sendInput("/");
		expect(await screen()).not.toMatch(/Type anything|Disconnect from the cloud session/u);

		initial.resolve(chat);
		await vi.waitFor(async () => expect(await screen()).toContain("Type anything..."));
		terminal.sendInput("/");
		await vi.waitFor(async () => {
			expect(await screen()).toContain("Disconnect from the cloud session");
			expect(await screen()).toContain("Approve the pending cloud tool");
			expect(await screen()).toContain("Deny the pending cloud tool");
			expect(await screen()).toContain("Show account and session AI credit usage");
		});
		terminal.sendInput("\x1b");
		expect(chat.cancel).not.toHaveBeenCalled();
		terminal.sendInput("\x03");
		terminal.sendInput("/usage");
		terminal.sendInput("\r");
		await vi.waitFor(async () => {
			expect(await screen()).toContain("GitHub Copilot AI Credits");
			expect(await screen()).toContain("30.25 / 100 AI credits used");
			expect(await screen()).toContain("1.5 AI credits used");
		});
		expect(chat.send).not.toHaveBeenCalled();
		terminal.sendInput("\x1b");
		await vi.waitFor(async () => expect(await screen()).not.toContain("GitHub Copilot AI Credits"));
		terminal.sendInput("/plan");
		terminal.sendInput("\r");
		expect(chat.setPlanMode).toHaveBeenCalledWith(true);
		terminal.sendInput("/yolo");
		terminal.sendInput("\r");
		expect(chat.setApprovalMode).toHaveBeenCalledWith("allow-all");
		terminal.sendInput("/permissions manual");
		terminal.sendInput("\r");
		expect(chat.setApprovalMode).toHaveBeenLastCalledWith("manual");
		terminal.sendInput("/model model-1");
		terminal.sendInput("\r");
		await vi.waitFor(async () => expect(await screen()).toContain("Model: model-1"));
		terminal.sendInput("!pwd");
		expect(await screen()).toContain("$ pwd");
		terminal.sendInput("\x03");
		terminal.sendInput("draft to keep");

		closed.resolve();
		await vi.waitFor(async () => expect(await screen()).toContain("Reopening the cloud session"));
		expect(await screen()).not.toContain("draft to keep");
		terminal.sendInput("should not enter the draft");
		reconnect.resolve({ ...chat, closed: new Promise<void>(() => {}) });
		await vi.waitFor(async () => expect(await screen()).toContain("draft to keep"), { timeout: 3000 });
		expect(await screen()).not.toContain("should not enter the draft");
		terminal.sendInput("\r");
		expect(chat.send).toHaveBeenCalledExactlyOnceWith("draft to keep", "model-1");
		terminal.sendInput("/exit");
		terminal.sendInput("\r");
		await command;
	} finally {
		initial.resolve(chat);
		reconnect.resolve(chat);
		process.emit("SIGINT");
		await command;
		stderr.mockRestore();
		localKeys.mockRestore();
		discover.mockRestore();
		for (const [index, stream] of streams.entries()) {
			const original = isTTY[index];
			if (original) Object.defineProperty(stream, "isTTY", original);
			else Reflect.deleteProperty(stream, "isTTY");
		}
	}
});
