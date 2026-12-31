import type * as Tui from "@nanopi/pi-tui";
import { expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { runCloudCommand } from "../src/cli/cloud-command.ts";
import type * as Chat from "../src/cloud/chat.ts";
import type * as OpenAI from "../src/cloud/openai.ts";
import { RemoteHost } from "../src/cloud/remote-host/host.ts";
import * as repository from "../src/cloud/repository.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { theme } from "../src/modes/interactive/theme/theme.ts";

const mocks = vi.hoisted(() => ({
	terminal: undefined as VirtualTerminal | undefined,
	open: vi.fn(),
	authenticate: vi.fn(),
	connectOpenAI: vi.fn(),
	runDevin: vi.fn(),
	copy: vi.fn(),
	writes: [] as string[],
}));

vi.mock("@nanopi/pi-tui", async (original) => ({
	...(await original<typeof Tui>()),
	ProcessTerminal: class extends VirtualTerminal {
		constructor() {
			super(96, 30);
			mocks.terminal = this;
		}

		override write(data: string): void {
			mocks.writes.push(data);
			super.write(data);
		}
	},
}));
vi.mock("../src/cloud/github-auth.ts", () => ({
	authenticateCloud: mocks.authenticate,
}));
vi.mock("../src/cloud/openai.ts", async (original) => ({
	...(await original<typeof OpenAI>()),
	connectOpenAICloud: mocks.connectOpenAI,
}));
vi.mock("../src/cli/devin-cloud-command.ts", () => ({ runDevinCloud: mocks.runDevin }));
vi.mock("../src/utils/clipboard.ts", () => ({ copyToClipboard: mocks.copy }));
vi.mock("../src/cloud/chat.ts", async (original) => ({
	...(await original<typeof Chat>()),
	CloudChat: { open: mocks.open },
}));
vi.mock("../src/core/settings-manager.ts", () => ({
	SettingsManager: {
		create: () => ({
			getShowHardwareCursor: () => false,
			getEditorPaddingX: () => 1,
			getAutocompleteMaxVisible: () => 5,
			getTerminalCapabilityOverrides: () => ({}),
			getClearOnShrink: () => false,
			getOutputPad: () => 1,
			getCodeBlockIndent: () => "  ",
			getHideThinkingBlock: () => false,
		}),
	},
}));

it("requires an explicit cloud provider before authenticating", async () => {
	const previousExitCode = process.exitCode;
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		await runCloudCommand([], false);
		expect(error).toHaveBeenCalledWith(
			"--provider is required. Choose github-copilot, openai, devin, remote-host, or local.",
		);
		expect(process.exitCode).toBe(1);
		expect(mocks.authenticate).not.toHaveBeenCalled();
	} finally {
		process.exitCode = previousExitCode;
		error.mockRestore();
	}
});

it("dispatches the devin provider with --org and --resume options", async () => {
	mocks.runDevin.mockResolvedValueOnce(undefined);
	await runCloudCommand(["--provider=devin", "--org", "org-123"], false);
	expect(mocks.runDevin).toHaveBeenCalledWith({ org: "org-123", resume: undefined }, expect.any(AbortSignal));
	await runCloudCommand(["--provider=devin", "--resume", "devin-abc"], false);
	expect(mocks.runDevin).toHaveBeenLastCalledWith({ resume: "devin-abc", org: undefined }, expect.any(AbortSignal));
});

