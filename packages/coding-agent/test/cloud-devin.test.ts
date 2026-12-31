import type * as Tui from "@nanopi/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { runDevinCloud } from "../src/cli/devin-cloud-command.ts";
import { connectDevinCloud, DevinCloud, type DevinCloudEvent } from "../src/cloud/devin.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const signal = new AbortController().signal;
const token = `devin-session-token$${Buffer.from("header").toString("base64url")}.${Buffer.from(
	JSON.stringify({ sub: "test" }),
).toString("base64url")}.sig`;

const terminal = vi.hoisted(() => ({
	current: undefined as VirtualTerminal | undefined,
	writes: [] as string[],
	suggestions: [] as string[],
}));
vi.mock("@nanopi/pi-tui", async (original) => {
	const tui = await original<typeof Tui>();
	return {
		...tui,
		CombinedAutocompleteProvider: class extends tui.CombinedAutocompleteProvider {
			override async getSuggestions(...args: Parameters<Tui.CombinedAutocompleteProvider["getSuggestions"]>) {
				const result = await super.getSuggestions(...args);
				if (result?.prefix === "/") terminal.suggestions = result.items.map(({ value }) => value);
				return result;
			}
		},
		ProcessTerminal: class extends VirtualTerminal {
			constructor() {
				super(96, 30);
				terminal.current = this;
			}

			override write(data: string): void {
				terminal.writes.push(data);
				super.write(data);
			}
		},
	};
});

function credential(plan: string) {
	return {
		type: "oauth" as const,
		access: token,
		refresh: "",
		expires: Date.now() + 3_600_000,
		devinCatalog: {
			fetchedAt: Date.now(),
			plan,
			selectors: [],
			creditRates: {},
		},
	};
}

function useSavedSignIn(plan: string): void {
	vi.spyOn(AuthStorage, "create").mockReturnValue(AuthStorage.inMemory({ devin: credential(plan) }));
	vi.spyOn(ModelRuntime, "create").mockResolvedValue({
		registerNativeProvider: vi.fn(),
		getAuth: async () => ({ auth: { apiKey: token }, source: "OAuth" }),
		refresh: async () => undefined,
	} as unknown as ModelRuntime);
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	terminal.current = undefined;
	terminal.writes.length = 0;
	terminal.suggestions.length = 0;
});

describe("connectDevinCloud", () => {
	it("keeps a saved Devin login out of the local provider registry", async () => {
		const credentials = AuthStorage.inMemory({ devin: credential("pro") });
		const runtime = await ModelRuntime.create({ credentials, allowModelNetwork: false });
		expect(runtime.getProvider("devin")).toBeUndefined();
		expect(await runtime.listCredentials()).toContainEqual({ providerId: "devin", type: "oauth" });
	});
	it.each([false, true])("prints a Devin login URL and continues when expired=%s", async (expired) => {
		const credentials = AuthStorage.inMemory(expired ? { devin: { ...credential("old"), expires: 1 } } : {});
		vi.spyOn(AuthStorage, "create").mockReturnValue(credentials);
		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		const login = vi
			.spyOn(ModelRuntime.prototype, "login")
			.mockImplementation(async (provider, type, interaction) => {
				expect([provider, type]).toEqual(["devin", "oauth"]);
				interaction.notify({ type: "auth_url", url: "https://app.devin.ai/login" });
				return credential("pro");
			});
		const client = await connectDevinCloud(signal);
		expect(login).toHaveBeenCalledOnce();
		expect(output).toHaveBeenCalledWith(expect.stringContaining("https://app.devin.ai/login"));
		expect(client.plan).toBe("pro");
		client.close();
	});

	it.each([
		["free", "free"],
		["free_trial", "free_trial"],
		["trial", "trial"],
		["Pro", "pro"],
	])("keeps the %s plan for display", async (plan, expected) => {
		useSavedSignIn(plan);
		const cloud = await connectDevinCloud(signal);
		expect(cloud.plan).toBe(expected);
		cloud.close();
	});
});

