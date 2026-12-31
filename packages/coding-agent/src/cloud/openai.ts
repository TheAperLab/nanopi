import { randomUUID } from "node:crypto";
import { getOpenAICodexAccountId } from "@nanopi/pi-ai/utils/openai-codex-account-id";
import { bytesField, decodeProto, messageField, uintField } from "@nanopi/pi-ai/utils/protobuf";
import { loginCloud, savedCloudToken } from "../cli/auth-login.ts";
import { APP_NAME } from "../config.ts";
import { AuthStorage } from "../core/auth-storage.ts";
import { ModelRuntime } from "../core/model-runtime.ts";
import type { CloudResponsePart, CloudTurn } from "./chat.ts";
import { cloudId } from "./github.ts";
import { CloudRpcError, OpenAICloudTransport } from "./openai-grpc.ts";

const cloudPlans = new Set([
	"plus",
	"pro",
	"prolite",
	"promax",
	"team",
	"business",
	"self_serve_business_prolite",
	"self_serve_business_usage_based",
	"enterprise",
	"ent26",
	"enterprise_cbp_automation",
	"enterprise_cbp_usage_based",
	"hc_consumption",
	"edu",
	"edu_plus",
	"edu_pro",
]);

const loginRequired = `not login: Run ${APP_NAME} auth login --provider openai --cloud.`;
const planRequired = "no permissions: Upgrade your ChatGPT subscription to Plus or higher for OpenAI Cloud.";

export class OpenAICloudError extends Error {}

export function openAICloudError(error: unknown): string {
	if (error instanceof OpenAICloudError) return error.message;
	if (error instanceof CloudRpcError && error.status === "16") return loginRequired;
	if (error instanceof CloudRpcError && error.status === "7")
		return "no permissions: OpenAI denied access to this cloud environment or session.";
	return "OpenAI cloud request failed.";
}

export async function connectOpenAICloud(signal: AbortSignal): Promise<OpenAICloud> {
	const credentials = AuthStorage.create();
	const runtime = await ModelRuntime.create({ credentials, refreshOnCreate: false, allowModelNetwork: false, signal });
	const stored = await credentials.read("openai-codex", { signal });
	const token = stored?.type === "oauth" ? await savedCloudToken(runtime, "openai-codex", signal) : undefined;
	if (token) {
		const client = await checkSubscription(token, signal);
		if (client) return client;
	}
	const credential = await loginCloud(runtime, "openai-codex", signal);
	const client = await checkSubscription(credential.access, signal);
	if (!client) throw new OpenAICloudError(loginRequired);
	return client;
}

async function checkSubscription(token: string, signal: AbortSignal): Promise<OpenAICloud | undefined> {
	const account = getOpenAICodexAccountId(token);
	if (!account) return undefined;
	const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
		headers: { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": account, Accept: "application/json" },
		redirect: "error",
		signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
	});
	if (response.status === 401) {
		await response.body?.cancel();
		return undefined;
	}
	if (response.status === 403) throw new OpenAICloudError(planRequired);
	if (!response.ok) throw new OpenAICloudError("Could not check the ChatGPT subscription. Try again.");
	const usage = (await response.json()) as { plan_type?: unknown } | null;
	if (typeof usage?.plan_type !== "string" || !cloudPlans.has(usage.plan_type)) {
		throw new OpenAICloudError(planRequired);
	}
	return new OpenAICloud(new OpenAICloudTransport(token, account));
}

// Wire fields follow the ThreadService client in openai/codex, codex-rs/cloud-client.
type Fields = ReturnType<typeof decodeProto>;

function entries(fields: Fields, tag: number): Buffer[] {
	return fields.get(tag)?.filter(Buffer.isBuffer) ?? [];
}

function message(fields: Fields, tag: number): Fields {
	return decodeProto(entries(fields, tag).at(-1) ?? Buffer.alloc(0));
}

function string(fields: Fields, tag: number): string {
	return entries(fields, tag).at(-1)?.toString("utf8") ?? "";
}

function number(fields: Fields, tag: number): number | undefined {
	const value = fields.get(tag)?.at(-1);
	return typeof value === "bigint" ? Number(BigInt.asIntN(64, value)) : undefined;
}