it.each([
	["local", undefined],
	["remote-host", undefined],
	["remote-host", true],
] as const)("connects and closes %s with passwordOnly=%s", async (provider, passwordOnly) => {
	const close = vi.fn();
	const target = { destination: "dev@host:/workspace", close } as unknown as RemoteHost;
	const connect = vi.spyOn(RemoteHost, "connect").mockResolvedValue(target);
	const runLocal = vi.fn(async () => {});
	const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	const stdout = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const previousExitCode = process.exitCode;
	const args = ["--provider", provider, "--host", "dev@host", "--cwd", "/workspace", "--resume", "session-123"];
	if (passwordOnly) args.push("--password");
	try {
		await runCloudCommand(args, false, undefined, runLocal);
		expect(connect).toHaveBeenCalledWith(
			{ host: "dev@host", cwd: "/workspace", passwordOnly },
			expect.any(AbortSignal),
		);
		expect(runLocal).toHaveBeenCalledWith(target, "session-123");
		expect(close).toHaveBeenCalledTimes(1);
		const controller = new AbortController();
		connect.mockImplementationOnce(async () => {
			controller.abort();
			return target;
		});
		await runCloudCommand(args, false, controller.signal, runLocal);
		expect(runLocal).toHaveBeenCalledOnce();
		expect(close).toHaveBeenCalledTimes(2);
		connect.mockRejectedValueOnce(new Error("Could not open an SSH connection to dev@host."));
		await runCloudCommand([`--provider=${provider}`, "--host=dev@host"], false, undefined, runLocal);
		expect(errors).toHaveBeenCalledWith("Could not open an SSH connection to dev@host.");
		expect(process.exitCode).toBe(1);
	} finally {
		process.exitCode = previousExitCode;
		if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
		else Reflect.deleteProperty(process.stdin, "isTTY");
		if (stdout) Object.defineProperty(process.stdout, "isTTY", stdout);
		else Reflect.deleteProperty(process.stdout, "isTTY");
		connect.mockRestore();
		stderr.mockRestore();
		errors.mockRestore();
	}
});

it.each([
	[[], "--provider remote-host requires --host user@host."],
	[["--host=dev@host", "--cwd="], "--cwd requires a remote directory."],
	[["--host=dev@host", "--repo=owner/repo"], "Use --host and --cwd to select an SSH workspace."],
	[["--host=dev@host", "--resume=../session"], "--resume requires a session ID."],
] as const)("rejects invalid remote-host options %j", async (args, message) => {
	const previous = process.exitCode;
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const connect = vi.spyOn(RemoteHost, "connect").mockRejectedValue(new Error("unexpected connection"));
	try {
		await runCloudCommand(["--provider=remote-host", ...args], false);
		expect(error).toHaveBeenCalledWith(message);
		expect(connect).not.toHaveBeenCalled();
	} finally {
		process.exitCode = previous;
		error.mockRestore();
		connect.mockRestore();
	}
});

it("rejects --password for hosted providers", async () => {
	const previousExitCode = process.exitCode;
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	mocks.runDevin.mockClear();
	try {
		await runCloudCommand(["--provider=devin", "--password"], false);
		expect(error).toHaveBeenCalledWith("--password requires --provider remote-host or local.");
		expect(process.exitCode).toBe(1);
		expect(mocks.runDevin).not.toHaveBeenCalled();
	} finally {
		process.exitCode = previousExitCode;
		error.mockRestore();
	}
});

it.each(["openai", "github-copilot"])("rejects --org for %s before authenticating", async (provider) => {
	const previousExitCode = process.exitCode;
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	mocks.connectOpenAI.mockClear();
	mocks.authenticate.mockClear();
	try {
		await runCloudCommand(["--provider", provider, "--org", "org-123"], false);
		expect(error).toHaveBeenCalledWith("--org requires --provider devin.");
		expect(process.exitCode).toBe(1);
		expect(mocks.connectOpenAI).not.toHaveBeenCalled();
		expect(mocks.authenticate).not.toHaveBeenCalled();
	} finally {
		process.exitCode = previousExitCode;
		error.mockRestore();
	}
});

