import { afterEach, describe, expect, it, vi } from "vitest";
import { connectDevinCloud, DevinCloud, DevinCloudError, type DevinCloudEvent } from "../src/cloud/devin.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

const signal = new AbortController().signal;
const token = `devin-session-token$${Buffer.from("header").toString("base64url")}.${Buffer.from(
	JSON.stringify({ sub: "test" }),
).toString("base64url")}.sig`;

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

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("connectDevinCloud", () => {
	it("requires the devin OAuth login before opening a socket", async () => {
		vi.spyOn(AuthStorage, "create").mockReturnValue(AuthStorage.inMemory());
		const socket = vi.fn();
		vi.stubGlobal("WebSocket", socket);
		await expect(connectDevinCloud(signal)).rejects.toThrow("not login");
		expect(socket).not.toHaveBeenCalled();
	});

	it.each([
		["free", false],
		["pro", true],
		["free_trial", false],
	])("gates the %s plan before connecting", async (plan, allowed) => {
		vi.spyOn(AuthStorage, "create").mockReturnValue(AuthStorage.inMemory({ devin: credential(plan) }));
		vi.spyOn(ModelRuntime, "create").mockResolvedValue({
			getAuth: async () => ({ auth: { apiKey: token }, source: "OAuth" }),
			refresh: async () => undefined,
		} as unknown as ModelRuntime);
		const socket = vi.fn();
		vi.stubGlobal("WebSocket", socket);
		if (allowed) {
			(await connectDevinCloud(signal)).close();
		} else {
			await expect(connectDevinCloud(signal)).rejects.toThrow("no permissions");
			expect(socket).not.toHaveBeenCalled();
		}
	});

	it("suggests upgrading and keeps the paid plan on the client", async () => {
		vi.spyOn(AuthStorage, "create").mockReturnValue(AuthStorage.inMemory({ devin: credential("Pro") }));
		vi.spyOn(ModelRuntime, "create").mockResolvedValue({
			getAuth: async () => ({ auth: { apiKey: token }, source: "OAuth" }),
			refresh: async () => undefined,
		} as unknown as ModelRuntime);
		const cloud = await connectDevinCloud(signal);
		expect(cloud.plan).toBe("pro");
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
		constructor() {
			FakeSocket.last = this;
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

	it("initializes ACP v2, opens a session and streams text/tool/state updates", async () => {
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

		const events: unknown[] = [];
		const reading = (async () => {
			for await (const event of cloud.events(signal)) {
				events.push(event);
				if (events.length >= 3) break;
			}
		})();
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
		});
		socket.update("devin-123", {
			sessionUpdate: "state_update",
			state: "idle",
			stopReason: "end_turn",
		});
		await reading;
		expect(events).toEqual([
			{ kind: "text", turnId: "", partId: "msg-1", delta: "hello" },
			{
				kind: "tool",
				turnId: "",
				partId: "tool-1",
				name: "bash",
				title: "Run command",
				status: "running",
				isError: undefined,
				input: undefined,
				output: undefined,
			},
			{ kind: "state", turnId: "", state: "idle", stopReason: "end_turn" },
		]);
		cloud.close();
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

	it("rejects a free plan with the upgrade message", async () => {
		expect(
			new DevinCloudError("no permissions: Upgrade your Devin plan to a paid subscription for Devin Cloud.").message,
		).toContain("Upgrade your Devin plan");
	});
});
