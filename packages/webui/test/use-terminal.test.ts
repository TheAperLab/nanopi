import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useTerminal } from "@/lib/use-terminal";

// Render once. The hook's asynchronous handlers retain the refs and state setters.
vi.mock("react", () => ({
	useState: <T>(initial: T) => [initial, vi.fn()],
	useRef: <T>(initial: T) => ({ current: initial }),
	useCallback: <T>(callback: T) => callback,
	useEffect: vi.fn(),
}));

class MockSocket extends EventTarget {
	static sockets: MockSocket[] = [];
	readonly sent: Record<string, unknown>[] = [];
	closed = false;

	constructor() {
		super();
		MockSocket.sockets.push(this);
	}

	open() {
		this.dispatchEvent(new Event("open"));
	}

	send(text: string) {
		this.sent.push(JSON.parse(text));
	}

	reply(message: Record<string, unknown>) {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
	}

	close() {
		this.closed = true;
		this.dispatchEvent(new Event("close"));
	}
}

beforeEach(() => {
	MockSocket.sockets = [];
	vi.useFakeTimers();
	vi.stubGlobal("WebSocket", MockSocket);
	vi.stubGlobal("window", { location: new URL("http://localhost/") });
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("retains the first command during connect and waits for confirmation before sending it", () => {
	const terminal = useTerminal("/requested", "restored");
	expect(terminal.run("first")).toBe(true);
	expect(terminal.run("second")).toBe(false);
	expect(MockSocket.sockets).toHaveLength(1);
	const [socket] = MockSocket.sockets;
	socket.open();
	expect(socket.sent).toEqual([{ cwd: "/requested", session: "restored" }]);
	expect(terminal.run("second")).toBe(false);

	// The daemon can report a different canonical spelling for an approved alias.
	socket.reply({ type: "start", cwd: "/canonical", requested_cwd: "/requested" });
	expect(socket.sent[1]).toMatchObject({ type: "exec", command: "first" });
	expect(terminal.run("second")).toBe(false);
	socket.reply({ type: "exit", id: "unrelated", code: 0 });
	expect(terminal.run("second")).toBe(false);
	socket.reply({ type: "exit", id: socket.sent[1].id, code: 0 });
	expect(terminal.run("second")).toBe(true);
	expect(socket.sent[2]).toMatchObject({ type: "exec", command: "second" });
});

it.each([undefined, "/other"])("does not send a command with an unconfirmed directory (%s)", (acknowledged) => {
	const terminal = useTerminal("/requested");
	expect(terminal.run("first")).toBe(true);
	const [socket] = MockSocket.sockets;
	socket.open();
	socket.reply({ type: "start", cwd: "/other", requested_cwd: acknowledged });
	expect(socket.closed).toBe(true);
	expect(socket.sent).toEqual([{ cwd: "/requested" }]);
	expect(terminal.run("retry")).toBe(true);
	expect(MockSocket.sockets).toHaveLength(2);
});

it("closes a connection that never confirms the selected directory", () => {
	const terminal = useTerminal("/requested");
	expect(terminal.run("first")).toBe(true);
	const [socket] = MockSocket.sockets;
	socket.open();
	vi.runAllTimers();
	expect(socket.closed).toBe(true);
	expect(socket.sent).toEqual([{ cwd: "/requested" }]);
	expect(terminal.run("retry")).toBe(true);
});
