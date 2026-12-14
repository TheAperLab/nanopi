import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
	CloudError,
	type CloudSession,
	type GitHubCloud,
	type JsonObject,
	object,
	type RelayCredentials,
	records,
	string,
} from "./github.ts";
import { AhpError, CloudRelay } from "./relay.ts";
import { githubRepositoryFromRemote } from "./repository.ts";

const root = "ahp-root://";

function snapshot(result: JsonObject): JsonObject {
	return object(result.snapshot);
}

function displayText(value: unknown): string {
	return string(value) || string(object(value).markdown);
}

function workspacePath(path: string): string {
	return path.startsWith("/") && !path.includes("\0")
		? `file://${path.split("/").map(encodeURIComponent).join("/")}`
		: "";
}

async function prepareRepository(relay: CloudRelay, repo: string, signal: AbortSignal): Promise<string> {
	const deadline = AbortSignal.timeout(300_000);
	const checkoutSignal = AbortSignal.any([signal, deadline]);
	const readProjects = async () => {
		const current = object(snapshot(await relay.request("subscribe", { channel: root }, checkoutSignal)).state);
		return records(object(object(object(current.config).values).copilot).projects);
	};
	try {
		const expected = repo.toLowerCase();
		let project = (await readProjects()).find(
			(entry) =>
				entry.status !== "failed" &&
				githubRepositoryFromRemote(string(entry.remoteUrl))?.toLowerCase() === expected,
		);
		if (!project) {
			const clone = await relay.request(
				"extensions/cloneProject",
				{ url: `https://github.com/${repo}`, depth: 1 },
				checkoutSignal,
			);
			project = object(clone.project);
		}
		const id = string(project.id);
		if (!id) throw new CloudError("GitHub did not report a repository checkout.");
		while (!checkoutSignal.aborted) {
			if (project.status === "ready" || (project.status === undefined && project.git === true)) {
				const workdir = workspacePath(string(project.path));
				if (workdir && project.git === true) return workdir;
				break;
			}
			if (project.status === "failed") break;
			await delay(2000, undefined, { signal: checkoutSignal });
			project = (await readProjects()).find((entry) => entry.id === id) ?? project;
		}
	} catch (error) {
		if (!deadline.aborted || signal.aborted) throw error;
	}
	throw new CloudError("GitHub did not finish checking out the repository in the sandbox.");
}

interface CloudTurn {
	id: string;
	prompt: string;
	parts: Map<string, string>;
	status?: string;
}

interface PendingApproval {
	toolCallId: string;
	message: string;
	result: boolean;
	options: JsonObject[];
}

export class CloudChat {
	readonly #relay: CloudRelay;
	readonly #channel: string;
	readonly #turns = new Map<string, CloudTurn>();
	readonly #approvals = new Map<string, PendingApproval>();
	#active = "";
	#serverSeq = -1;
	#status = "";
	onChange?: () => void;

