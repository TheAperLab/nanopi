import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as api from "@/lib/api";
import { useChat } from "@/lib/use-chat";

vi.mock("@/lib/api", async (importOriginal) => ({
	...(await importOriginal<typeof api>()),
	createSession: vi.fn(),
	streamChat: vi.fn(),
}));

const created: api.CreateSessionResponse = {
	id: "new-session",
	name: "",
	working_dir: "/workspace",
	project_hash: "project",
	created_at: 0,
};

function renderChat() {
	let chat: ReturnType<typeof useChat> | undefined;
	function Capture() {
		chat = useChat({
			projectHash: created.project_hash,
			workingDir: created.working_dir,
			provider: "",
			onSessionsChanged: () => {},
		});
		return null;
	}
	renderToStaticMarkup(createElement(Capture));
	if (!chat) throw new Error("chat did not render");
	return chat;
}

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubGlobal("window", { location: { href: "http://localhost/" }, history: { replaceState: vi.fn() } });
});

afterEach(() => vi.unstubAllGlobals());

// PR #84: allocating a session does not consume the composer's only copy of an annotation.
it("keeps the draft on failed creation and consumes it once the retried chat is accepted", async () => {
	vi.mocked(api.createSession).mockRejectedValueOnce(new Error("creation failed")).mockResolvedValueOnce(created);
	const accepted = vi.fn();
	const chat = renderChat();
	await chat.send("annotation", [], accepted);
	expect(accepted).not.toHaveBeenCalled();
	expect(api.streamChat).not.toHaveBeenCalled();
	expect(chat.canStartSend()).toBe(true);

	vi.mocked(api.streamChat).mockImplementationOnce(async (_body, onEvent) => {
		expect(accepted).not.toHaveBeenCalled();
		onEvent({ type: "session_assigned", session_id: created.id });
		onEvent({ type: "session_assigned", session_id: created.id });
	});
	await chat.send("annotation", [], accepted);
	expect(accepted).toHaveBeenCalledTimes(1);
});

// PR #84: a stale session-created response may not send or consume the original draft.
it("leaves the draft pending when the user switches away during creation", async () => {
	const creation = Promise.withResolvers<api.CreateSessionResponse>();
	vi.mocked(api.createSession).mockReturnValue(creation.promise);
	const accepted = vi.fn();
	const chat = renderChat();
	const send = chat.send("annotation", [], accepted);
	expect(chat.canStartSend()).toBe(false);
	chat.newSession();
	creation.resolve(created);
	await send;
	expect(api.streamChat).not.toHaveBeenCalled();
	expect(accepted).not.toHaveBeenCalled();
});

// PR #84: a transport failure before the server confirms receipt leaves the draft in the composer.
it("keeps the draft if the stream fails before acknowledging the message", async () => {
	vi.mocked(api.createSession).mockResolvedValue(created);
	vi.mocked(api.streamChat).mockRejectedValue(new Error("connection closed"));
	const accepted = vi.fn();
	const chat = renderChat();
	await chat.send("annotation", [], accepted);
	expect(api.streamChat).toHaveBeenCalledOnce();
	expect(accepted).not.toHaveBeenCalled();
});