interface TurnState {
	id: string;
	status: number | undefined;
	error: string;
}

function readTurn(fields: Fields): TurnState {
	const id = cloudId(string(fields, 4));
	if (!id) throw new OpenAICloudError("OpenAI returned a turn without a valid ID.");
	return { id, status: number(fields, 8), error: string(message(fields, 3), 3) };
}

type CloudItem = { prompt: string } | { id: string; part: CloudResponsePart };

function readItem(fields: Fields): CloudItem | undefined {
	if (fields.has(1)) {
		const content = message(message(fields, 1), 2);
		const prompt = entries(content, 1)
			.map((value) => string(message(decodeProto(value), 1), 1))
			.filter(Boolean)
			.join("\n");
		return prompt ? { prompt } : undefined;
	}
	if (fields.has(3)) {
		const agent = message(fields, 3);
		const id = string(agent, 2);
		const text = string(agent, 6);
		return id && text ? { id, part: { kind: "markdown", text } } : undefined;
	}
	if (fields.has(7)) {
		const command = message(fields, 7);
		const id = string(command, 7);
		const status = number(command, 12);
		return id
			? {
					id,
					part: {
						kind: "tool",
						name: "bash",
						label: "Cloud command",
						status: status === 1 ? "running" : "completed",
						input: JSON.stringify({ command: string(command, 2) }),
						output: string(command, 1),
						isError: status === 3 || status === 4 || Boolean(number(command, 6)),
					},
				}
			: undefined;
	}
	if (fields.has(8)) {
		const patch = message(fields, 8);
		const id = string(patch, 2);
		const status = number(patch, 3);
		const changes = entries(message(patch, 1), 1).map((value) => decodeProto(value));
		return id
			? {
					id,
					part: {
						kind: "tool",
						name: "patch",
						label: "Cloud changes",
						status: status === 1 ? "running" : "completed",
						input: changes.map((change) => string(change, 3)).join("\n"),
						output: changes.map((change) => string(change, 1)).join("\n"),
						isError: status === 3 || status === 4,
					},
				}
			: undefined;
	}
	return undefined;
}

export function applyCloudItem(turn: CloudTurn, item: CloudItem): CloudTurn {
	if ("prompt" in item) return { ...turn, prompt: item.prompt };
	return { ...turn, parts: new Map(turn.parts).set(item.id, item.part) };
}

export type OpenAICloudEvent =
	| { kind: "turn"; turn: TurnState }
	| { kind: "item"; turnId: string; item: CloudItem }
	| { kind: "text"; turnId: string; itemId: string; delta: string }
	| { kind: "input-request" };

export class OpenAICloud {
	readonly #transport: OpenAICloudTransport;

	constructor(transport: OpenAICloudTransport) {
		this.#transport = transport;
	}

	close(): void {
		this.#transport.close();
	}