	private constructor(relay: CloudRelay, channel: string, state: JsonObject) {
		this.#relay = relay;
		this.#channel = channel;
		this.#serverSeq = typeof state.fromSeq === "number" ? state.fromSeq : -1;
		const chatState = object(state.state);
		for (const turn of records(chatState.turns)) this.#loadTurn(turn);
		const activeTurn = object(chatState.activeTurn);
		this.#active = string(activeTurn.id);
		if (this.#active) this.#loadTurn(activeTurn);
		this.#status = string(chatState.activity);
	}

	static async open(
		github: GitHubCloud,
		session: CloudSession,
		options: { create: boolean; repo?: string; credentials?: RelayCredentials; progress: (status: string) => void },
		signal: AbortSignal,
	): Promise<CloudChat> {
		const credentials =
			options.credentials ??
			(await github.connect(session, signal, () => options.progress("Starting GitHub's cloud sandbox…")));
		const relay = await CloudRelay.open(credentials, signal);
		try {
			const result = await relay.request(
				"initialize",
				{
					channel: root,
					clientId: credentials.clientId,
					clientInfo: { name: "nanopi" },
					protocolVersions: ["1.0.0", "0.9.0"],
					initialSubscriptions: [root],
				},
				signal,
			);
			if (!["1.0.0", "0.9.0"].includes(string(result.protocolVersion)))
				throw new CloudError("The cloud host selected an unsupported AHP version.");
			await relay.request(
				"authenticate",
				{
					channel: root,
					resource: "https://api.github.com",
					token: credentials.sealedToken,
				},
				signal,
			);
			let sessionState: JsonObject;
			try {
				sessionState = object(
					snapshot(await relay.request("subscribe", { channel: session.sessionUri }, signal)).state,
				);
			} catch (error) {
				if (!options.create || !(error instanceof AhpError) || ![-32001, -32008].includes(error.code ?? 0))
					throw error;
				let workdir: string | undefined;
				if (options.repo) {
					options.progress("Checking out the repository in GitHub's cloud sandbox…");
					workdir = await prepareRepository(relay, options.repo, signal);
				}
				await relay.request(
					"createSession",
					{
						channel: session.sessionUri,
						provider: "copilot",
						...(workdir ? { workingDirectories: [workdir] } : { _meta: { workspaceless: true } }),
					},
					signal,
				);
				sessionState = object(
					snapshot(await relay.request("subscribe", { channel: session.sessionUri }, signal)).state,
				);
			}
			for (let attempt = 0; sessionState.lifecycle === "creating" && attempt < 20; attempt++) {
				await delay(1000, undefined, { signal });
				sessionState = object(
					snapshot(await relay.request("subscribe", { channel: session.sessionUri }, signal)).state,
				);
			}
			const channel = string(sessionState.defaultChat) || string(records(sessionState.chats)[0]?.resource);
			if (!/^ahp-chat:\/[\w-]+$/u.test(channel) || sessionState.lifecycle !== "ready")
				throw new CloudError("The GitHub agent did not make its chat available.");
			const buffered: JsonObject[] = [];
			relay.onAction = (event) => {
				if (event.channel === channel) buffered.push(event);
			};
			const current = snapshot(await relay.request("subscribe", { channel }, signal));
			if (!current.state) throw new CloudError("The GitHub agent did not return the cloud chat state.");
			const chat = new CloudChat(relay, channel, current);
			relay.onAction = (event) => chat.#apply(event);
			for (const event of buffered) chat.#apply(event);
			return chat;
		} catch (error) {
			relay.close();
			throw error;
		}
	}

	get closed(): Promise<void> {
		return this.#relay.closed;
	}

	close(): void {
		this.#relay.close();
	}

	get waitingForApproval(): boolean {
		return this.#approvals.size > 0;
	}

	get busy(): boolean {
		return Boolean(this.#active);
	}

	transcript(): string {
		return [...this.#turns.values()]
			.map((turn) => {
				const response = [...turn.parts.values()].join("");
				return `You\n${turn.prompt}${response ? `\n\nCopilot\n${response}` : ""}${turn.status ? `\n${turn.status}` : ""}`;
			})
			.join("\n\n");
	}

	status(): string {
		const approvals = [...this.#approvals.values()];
		if (approvals.length) {
			const approval = approvals[0];
			const choices = approval.options.map((item, index) => `${index + 1}. ${displayText(item.label)}`);
			return `${approval.message}\n${choices.length ? `${choices.join("\n")}\nUse /approve <number> or /deny.` : "Use /approve or /deny."}`;
		}
		return this.#status || (this.busy ? "Copilot is working…" : "Enter a message. Use /exit to disconnect.");
	}

	send(prompt: string): void {
		if (this.busy) throw new CloudError("Wait for the current reply or use Escape to cancel it.");
		const id = randomUUID();
		this.#relay.dispatch(this.#channel, {
			type: "chat/turnStarted",
			turnId: id,
			startedAt: new Date().toISOString(),
			message: { text: prompt, origin: { kind: "user" } },
		});
		this.#active = id;
		this.#status = "";
		this.#turns.set(id, { id, prompt, parts: new Map() });
		this.onChange?.();
	}

	cancel(): void {
		if (this.#active)
			this.#relay.dispatch(this.#channel, { type: "chat/turnCancelled", turnId: this.#active, duration: 0 });
	}

	confirm(approved: boolean, choice?: number): void {
		const approval = this.#approvals.values().next().value;
		if (!approval || !this.#active) throw new CloudError("There is no pending tool approval.");
		const option = choice === undefined ? undefined : approval.options[choice - 1];
		if (approved && approval.options.length && option?.kind !== "approve")
			throw new CloudError("Choose an approval option by its number.");
		const optionId = string(
			option?.id ?? (!approved ? approval.options.find((item) => item.kind === "deny")?.id : undefined),
		);
		this.#relay.dispatch(this.#channel, {
			type: approval.result ? "chat/toolCallResultConfirmed" : "chat/toolCallConfirmed",
			turnId: this.#active,
			toolCallId: approval.toolCallId,
			approved,
			...(!approval.result && (approved ? { confirmed: "user-action" } : { reason: "denied" })),
			...(optionId ? { selectedOptionId: optionId } : {}),
		});
	}

	#loadTurn(raw: JsonObject): void {
		const id = string(raw.id);
		if (!id) return;
		const turn: CloudTurn = { id, prompt: string(object(raw.message).text), parts: new Map() };
		for (const part of records(raw.responseParts)) {
			if (part.kind === "markdown" && typeof part.id === "string") turn.parts.set(part.id, string(part.content));
			if (part.kind === "error") turn.status = "The cloud turn failed.";
			if (part.kind === "toolCall" && id === this.#active) {
				const call = object(part.toolCall);
				if (call.status === "pending-confirmation" || call.status === "pending-result-confirmation") {
					this.#rememberApproval(call, call.status === "pending-result-confirmation");
				}
			}
		}
		this.#turns.set(id, turn);
	}

	#rememberApproval(action: JsonObject, result: boolean): void {
		const toolCallId = string(action.toolCallId);
		if (!toolCallId) return;
		const message =
			displayText(action.invocationMessage) ||
			displayText(action.confirmationTitle) ||
			"Copilot requests permission for a cloud tool.";
		this.#approvals.set(toolCallId, { toolCallId, message, result, options: records(action.options) });
	}