it("renders OpenAI Cloud in the nanopi composer and displays live output", async () => {
	const controller = new AbortController();
	const reply = Promise.withResolvers<OpenAI.OpenAICloudEvent>();
	const send = vi.fn(async () => ({ id: "turn", status: 4, error: "" }));
	const close = vi.fn();
	const open = vi.fn(async () => ({ id: "session-id", model: "cloud-model" }));
	mocks.connectOpenAI.mockResolvedValueOnce({
		open,
		send,
		close,
		async *events(_id: string, signal: AbortSignal, ready: () => void) {
			ready();
			yield await reply.promise;
			if (!signal.aborted)
				await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
		},
	});
	const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	const stdout = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
	const localKeys = vi.spyOn(KeybindingsManager, "create").mockReturnValue(new KeybindingsManager());
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	const command = runCloudCommand(["--provider=openai", "--env", "saved-env"], false, controller.signal);
	const event: OpenAI.OpenAICloudEvent = { kind: "text", turnId: "turn", itemId: "reply", delta: "OpenAI response" };
	try {
		const screen = async () => (await mocks.terminal?.flushAndGetViewport())?.join("\n") ?? "";
		await vi.waitFor(async () => expect(await screen()).toContain("OpenAI Cloud · cloud-model"));
		expect(open).toHaveBeenCalledWith(expect.objectContaining({ env: "saved-env" }), expect.any(AbortSignal));
		const terminal = mocks.terminal;
		if (!terminal) throw new Error("OpenAI Cloud did not start the nanopi terminal");
		terminal.sendInput("List the files");
		terminal.sendInput("\r");
		await vi.waitFor(() =>
			expect(send).toHaveBeenCalledWith("session-id", "List the files", expect.any(AbortSignal)),
		);
		reply.resolve(event);
		await vi.waitFor(async () => expect(await screen()).toContain("OpenAI response"));
		terminal.sendInput("/exit");
		terminal.sendInput("\r");
		await command;
		expect(close).toHaveBeenCalledOnce();
	} finally {
		reply.resolve(event);
		controller.abort();
		await command;
		stderr.mockRestore();
		localKeys.mockRestore();
		if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
		else Reflect.deleteProperty(process.stdin, "isTTY");
		if (stdout) Object.defineProperty(process.stdout, "isTTY", stdout);
		else Reflect.deleteProperty(process.stdout, "isTTY");
		mocks.terminal = undefined;
	}
});

