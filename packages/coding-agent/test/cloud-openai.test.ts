import { once } from "node:events";
import { connect, createServer } from "node:http2";
import { bytesField, decodeProto, messageField, uintField } from "@nanopi/pi-ai/utils/protobuf";
import { afterEach, expect, it, vi } from "vitest";
import { connectOpenAICloud, OpenAICloud } from "../src/cloud/openai.ts";
import { OpenAICloudTransport } from "../src/cloud/openai-grpc.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

const threadId = "thread-123";
const turnId = "turn-123";
const signal = new AbortController().signal;

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it.each([false, true])("prints a browser link and continues after OpenAI sign-in (rejected=%s)", async (rejected) => {
	const claim = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "cloud" } }),
	).toString("base64url");
	const credential = {
		type: "oauth" as const,
		access: `e30.${claim}.test`,
		refresh: "refresh",
		expires: Date.now() + 3600000,
	};
	vi.spyOn(AuthStorage, "create").mockReturnValue(
		AuthStorage.inMemory(rejected ? { "openai-codex": credential } : {}),
	);
	const output = vi.spyOn(console, "log").mockImplementation(() => {});
	const login = vi.spyOn(ModelRuntime.prototype, "login").mockImplementation(async (provider, type, interaction) => {
		expect([provider, type]).toEqual(["openai-codex", "oauth"]);
		expect(
			await interaction.prompt({
				type: "select",
				message: "method",
				options: [{ id: "browser", label: "Browser" }],
			}),
		).toBe("browser");
		interaction.notify({ type: "auth_url", url: "https://auth.openai.com/login" });
		return credential;
	});
	const fetch = vi.fn().mockResolvedValue(Response.json({ plan_type: "plus" }));
	if (rejected) fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
	vi.stubGlobal("fetch", fetch);
	(await connectOpenAICloud(signal)).close();
	expect(login).toHaveBeenCalledOnce();
	expect(output).toHaveBeenCalledWith(expect.stringContaining("https://auth.openai.com/login"));
	expect(fetch).toHaveBeenCalledTimes(rejected ? 2 : 1);
});

it.each(["free", "go", "plus"])("checks the %s plan using the saved OAuth account", async (plan) => {
	const claim = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-cloud" } }),
	).toString("base64url");
	const token = `e30.${claim}.example`;
	vi.spyOn(AuthStorage, "create").mockReturnValue(
		AuthStorage.inMemory({
			"openai-codex": { type: "oauth", access: token, refresh: "test-refresh", expires: Date.now() + 3_600_000 },
		}),
	);
	const fetch = vi.fn(async () => Response.json({ plan_type: plan }));
	vi.stubGlobal("fetch", fetch);
	if (plan === "plus") (await connectOpenAICloud(signal)).close();
	else await expect(connectOpenAICloud(signal)).rejects.toThrow("no permissions");
	expect(fetch).toHaveBeenCalledOnce();
	expect(fetch).toHaveBeenCalledWith(
		"https://chatgpt.com/backend-api/wham/usage",
		expect.objectContaining({
			headers: expect.objectContaining({ Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": "test-cloud" }),
			redirect: "error",
		}),
	);
});

it("starts, sends, reads live output, reloads history, and resumes over native gRPC", async () => {
	const server = createServer();
	const errors: string[] = [];
	const calls: string[] = [];
	const turn = (status: number) => [bytesField(4, turnId), uintField(8, status)];
	const page = (...rows: Buffer[]) =>
		messageField(
			1,
			rows.map((row) => bytesField(1, row)),
		);
	const storedMessage = (item: Buffer) => Buffer.concat([bytesField(1, turnId), messageField(2, [item])]);
	const prompt = messageField(1, [messageField(2, [messageField(1, [messageField(1, [bytesField(1, "hello")])])])]);
	const reply = messageField(3, [bytesField(2, "message-1"), bytesField(6, "hello from cloud")]);
	server.on("stream", (stream, headers) => {
		const chunks: Buffer[] = [];
		stream.on("data", (chunk: Buffer) => chunks.push(chunk));
		stream.on("end", () => {
			try {
				const method = String(headers[":path"]).split("/").at(-1) ?? "";
				const request = decodeProto(Buffer.concat(chunks).subarray(5));
				calls.push(method);
				expect(headers.authorization).toBe("Bearer test-token");
				expect(headers["chatgpt-account-id"]).toBe("account-123");
				let response: Buffer;
				switch (method) {
					case "Prewarm":
						expect(request.has(10)).toBe(true);
						response = Buffer.concat([messageField(14, [bytesField(14, threadId)]), bytesField(7, "test-model")]);
						break;
					case "AddUserMessage": {
						expect(request.get(23)?.[0]?.toString()).toBe(threadId);
						expect(request.get(30)?.[0]).toBe(3n);
						expect(request.get(11)?.[0]?.toString()).toContain("hello");
						const clientId = request.get(4)?.[0]?.toString() ?? "";
						response = Buffer.concat([messageField(1, turn(4)), uintField(2, 1), bytesField(3, clientId)]);
						break;
					}
					case "Attach":
						response = messageField(1, [
							messageField(32, [
								messageField(2, [
									bytesField(1, "hello from cloud"),
									bytesField(2, "message-1"),
									bytesField(3, threadId),
									bytesField(4, turnId),
								]),
							]),
						]);
						break;
					case "ListTurns":
						response = page(Buffer.concat(turn(1)));
						break;
					case "ListItems":
						response = page(storedMessage(prompt), storedMessage(reply));
						break;
					case "UpdateConfig":
						expect(request.get(18)?.[0]?.toString()).toBe(threadId);
						response = messageField(17, [bytesField(14, threadId)]);
						break;
					case "InterruptTurn":
						expect(request.get(2)?.[0]?.toString()).toBe(turnId);
						response = Buffer.alloc(0);
						break;
					default:
						throw new Error(`Unexpected method ${method}`);
				}
				const header = Buffer.alloc(5);
				header.writeUInt32BE(response.length, 1);
				stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
				stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
				stream.write(header.subarray(0, 2));
				setImmediate(() => stream.end(Buffer.concat([header.subarray(2), response])));
			} catch (error) {
				errors.push(String(error));
				stream.respond({ ":status": 500 });
				stream.end();
			}
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected a TCP test server");
	const cloud = new OpenAICloud(
		new OpenAICloudTransport("test-token", "account-123", () => connect(`http://127.0.0.1:${address.port}`)),
	);
	try {
		expect(await cloud.open({ env: "environment-id" }, signal)).toEqual({ id: threadId, model: "test-model" });
		expect(await cloud.send(threadId, "hello", signal)).toMatchObject({ id: turnId, status: 4 });
		const events = [];
		for await (const event of cloud.events(threadId, signal)) events.push(event);
		expect(events).toEqual([{ kind: "text", delta: "hello from cloud", itemId: "message-1", turnId }]);
		const history = await cloud.readHistory(threadId, signal);
		expect(history.turns.get(turnId)?.prompt).toBe("hello");
		expect(history.turns.get(turnId)?.parts.get("message-1")).toEqual({ kind: "markdown", text: "hello from cloud" });
		await cloud.interrupt(threadId, turnId, signal);
		expect(await cloud.open({ resume: threadId }, signal)).toMatchObject({ id: threadId });
		expect(calls).toEqual([
			"Prewarm",
			"AddUserMessage",
			"Attach",
			"ListTurns",
			"ListItems",
			"InterruptTurn",
			"UpdateConfig",
		]);
	} finally {
		cloud.close();
		server.close();
		await once(server, "close");
		expect(errors).toEqual([]);
	}
});