	#apply(event: JsonObject): void {
		if (event.channel !== this.#channel) return;
		if (typeof event.serverSeq === "number") {
			if (event.serverSeq <= this.#serverSeq) return;
			this.#serverSeq = event.serverSeq;
		}
		const action = object(event.action);
		const turnId = string(action.turnId);
		const turn = this.#turns.get(turnId);
		if (event.rejectionReason) {
			if (turn && action.type === "chat/turnStarted") {
				turn.status = "The cloud agent did not accept this message.";
				if (turnId === this.#active) this.#active = "";
			} else this.#status = "The cloud agent did not accept this action.";
			this.onChange?.();
			return;
		}
		switch (action.type) {
			case "chat/turnStarted":
				if (!turnId) return;
				this.#active = turnId;
				this.#status = "";
				if (!turn)
					this.#turns.set(turnId, { id: turnId, prompt: string(object(action.message).text), parts: new Map() });
				break;
			case "chat/responsePart": {
				const part = object(action.part);
				if (part.kind === "markdown") turn?.parts.set(string(part.id), string(part.content));
				break;
			}
			case "chat/delta": {
				const partId = string(action.partId);
				turn?.parts.set(partId, `${turn.parts.get(partId) ?? ""}${string(action.content)}`);
				break;
			}
			case "chat/toolCallReady":
				if (!action.confirmed) this.#rememberApproval(action, false);
				break;
			case "chat/toolCallComplete":
				if (action.requiresResultConfirmation) this.#rememberApproval(action, true);
				else this.#approvals.delete(string(action.toolCallId));
				break;
			case "chat/toolCallConfirmed":
			case "chat/toolCallResultConfirmed":
				this.#approvals.delete(string(action.toolCallId));
				break;
			case "chat/activityChanged":
				this.#status = string(action.activity);
				break;
			case "chat/error":
			case "chat/turnCancelled":
			case "chat/turnComplete":
				if (turn && action.type !== "chat/turnComplete")
					turn.status = action.type === "chat/error" ? "The cloud turn failed." : "Cancelled.";
				if (turnId === this.#active) {
					this.#active = "";
					this.#status = "";
					this.#approvals.clear();
				}
				break;
			default:
				return;
		}
		this.onChange?.();
	}
}