describe("DevinCloud ACP client", () => {
	class FakeSocket {
		static OPEN = 1;
		static last: FakeSocket | undefined;
		readyState = 1;
		readonly sent: unknown[] = [];
		readonly listeners = new Map<string, ((event: { data?: string }) => void)[]>();
		readonly authorization: string | undefined;
		constructor(_url: string, options: { headers: { Authorization?: string } }) {
			FakeSocket.last = this;
			this.authorization = options.headers.Authorization;
		}
		addEventListener(type: string, listener: (event: { data?: string }) => void): void {
			const list = this.listeners.get(type) ?? [];
			list.push(listener);
			this.listeners.set(type, list);
		}
		emit(type: string, event: { data?: string } = {}): void {
			for (const listener of this.listeners.get(type) ?? []) listener(event);
		}
		send(data: string): void {
			this.sent.push(JSON.parse(data));
		}
		close(): void {
			this.readyState = 3;
			this.emit("close");
		}
		reply(id: number, result: object): void {
			this.emit("message", { data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
		}
		fail(id: number, message: string): void {
			this.emit("message", { data: JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message } }) });
		}
		update(sessionId: string, update: object): void {
			this.emit("message", {
				data: JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }),
			});
		}
	}

	function clientWith(): DevinCloud {
		vi.stubGlobal("WebSocket", FakeSocket);
		return new DevinCloud(token, "pro");
	}

	it("requires a verified ACP connection before allocating a session with a saved sign-in", async () => {
		vi.stubGlobal("WebSocket", FakeSocket);
		useSavedSignIn("pro");
		const cloud = await connectDevinCloud(signal);
		const opened = cloud.open({}, signal);
		const socket = FakeSocket.last;
		if (!socket) throw new Error("No WebSocket was constructed");
		expect(socket.authorization).toBe(`Bearer ${token}`);
		socket.emit("close");
		await expect(opened).rejects.toThrow("whether your Devin sign-in is authorized for ACP");
		expect(socket.sent).toEqual([]);
	});

	it("stops before opening a session when the server negotiates ACP v1", async () => {
		const cloud = clientWith();
		const opened = cloud.open({}, signal);
		const socket = FakeSocket.last;
		if (!socket) throw new Error("No WebSocket was constructed");
		socket.emit("open");
		await vi.waitFor(() => expect(socket.sent[0]).toMatchObject({ method: "initialize" }));
		socket.reply(1, { protocolVersion: 1 });
		await expect(opened).rejects.toThrow("unsupported ACP version");
		expect(socket.sent).toHaveLength(1);
	});

	it("opens a session with a free sign-in and streams text, tool, and state updates", async () => {
		vi.stubGlobal("WebSocket", FakeSocket);
		useSavedSignIn("free");
		const cloud = await connectDevinCloud(signal);
		const opened = cloud.open({}, signal);
		const socket = FakeSocket.last;
		if (!socket) throw new Error("No WebSocket was constructed");
		await vi.waitFor(() => expect(socket.listeners.has("open")).toBe(true));
		socket.emit("open");
		await vi.waitFor(() => expect(socket.sent[0]).toMatchObject({ method: "initialize" }));
		socket.reply(1, { protocolVersion: 2 });
		await vi.waitFor(() => expect(socket.sent[1]).toMatchObject({ method: "session/new" }));
		socket.reply(2, { sessionId: "devin-123" });
		expect(await opened).toEqual({ id: "devin-123" });

		socket.update("devin-123", {
			sessionUpdate: "agent_message_chunk",
			messageId: "msg-1",
			content: { type: "text", text: "hello" },
		});
		socket.update("devin-123", {
			sessionUpdate: "tool_call",
			toolCallId: "tool-1",
			name: "bash",
			title: "Run command",
			status: "in_progress",
			rawInput: { command: "pwd" },
			content: [{ type: "content", content: { type: "text", text: "work" } }],
		});
		socket.update("devin-123", {
			sessionUpdate: "agent_message",
			messageId: "msg-1",
			content: [{ type: "text", text: "full answer" }],
		});
		socket.update("devin-123", {
			sessionUpdate: "tool_call_content_chunk",
			toolCallId: "tool-1",
			content: { type: "content", content: { type: "text", text: "space" } },
		});
		socket.update("devin-123", {
			sessionUpdate: "agent_message_chunk",
			messageId: "msg-1",
			content: { type: "text", text: " appended" },
		});
		socket.update("devin-123", {
			sessionUpdate: "state_update",
			state: "idle",
			stopReason: "error",
			error: { code: -32603, message: "Provider failed" },
		});
		// Late partial updates still address the original tool after the turn ends.
		socket.update("devin-123", { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" });
		socket.update("devin-123", {
			sessionUpdate: "tool_call_update",
			toolCallId: "tool-1",
			rawInput: null,
			content: [],
		});
		cloud.close();
		const events: DevinCloudEvent[] = [];
		for await (const event of cloud.events(signal)) events.push(event);
		const turnId = events[0]?.kind === "part" ? events[0].turnId : undefined;
		expect(turnId).toBeTruthy();
		const tool = {
			kind: "tool",
			name: "bash",
			label: "Run command",
			status: "running",
			isError: undefined,
			input: '{"command":"pwd"}',
			output: "work",
		};
		expect(events).toEqual([
			{ kind: "part", turnId, partId: "message:msg-1", part: { kind: "markdown", text: "hello" } },
			{ kind: "part", turnId, partId: "tool:tool-1", part: tool },
			{ kind: "part", turnId, partId: "message:msg-1", part: { kind: "markdown", text: "full answer" } },
			{ kind: "part", turnId, partId: "tool:tool-1", part: { ...tool, output: "workspace" } },
			{ kind: "part", turnId, partId: "message:msg-1", part: { kind: "markdown", text: "full answer appended" } },
			{ kind: "state", turnId, state: "idle", stopReason: "error", errorMessage: "Provider failed" },
			{ kind: "part", turnId, partId: "tool:tool-1", part: { ...tool, status: "completed", output: "workspace" } },
			{
				kind: "part",
				turnId,
				partId: "tool:tool-1",
				part: { ...tool, status: "completed", input: undefined, output: undefined },
			},
		]);
	});

	it("keeps an unacknowledged turn reserved after remote updates until idle", async () => {
		const cloud = clientWith();
		const opened = cloud.open({}, signal);
		const socket = FakeSocket.last;
		if (!socket) throw new Error("No WebSocket was constructed");
		await vi.waitFor(() => expect(socket.listeners.has("open")).toBe(true));
		socket.emit("open");
		await vi.waitFor(() => expect(socket.sent[0]).toMatchObject({ method: "initialize" }));
		socket.reply(1, { protocolVersion: 2 });
		await vi.waitFor(() => expect(socket.sent[1]).toMatchObject({ method: "session/new" }));
		socket.reply(2, { sessionId: "devin-123" });
		expect(await opened).toEqual({ id: "devin-123" });

		const first = cloud.send("first", "turn-1", signal);
		await vi.waitFor(() => expect(socket.sent[2]).toMatchObject({ method: "session/prompt" }));
		socket.update("devin-123", {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "partial" },
		});
		await expect(cloud.send("second", "turn-2", signal)).rejects.toThrow("already in progress");
		socket.fail(3, "timed out");
		await expect(first).rejects.toThrow("timed out");
		await expect(cloud.send("second", "turn-2", signal)).rejects.toThrow("already in progress");
		expect(socket.sent.filter((frame) => (frame as { method?: string }).method === "session/prompt")).toHaveLength(1);

		socket.update("devin-123", { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
		const third = cloud.send("third", "turn-3", signal);
		await vi.waitFor(() => expect(socket.sent[3]).toMatchObject({ method: "session/prompt" }));
		socket.reply(4, {});
		await expect(third).resolves.toBeUndefined();
	});

	it("allows a retry after a failed prompt that produced no remote updates", async () => {
		const cloud = clientWith();
		const opened = cloud.open({}, signal);
		const socket = FakeSocket.last;
		if (!socket) throw new Error("No WebSocket was constructed");
		await vi.waitFor(() => expect(socket.listeners.has("open")).toBe(true));
		socket.emit("open");
		await vi.waitFor(() => expect(socket.sent[0]).toMatchObject({ method: "initialize" }));
		socket.reply(1, { protocolVersion: 2 });
		await vi.waitFor(() => expect(socket.sent[1]).toMatchObject({ method: "session/new" }));
		socket.reply(2, { sessionId: "devin-123" });
		expect(await opened).toEqual({ id: "devin-123" });

		const first = cloud.send("first", "turn-1", signal);
		await vi.waitFor(() => expect(socket.sent[2]).toMatchObject({ method: "session/prompt" }));
		socket.fail(3, "rejected");
		await expect(first).rejects.toThrow("rejected");

		const retry = cloud.send("retry", "turn-2", signal);
		await vi.waitFor(() => expect(socket.sent[3]).toMatchObject({ method: "session/prompt" }));
		socket.reply(4, {});
		await expect(retry).resolves.toBeUndefined();
	});

	it("yields the disconnect notice after a remote socket close", async () => {
		const cloud = clientWith();
		const opened = cloud.open({}, signal);
		const socket = FakeSocket.last;
		if (!socket) throw new Error("No WebSocket was constructed");
		await vi.waitFor(() => expect(socket.listeners.has("open")).toBe(true));
		socket.emit("open");
		await vi.waitFor(() => expect(socket.sent[0]).toMatchObject({ method: "initialize" }));
		socket.reply(1, { protocolVersion: 2 });
		await vi.waitFor(() => expect(socket.sent[1]).toMatchObject({ method: "session/new" }));
		socket.reply(2, { sessionId: "devin-123" });
		expect(await opened).toEqual({ id: "devin-123" });

		const events: DevinCloudEvent[] = [];
		const reading = (async () => {
			for await (const event of cloud.events(signal)) events.push(event);
		})();
		// Let the generator park on waitForChange before the socket closes.
		await vi.waitFor(() => expect(socket.listeners.has("close")).toBe(true));
		// Emit close directly to simulate the remote end dropping the connection
		// without calling close() on the socket object (which re-emits "close").
		for (const listener of socket.listeners.get("close") ?? []) listener({});
		await reading;
		expect(events).toEqual([{ kind: "notice", message: "Devin Cloud disconnected." }]);
		await expect(cloud.closed).resolves.toBeUndefined();
	});

	// #1145: consuming the disconnect notice is insufficient unless the TUI writes a frame before stopping.
	it("renders resumed work, honors configured submit, and shows failures and remote disconnects", async () => {
		vi.stubGlobal("WebSocket", FakeSocket);
		useSavedSignIn("pro");
		FakeSocket.last = undefined;
		const streams = [process.stdin, process.stdout];
		const isTTY = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
		for (const stream of streams) Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
		vi.spyOn(KeybindingsManager, "create").mockReturnValue(new KeybindingsManager({ "tui.input.submit": "ctrl+g" }));
		vi.spyOn(SettingsManager, "create").mockReturnValue(SettingsManager.inMemory());
		vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const controller = new AbortController();
		const cli = runDevinCloud({ resume: "devin-123" }, controller.signal);
		try {
			await vi.waitFor(() => expect(FakeSocket.last).toBeDefined());
			const socket = FakeSocket.last as FakeSocket | undefined;
			if (!socket) throw new Error("No WebSocket was constructed");
			socket.emit("open");
			await vi.waitFor(() => expect(socket.sent[0]).toMatchObject({ method: "initialize" }));
			socket.reply(1, { protocolVersion: 2 });
			await vi.waitFor(() => expect(socket.sent[1]).toMatchObject({ method: "session/resume" }));
			socket.update("devin-123", { sessionUpdate: "state_update", state: "running" });
			socket.reply(2, {});
			await vi.waitFor(() => expect(terminal.current).toBeDefined());
			const ui = terminal.current;
			if (!ui) throw new Error("Devin Cloud did not start the terminal");
			const screen = async () => (await ui.flushAndGetViewport()).join("\n");
			socket.update("devin-123", {
				sessionUpdate: "agent_message_chunk",
				messageId: "resumed-message",
				content: { type: "text", text: "Resumed cloud output" },
			});
			await vi.waitFor(async () => expect(await screen()).toContain("Resumed cloud output"));
			ui.sendInput("A new prompt");
			ui.sendInput("\x07");
			await vi.waitFor(async () => expect(await screen()).toContain("Wait for the cloud session"));
			expect(socket.sent).toHaveLength(2);
			socket.update("devin-123", { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
			await vi.waitFor(async () => expect(await screen()).not.toContain("Wait for the cloud session"));
			ui.sendInput("\r");
			expect(socket.sent).toHaveLength(2);
			ui.sendInput("\x07");
			await vi.waitFor(() =>
				expect(socket.sent[2]).toMatchObject({
					method: "session/prompt",
					params: { prompt: [{ type: "text", text: "A new prompt" }] },
				}),
			);
			// The server can finish before its prompt acknowledgement reaches the client.
			socket.update("devin-123", {
				sessionUpdate: "state_update",
				state: "idle",
				stopReason: "error",
				error: { code: -32603, message: "Failed before replying" },
			});
			socket.reply(3, { messageId: "user-message" });
			await vi.waitFor(async () => {
				const view = await screen();
				expect(view).toContain("A new prompt");
				expect(view).toContain("Failed before replying");
				expect(view).not.toContain("Working in Devin Cloud");
			});

			socket.emit("close");
			await cli;
			expect(terminal.writes.join("")).toContain("Devin Cloud disconnected.");
		} finally {
			controller.abort();
			await cli;
			for (const [index, stream] of streams.entries()) {
				const original = isTTY[index];
				if (original) Object.defineProperty(stream, "isTTY", original);
				else Reflect.deleteProperty(stream, "isTTY");
			}
		}
	});

	it("keeps a prompt blocked when a reply arrives before a failed acknowledgement", async () => {
		vi.stubGlobal("WebSocket", FakeSocket);
		useSavedSignIn("pro");
		FakeSocket.last = undefined;
		const streams = [process.stdin, process.stdout];
		const isTTY = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
		for (const stream of streams) Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
		vi.spyOn(KeybindingsManager, "create").mockReturnValue(new KeybindingsManager({ "tui.input.submit": "ctrl+g" }));
		vi.spyOn(SettingsManager, "create").mockReturnValue(SettingsManager.inMemory());
		vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const controller = new AbortController();
		const cli = runDevinCloud({ resume: "devin-123" }, controller.signal);
		try {
			await vi.waitFor(() => expect(FakeSocket.last).toBeDefined());
			const socket = FakeSocket.last as FakeSocket | undefined;
			if (!socket) throw new Error("No WebSocket was constructed");
			socket.emit("open");
			await vi.waitFor(() => expect(socket.sent[0]).toMatchObject({ method: "initialize" }));
			socket.reply(1, { protocolVersion: 2 });
			await vi.waitFor(() => expect(socket.sent[1]).toMatchObject({ method: "session/resume" }));
			socket.reply(2, {});
			await vi.waitFor(() => expect(terminal.current).toBeDefined());
			const ui = terminal.current;
			if (!ui) throw new Error("Devin Cloud did not start the terminal");
			const screen = async () => (await ui.flushAndGetViewport()).join("\n");

			ui.sendInput("First prompt");
			ui.sendInput("\x07");
			await vi.waitFor(() => expect(socket.sent[2]).toMatchObject({ method: "session/prompt" }));
			// The reply can arrive before the prompt acknowledgement, and the
			// request can still fail locally while that remote turn is running.
			socket.update("devin-123", {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "Partial reply" },
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			socket.fail(3, "Devin Cloud request timed out or was cancelled.");
			await vi.waitFor(async () => {
				const view = await screen();
				expect(view).toContain("timed out");
				expect(view).toContain("Partial reply");
			});

			// The failed request restored the input, but it must not be resubmitted
			// until the remote turn reaches idle.
			ui.sendInput("\x07");
			await vi.waitFor(async () => expect(await screen()).toContain("Wait for the cloud session"));
			expect(socket.sent).toHaveLength(3);
			socket.update("devin-123", { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
			await vi.waitFor(async () => expect(await screen()).not.toContain("Wait for the cloud session"));
			ui.sendInput("\x07");
			await vi.waitFor(() => expect(socket.sent[3]).toMatchObject({ method: "session/prompt" }));
		} finally {
			controller.abort();
			await cli;
			for (const [index, stream] of streams.entries()) {
				const original = isTTY[index];
				if (original) Object.defineProperty(stream, "isTTY", original);
				else Reflect.deleteProperty(stream, "isTTY");
			}
		}
	});

	it("completes 18 cloud commands and uses Devin session options and resume requests", async () => {
		vi.stubGlobal("WebSocket", FakeSocket);
		useSavedSignIn("pro");
		FakeSocket.last = undefined;
		const streams = [process.stdin, process.stdout];
		const isTTY = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
		for (const stream of streams) Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
		vi.spyOn(KeybindingsManager, "create").mockReturnValue(new KeybindingsManager({ "tui.input.submit": "ctrl+g" }));
		vi.spyOn(SettingsManager, "create").mockReturnValue(SettingsManager.inMemory());
		vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const controller = new AbortController();
		const cli = runDevinCloud({ resume: "devin-123" }, controller.signal);
		try {
			await vi.waitFor(() => expect(FakeSocket.last).toBeDefined());
			const socket = FakeSocket.last as FakeSocket | undefined;
			if (!socket) throw new Error("No WebSocket was constructed");
			socket.emit("open");
			await vi.waitFor(() => expect(socket.sent[0]).toMatchObject({ method: "initialize" }));
			socket.reply(1, { protocolVersion: 2, capabilities: { _meta: { "cognition.ai/sessionRename": true } } });
			await vi.waitFor(() => expect(socket.sent[1]).toMatchObject({ method: "session/resume" }));
			const model = {
				configId: "devin_version",
				type: "select",
				currentValue: "swe-low",
				options: [
					{ value: "swe-low", name: "SWE Low" },
					{ value: "swe-high", name: "SWE High" },
				],
			};
			socket.reply(2, { configOptions: [model] });
			await vi.waitFor(() => expect(terminal.current).toBeDefined());
			const ui = terminal.current;
			if (!ui) throw new Error("Devin Cloud did not start the terminal");
			const screen = async () => (await ui.flushAndGetViewport()).join("\n");
			const submit = (text: string) => {
				ui.sendInput(text);
				ui.sendInput("\x07");
			};
			ui.sendInput("/");
			await vi.waitFor(() =>
				expect(terminal.suggestions.toSorted()).toEqual([
					"cancel",
					"context",
					"copy",
					"exit",
					"hotkeys",
					"init",
					"model",
					"name",
					"open",
					"org",
					"platform",
					"repo",
					"resume",
					"retry",
					"review",
					"session",
					"status",
					"usage",
				]),
			);
			ui.sendInput("\x7f");

			submit("/model swe-high");
			await vi.waitFor(() =>
				expect(socket.sent[2]).toMatchObject({
					method: "session/set_config_option",
					params: { sessionId: "devin-123", configId: "devin_version", type: "id", value: "swe-high" },
				}),
			);
			socket.reply(3, { configOptions: [{ ...model, currentValue: "swe-high" }] });
			await vi.waitFor(async () => expect(await screen()).toContain("Model: SWE High"));
			submit("/name Cloud task");
			await vi.waitFor(() =>
				expect(socket.sent[3]).toMatchObject({
					method: "_cognition.ai/session/rename",
					params: { sessionId: "devin-123", title: "Cloud task" },
				}),
			);
			socket.reply(4, { title: "Cloud task" });
			await vi.waitFor(async () => expect(await screen()).toContain("Session name: Cloud task"));

			socket.update("devin-123", { sessionUpdate: "usage_update", size: 10000 });
			socket.update("devin-123", { sessionUpdate: "usage_update", used: 2500 });
			submit("/context");
			await vi.waitFor(async () =>
				expect(await screen()).toContain(`${(2500).toLocaleString()} / ${(10000).toLocaleString()} tokens (25.0%)`),
			);
			ui.sendInput("\x1b");
			await vi.waitFor(async () => expect(await screen()).not.toContain("Cloud Context"));

			submit("/resume https://app.devin.ai/sessions/devin-unavailable");
			await vi.waitFor(() => expect(FakeSocket.last).not.toBe(socket));
			const unavailable = FakeSocket.last as FakeSocket | undefined;
			if (!unavailable) throw new Error("No resume WebSocket was constructed");
			unavailable.emit("open");
			await vi.waitFor(() => expect(unavailable.sent[0]).toMatchObject({ method: "initialize" }));
			unavailable.reply(1, { protocolVersion: 2 });
			await vi.waitFor(() =>
				expect(unavailable.sent[1]).toMatchObject({
					method: "session/resume",
					params: { sessionId: "devin-unavailable" },
				}),
			);
			unavailable.fail(2, "Session unavailable");
			await vi.waitFor(async () => expect(await screen()).toContain("Session unavailable"));
			expect(socket.readyState).toBe(FakeSocket.OPEN);

			submit("/resume");
			await vi.waitFor(() => expect(socket.sent[4]).toMatchObject({ method: "session/list" }));
			socket.reply(5, { sessions: [{ sessionId: "devin-456", title: "Other task" }] });
			await vi.waitFor(async () => expect(await screen()).toContain("Other task"));
			ui.sendInput("\r");
			await vi.waitFor(() => expect(FakeSocket.last).not.toBe(unavailable));
			const target = FakeSocket.last as FakeSocket | undefined;
			if (!target) throw new Error("No resume WebSocket was constructed");
			target.emit("open");
			await vi.waitFor(() => expect(target.sent[0]).toMatchObject({ method: "initialize" }));
			target.reply(1, { protocolVersion: 2 });
			await vi.waitFor(() =>
				expect(target.sent[1]).toMatchObject({
					method: "session/resume",
					params: { sessionId: "devin-456" },
				}),
			);
			expect(socket.readyState).toBe(FakeSocket.OPEN);
			target.reply(2, {});
			await vi.waitFor(async () => expect(await screen()).toContain("--resume devin-456"));
			expect(socket.readyState).toBe(3);
			submit("/review check edge cases");
			await vi.waitFor(() =>
				expect(target.sent[2]).toMatchObject({
					method: "session/prompt",
					params: { sessionId: "devin-456", prompt: [{ type: "text", text: "/review check edge cases" }] },
				}),
			);
			target.reply(3, {});
			target.update("devin-456", {
				sessionUpdate: "state_update",
				state: "idle",
				stopReason: "error",
				error: { message: "The review failed" },
			});
			await vi.waitFor(async () => expect(await screen()).toContain("The review failed"));
			submit("/retry");
			await vi.waitFor(() =>
				expect(target.sent[3]).toMatchObject({
					method: "session/prompt",
					params: { sessionId: "devin-456", prompt: [{ type: "text", text: "/review check edge cases" }] },
				}),
			);
			target.reply(4, {});
			submit("/cancel");
			await vi.waitFor(() =>
				expect(target.sent[4]).toEqual({
					jsonrpc: "2.0",
					method: "session/cancel",
					params: { sessionId: "devin-456" },
				}),
			);
		} finally {
			controller.abort();
			await cli;
			for (const [index, stream] of streams.entries()) {
				const original = isTTY[index];
				if (original) Object.defineProperty(stream, "isTTY", original);
				else Reflect.deleteProperty(stream, "isTTY");
			}
		}
	});

	it("reports Devin's denial when creating an organization session", async () => {
		vi.stubGlobal("WebSocket", FakeSocket);
		useSavedSignIn("free");
		const cloud = await connectDevinCloud(signal);
		const opened = cloud.open({ org: "org-123" }, signal);
		const socket = FakeSocket.last;
		if (!socket) throw new Error("No WebSocket was constructed");
		socket.emit("open");
		await vi.waitFor(() => expect(socket.sent[0]).toMatchObject({ method: "initialize" }));
		socket.reply(1, { protocolVersion: 2 });
		await vi.waitFor(() =>
			expect(socket.sent[1]).toMatchObject({
				method: "session/new",
				params: { _meta: { "cognition.ai/orgId": "org-123" } },
			}),
		);
		socket.fail(2, "Devin denied access to this organization");
		await expect(opened).rejects.toThrow("Devin denied access to this organization");
	});
});