it("mounts the cloud composer only on readiness and restores its draft on reconnection", async () => {
	const selectedSession = { taskId: "another-task", repository: "owner/remote" };
	const resume = vi.fn().mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValueOnce(selectedSession);
	mocks.authenticate.mockResolvedValue({
		github: {
			redact: (text: string) => text.replaceAll("relay-secret", "[redacted]"),
			accountCredits: async () => ({ used: 30.25, limit: 100 }),
			sessionCredits: async () => ({ used: 1.5 }),
			listSessions: async () => [
				{ id: selectedSession.taskId, title: "Another hosted chat", repository: selectedSession.repository },
			],
			resume,
		},
		session: { taskId: "test-task" },
	});
	const discover = vi.spyOn(repository, "detectGitHubRepository").mockResolvedValue("NixOS/nixpkgs");
	const closed = Promise.withResolvers<void>();
	const chat = {
		closed: closed.promise,
		status: () => "Cloud conversation ready",
		turns: new Map<string, Chat.CloudTurn>([
			[
				"failed-turn",
				{
					id: "failed-turn",
					prompt: "**Test prompt**",
					parts: new Map([
						["text", { kind: "markdown", text: "**Partial reply**" }],
						["secret", { kind: "markdown", text: "relay-secret" }],
						[
							"tool",
							{
								kind: "tool",
								name: "inspect",
								label: "Inspect workspace",
								input: '{"path":"relay-secret"}',
								output: "File found",
								status: "completed",
							},
						],
						[
							"view",
							{
								kind: "tool",
								name: "view",
								label: "View file",
								input: '{"path":"notes.txt","view_range":[2,4]}',
								output: "Expanded file contents",
								status: "completed",
							},
						],
					]),
					stopReason: "error",
					errorMessage: "[query] Model unavailable (relay-secret)",
					usage: { input: 12_000, output: 800, cacheRead: 4_000, model: "model-1" },
				},
			],
		]),
		activeTurnId: "",
		title: "Test hosted session",
		close: vi.fn(),
		cancel: vi.fn(),
		send: vi.fn(),
		listModels: async () => [{ id: "model-1", name: "Test cloud model" }],
		modelLimits: async () => new Map([["model-1", { maxContextWindow: 200_000 }]]),
		onChange: undefined as (() => void) | undefined,
		onModelUnavailable: undefined as ((model: string) => void) | undefined,
		supportsShell: true,
		mode: "interactive",
		approvalMode: "assisted",
		requestedApprovalMode: "assisted",
		approvalModes: ["assisted", "manual", "allow-all"],
		setPlanMode: vi.fn(),
		setApprovalMode: vi.fn(),
		setTitle: vi.fn(),
		retry: vi.fn(),
	};
	const initial = Promise.withResolvers<typeof chat>();
	const reconnect = Promise.withResolvers<typeof chat>();
	const resumed = {
		...chat,
		closed: new Promise<void>(() => {}),
		turns: new Map<string, Chat.CloudTurn>(),
		send: vi.fn(),
	};
	mocks.open
		.mockReset()
		.mockReturnValueOnce(initial.promise)
		.mockReturnValueOnce(reconnect.promise)
		.mockResolvedValueOnce(resumed);
	const screen = async () => (await mocks.terminal?.flushAndGetViewport())?.join("\n") ?? "";
	const streams = [process.stdin, process.stdout];
	const isTTY = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
	for (const stream of streams) Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
	const localKeys = vi.spyOn(KeybindingsManager, "create").mockReturnValue(new KeybindingsManager());
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	const controller = new AbortController();
	const command = runCloudCommand(["--provider=github-copilot"], false, controller.signal);
	try {
		await vi.waitFor(async () => expect(await screen()).toContain("Connecting to cloud chat"));
		const terminal = mocks.terminal;
		if (!terminal) throw new Error("Cloud command did not start the terminal");
		expect(mocks.authenticate).toHaveBeenCalledExactlyOnceWith(
			{ repo: "NixOS/nixpkgs", resume: undefined },
			expect.any(AbortSignal),
		);
		terminal.sendInput("/");
		expect(await screen()).not.toMatch(/Type anything|Disconnect from the cloud session/u);
		await vi.waitFor(() =>
			expect(mocks.open).toHaveBeenCalledWith(
				expect.anything(),
				expect.anything(),
				expect.objectContaining({ repo: "NixOS/nixpkgs" }),
				expect.any(AbortSignal),
			),
		);

		initial.resolve(chat);
		await vi.waitFor(async () => expect(await screen()).toContain("Type anything..."));
		const ready = await screen();
		expect(ready).toContain("> Type anything...");
		expect(mocks.writes.join("")).toContain(theme.fg("modeMinimal", "> "));
		expect(ready).toContain("Test prompt");
		expect(ready).toContain("Partial reply");
		expect(ready).toContain("Inspect workspace");
		expect(ready).toContain("File found");
		expect(ready.indexOf("Partial reply")).toBeLessThan(ready.indexOf("Inspect workspace"));
		expect(ready).toContain("read notes.txt:2-4");
		expect(ready).not.toContain("Expanded file contents");
		expect(ready).toContain("Error: [query] Model unavailable ([redacted])");
		expect(ready).not.toMatch(/\*\*|relay-secret|^\s*You\s*$/mu);
		terminal.sendInput("\x0f");
		await vi.waitFor(async () => expect(await screen()).toContain("Expanded file contents"));
		terminal.sendInput("\x0f");
		await vi.waitFor(async () => expect(await screen()).not.toContain("Expanded file contents"));
		terminal.sendInput("/");
		await vi.waitFor(async () => {
			expect(await screen()).toMatch(/\(\d+\/18\)/u);
			expect(await screen()).toContain("Disconnect from the cloud session");
			expect(await screen()).toContain("Approve the pending cloud tool");
			expect(await screen()).toContain("Deny the pending cloud tool");
			expect(await screen()).toContain("Show account and session AI credit usage");
		});
		terminal.sendInput("\x1b");
		expect(chat.cancel).not.toHaveBeenCalled();
		terminal.sendInput("\x03");
		// `/init` and `/review` are the hosted agent's commands; they are listed in
		// completion so the user can find them.
		for (const [typed, description] of [
			["/ini", "Generate an AGENTS.md guide in the cloud sandbox"],
			["/rev", "Ask the cloud agent to review the workspace changes"],
		] as const) {
			terminal.sendInput(typed);
			await vi.waitFor(async () => expect(await screen()).toContain(description));
			terminal.sendInput("\x1b");
			terminal.sendInput("\x03");
		}
		terminal.sendInput("/usage");
		terminal.sendInput("\r");
		await vi.waitFor(async () => {
			expect(await screen()).toContain("GitHub Copilot AI Credits");
			expect(await screen()).toContain("Account this cycle");
			expect(await screen()).toContain("30.25 / 100 AI credits used");
			expect(await screen()).toContain("This cloud session");
			expect(await screen()).toContain("1.5 AI credits used");
		});
		expect(chat.send).not.toHaveBeenCalled();
		terminal.sendInput("\x1b");
		await vi.waitFor(async () => expect(await screen()).not.toContain("GitHub Copilot AI Credits"));
		for (const [command, title, details] of [
			["/session", "Cloud Session", ["Test hosted session", "NixOS/nixpkgs", "Loaded turns: 1"]],
			[
				"/status",
				"Cloud Status",
				[
					"Model for the next message: Auto",
					"Permissions: assisted",
					"Token usage",
					"16,800 tokens across 1 turn",
					"Account this cycle",
				],
			],
			["/hotkeys", "Cloud Keyboard Shortcuts", ["Open model selector", "Copy the last agent message"]],
		] as const) {
			terminal.sendInput(command);
			terminal.sendInput("\r");
			await vi.waitFor(async () => {
				const view = await screen();
				expect(view).toContain(title);
				for (const detail of details) expect(view).toContain(detail);
			});
			terminal.sendInput("\x1b");
			await vi.waitFor(async () => expect(await screen()).not.toContain(title));
		}
		terminal.sendInput("/context");
		terminal.sendInput("\r");
		await vi.waitFor(async () => {
			const view = await screen();
			expect(view).toContain("Context Usage");
			expect(view).toContain("16.0k / 200k tokens (8.0%)");
			expect(view).toContain("Prompt");
			expect(view).toContain("Free space");
			expect(view).not.toContain("Output");
		});
		// Enter opens the shared preview with the host-reported detail.
		terminal.sendInput("\r");
		await vi.waitFor(async () => expect(await screen()).toContain("Prompt tokens"));
		terminal.sendInput("\x1b");
		await vi.waitFor(async () => expect(await screen()).not.toContain("Prompt tokens"));
		terminal.sendInput("\x1b");
		await vi.waitFor(async () => expect(await screen()).not.toContain("Context Usage"));
		terminal.sendInput("/copy");
		terminal.sendInput("\r");
		expect(mocks.copy).toHaveBeenCalledExactlyOnceWith("**Partial reply**\n\n[redacted]");
		terminal.sendInput("/name Next cloud title");
		terminal.sendInput("\r");
		expect(chat.setTitle).toHaveBeenCalledExactlyOnceWith("Next cloud title");
		terminal.sendInput("/retry");
		terminal.sendInput("\r");
		expect(chat.retry).toHaveBeenCalledExactlyOnceWith("auto");
		terminal.sendInput("/compact");
		terminal.sendInput("\r");
		await vi.waitFor(async () => expect(await screen()).toContain("/compact is only available in local sessions."));
		expect(chat.send).not.toHaveBeenCalled();
		terminal.sendInput("\x03");
		terminal.sendInput("/plan");
		terminal.sendInput("\r");
		expect(chat.setPlanMode).toHaveBeenCalledWith(true);
		expect(await screen()).toContain("> Type anything...");
		expect(mocks.writes.join("")).not.toContain(theme.fg("bashMode", "> "));
		chat.mode = "plan";
		chat.onChange?.();
		await vi.waitFor(async () => {
			expect(await screen()).toContain("· Plan ·");
			expect(mocks.writes.join("")).toContain(theme.fg("bashMode", "> "));
		});
		terminal.sendInput("/yolo");
		terminal.sendInput("\r");
		expect(chat.setApprovalMode).toHaveBeenCalledWith("allow-all");
		terminal.sendInput("/permissions manual");
		terminal.sendInput("\r");
		expect(chat.setApprovalMode).toHaveBeenLastCalledWith("manual");
		terminal.sendInput("/model model-1");
		terminal.sendInput("\r");
		await vi.waitFor(async () => expect(await screen()).toContain("Model: model-1"));
		mocks.writes.length = 0;
		terminal.sendInput("!pwd");
		await vi.waitFor(async () => {
			expect(await screen()).toContain("> pwd");
			expect(mocks.writes.join("")).toContain(theme.fg("modeYolo", "> "));
		});
		mocks.writes.length = 0;
		terminal.sendInput("\x03");
		await vi.waitFor(async () => {
			expect(await screen()).toContain("> Type anything...");
			expect(mocks.writes.join("")).toContain(theme.fg("bashMode", "> "));
		});
		terminal.sendInput("/plan off");
		terminal.sendInput("\r");
		expect(chat.setPlanMode).toHaveBeenLastCalledWith(false);
		mocks.writes.length = 0;
		chat.mode = "interactive";
		chat.onChange?.();
		await vi.waitFor(async () => {
			expect(await screen()).not.toContain("· Plan ·");
			expect(mocks.writes.join("")).toContain(theme.fg("modeMinimal", "> "));
		});
		terminal.sendInput("draft to keep");

		closed.resolve();
		await vi.waitFor(async () => expect(await screen()).toContain("Reopening the cloud session"));
		expect(await screen()).not.toContain("draft to keep");
		terminal.sendInput("should not enter the draft");
		const reconnectClosed = Promise.withResolvers<void>();
		const reconnected = { ...chat, closed: reconnectClosed.promise, close: vi.fn(() => reconnectClosed.resolve()) };
		reconnect.resolve(reconnected);
		await vi.waitFor(async () => expect(await screen()).toContain("draft to keep"), { timeout: 3000 });
		expect(await screen()).not.toContain("should not enter the draft");
		terminal.sendInput("\r");
		expect(chat.send).toHaveBeenCalledExactlyOnceWith("draft to keep", "model-1");
		reconnected.onModelUnavailable?.("model-1");
		reconnected.onChange?.();
		await vi.waitFor(async () => expect(await screen()).toContain("Model: Auto"));
		terminal.sendInput("new prompt");
		terminal.sendInput("\r");
		expect(chat.send).toHaveBeenLastCalledWith("new prompt", "auto");
		terminal.sendInput("/resume unavailable-task");
		terminal.sendInput("\r");
		await vi.waitFor(async () => expect(await screen()).toContain("Could not resume the cloud session."));
		expect(reconnected.close).not.toHaveBeenCalled();
		terminal.sendInput("/resume");
		terminal.sendInput("\r");
		await vi.waitFor(async () => expect(await screen()).toContain("Another hosted chat"));
		terminal.sendInput("\r");
		await vi.waitFor(async () => expect(await screen()).toContain("GitHub Copilot · owner/remote"));
		expect(resume).toHaveBeenLastCalledWith("another-task", expect.any(AbortSignal));
		const switched = await screen();
		expect(switched).toContain("https://github.com/copilot/tasks/another-task");
		expect(switched).toContain("cloud --provider github-copilot --resume another-task");
		expect(switched).not.toContain("Partial reply");
		expect(reconnected.close).toHaveBeenCalled();
		terminal.sendInput("new session prompt");
		terminal.sendInput("\r");
		expect(resumed.send).toHaveBeenCalledExactlyOnceWith("new session prompt", "auto");
		// `/init` already reached chat.send before this change; `/review` used to be
		// rejected as local-only. Both keep their arguments and reach the host verbatim.
		terminal.sendInput("/init keep the CI notes");
		terminal.sendInput("\r");
		expect(resumed.send).toHaveBeenLastCalledWith("/init keep the CI notes", "auto");
		terminal.sendInput("/review focus on the CLI changes");
		terminal.sendInput("\r");
		expect(resumed.send).toHaveBeenLastCalledWith("/review focus on the CLI changes", "auto");
		terminal.sendInput("/exit");
		terminal.sendInput("\r");
		await command;
	} finally {
		initial.resolve(chat);
		reconnect.resolve(chat);
		controller.abort();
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
