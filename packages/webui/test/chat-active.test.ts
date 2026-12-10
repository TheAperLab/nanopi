import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ChatActiveEntry,
	type PermissionRequestEvent,
	type UserInputRequestEvent,
	activeTurns,
	getChatActive,
	pendingPermission,
	pendingUserInput,
	respondPermission,
} from "@/lib/api";

const turn = { session_id: "s1", turn_id: "t1", started_at: 1 };
const question: UserInputRequestEvent = {
	type: "user_input_request",
	session_id: "s1",
	request_id: 7,
	header: "Job",
	question: "Did the run finish?",
	mode: "single",
	options: [{ label: "yes" }, { label: "no" }],
};
const permission: PermissionRequestEvent = {
	type: "permission_request",
	session_id: "s2",
	request_id: 8,
	tool_name: "bash",
	reason: "A pending command",
	call_id: "call-1",
	arguments: { command: "echo hi" },
	explaining: true,
};
const entries: ChatActiveEntry[] = [turn, { user_input: question }, { permission }];

afterEach(() => vi.unstubAllGlobals());

describe("chat active entries", () => {
	it("reports only the turns, not either kind of card", () => {
		expect(activeTurns(entries)).toEqual([turn]);
	});

	it("selects only cards belonging to the displayed session", () => {
		expect(pendingUserInput(entries, "s1")).toEqual(question);
		expect(pendingUserInput(entries, "s2")).toBeUndefined();
		expect(pendingUserInput(entries, null)).toBeUndefined();
		expect(pendingPermission(entries, "s1")).toBeUndefined();
		expect(pendingPermission(entries, "s2")).toEqual(permission);
	});

	it("requests a scoped snapshot and discards a foreign card from the response", async () => {
		const fetch = vi.fn(async () => Response.json(entries));
		vi.stubGlobal("fetch", fetch);
		await expect(getChatActive({ sessionId: "s2", waitSeconds: 30 })).resolves.toEqual([turn, { permission }]);
		expect(fetch).toHaveBeenCalledWith("/chat/active?wait_s=30&session_id=s2", expect.anything());
		await expect(getChatActive()).resolves.toEqual([turn]);
	});

	it("answers by session and request, and reports a refusal", async () => {
		const fetch = vi.fn(async () => Response.json({ success: false, error: "no matching request" }));
		vi.stubGlobal("fetch", fetch);
		await expect(respondPermission("s2", 8, "explain")).rejects.toThrow("no matching request");
		expect(fetch).toHaveBeenCalledWith("/chat/permission", expect.objectContaining({
			body: JSON.stringify({ session_id: "s2", request_id: 8, decision: "explain" }),
		}));
	});
});