	async open(
		options: { env?: string; repo?: string; resume?: string },
		signal: AbortSignal,
	): Promise<{ id: string; model: string }> {
		let response: Fields;
		if (options.resume) {
			response = decodeProto(
				await this.#transport.unary(
					"UpdateConfig",
					Buffer.concat([uintField(7, 1), bytesField(18, options.resume)]),
					signal,
				),
			);
		} else {
			const managed: Buffer[] = [];
			if (options.env) managed.push(bytesField(1, options.env));
			else if (options.repo) {
				managed.push(
					bytesField(1, "asenvcfg_base"),
					messageField(3, [
						messageField(1, [messageField(1, [bytesField(5, `https://github.com/${options.repo}`)])]),
						bytesField(2, options.repo.split("/")[1]),
					]),
				);
			}
			response = decodeProto(
				await this.#transport.unary(
					"Prewarm",
					Buffer.concat([
						messageField(10, [messageField(1, [messageField(1, managed)])]),
						bytesField(24, "codex_cloud"),
						messageField(28, [bytesField(1, "codex")]),
						...(managed.length ? [uintField(29, 1)] : []),
					]),
					signal,
				),
			);
		}
		const id = cloudId(string(message(response, options.resume ? 17 : 14), 14));
		if (!id || (options.resume && id !== options.resume))
			throw new OpenAICloudError("OpenAI returned an unexpected cloud session ID.");
		return { id, model: string(response, options.resume ? 10 : 7) };
	}

	async *#history(
		method: "ListTurns" | "ListItems",
		id: string,
		signal: AbortSignal,
		turnId?: string,
	): AsyncGenerator<Fields> {
		const items = method === "ListItems";
		const seen = new Set<string>();
		let cursor = "";
		do {
			const request = [bytesField(1, id), uintField(items ? 4 : 3, 100), uintField(items ? 5 : 4, 1)];
			if (turnId) request.push(bytesField(2, turnId));
			if (cursor) request.push(bytesField(items ? 3 : 2, cursor));
			const response = decodeProto(await this.#transport.unary(method, Buffer.concat(request), signal));
			for (const row of entries(message(response, 1), 1)) yield decodeProto(row);
			cursor = string(response, 2);
			if (seen.has(cursor)) throw new OpenAICloudError("OpenAI returned a repeated history cursor.");
			seen.add(cursor);
		} while (cursor);
	}

	async readHistory(id: string, signal: AbortSignal): Promise<{ turns: Map<string, CloudTurn>; active: string }> {
		const turns = new Map<string, CloudTurn>();
		let active = "";
		for await (const fields of this.#history("ListTurns", id, signal)) {
			const info = readTurn(fields);
			if (info.status === 4) active = info.id;
			turns.set(info.id, {
				id: info.id,
				prompt: "",
				parts: new Map(),
				stopReason: info.status === 2 ? "aborted" : info.status === 3 ? "error" : undefined,
				errorMessage: info.error || undefined,
			});
		}
		if (turns.size) {
			for await (const fields of this.#history("ListItems", id, signal)) {
				const turn = turns.get(string(fields, 1));
				const item = readItem(message(fields, 2));
				if (turn && item) turns.set(turn.id, applyCloudItem(turn, item));
			}
		}
		return { turns, active };
	}

	async send(id: string, prompt: string, signal: AbortSignal): Promise<TurnState> {
		const messageId = randomUUID();
		const reply = decodeProto(
			await this.#transport.unary(
				"AddUserMessage",
				Buffer.concat([
					bytesField(4, messageId),
					messageField(11, [messageField(1, [messageField(1, [bytesField(1, prompt)])])]),
					bytesField(23, id),
					uintField(30, 3),
				]),
				signal,
			),
		);
		if (string(reply, 3) !== messageId || number(reply, 2) !== 1) {
			throw new OpenAICloudError(
				"OpenAI did not confirm that the prompt started. Reopen the session to check its status.",
			);
		}
		return readTurn(message(reply, 1));
	}

	async interrupt(id: string, turnId: string, signal: AbortSignal): Promise<void> {
		await this.#transport.unary("InterruptTurn", Buffer.concat([bytesField(1, id), bytesField(2, turnId)]), signal);
	}

	async *events(id: string, signal: AbortSignal, onReady?: () => void): AsyncGenerator<OpenAICloudEvent> {
		for await (const frame of this.#transport.attach(bytesField(1, id), signal, onReady)) {
			const event = decodeProto(frame);
			if (event.has(2)) {
				yield { kind: "input-request" };
				continue;
			}
			const notification = message(event, 1);
			const tag = [...notification.keys()].at(-1);
			if (tag === undefined) continue;
			const data = message(message(notification, tag), 2);
			if ((tag === 21 || tag === 23) && string(data, 1) === id) {
				yield { kind: "turn", turn: readTurn(message(data, 2)) };
			} else if ((tag === 27 || tag === 31) && string(data, 3) === id) {
				const item = readItem(message(data, tag === 27 ? 1 : 2));
				if (item) yield { kind: "item", turnId: string(data, 4), item };
			} else if (tag === 32 && string(data, 3) === id) {
				yield { kind: "text", turnId: string(data, 4), itemId: string(data, 2), delta: string(data, 1) };
			}
		}
	}
}
