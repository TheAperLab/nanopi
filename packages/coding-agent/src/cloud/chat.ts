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
	readonly #sessionChannel: string;
	readonly #clientId: string;
	readonly #configProperties: JsonObject;
	readonly supportsShell: boolean;
	readonly #turns = new Map<string, CloudTurn>();
	readonly #approvals = new Map<string, PendingApproval>();
	#configValues: JsonObject;
	#configChange?: { key: string; value: string; clientSeq: number; timeout: ReturnType<typeof setTimeout> };
	#sessionSeq: number;
	#active = "";
	#serverSeq = -1;
	#status = "";
	onChange?: () => void;

	private constructor(
		relay: CloudRelay,
		channel: string,
		state: JsonObject,
		session: { channel: string; snapshot: JsonObject; clientId: string; supportsShell: boolean },
	) {
		this.#relay = relay;
		this.#channel = channel;
		this.#sessionChannel = session.channel;
		this.#clientId = session.clientId;
		this.supportsShell = session.supportsShell;
		this.#sessionSeq = typeof session.snapshot.fromSeq === "number" ? session.snapshot.fromSeq : -1;
		const config = object(object(session.snapshot.state).config);
		this.#configProperties = object(object(config.schema).properties);
		this.#configValues = object(config.values);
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
			const buffered: JsonObject[] = [];
			let channel = "";
			relay.onAction = (event) => {
				if (
					(channel && event.channel === channel) ||
					(event.channel === session.sessionUri && object(event.action).type === "session/configChanged")
				) {
					buffered.push(event);
				}
			};
			let sessionSnapshot: JsonObject;
			try {
				sessionSnapshot = snapshot(await relay.request("subscribe", { channel: session.sessionUri }, signal));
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
				sessionSnapshot = snapshot(await relay.request("subscribe", { channel: session.sessionUri }, signal));
			}
			for (let attempt = 0; object(sessionSnapshot.state).lifecycle === "creating" && attempt < 20; attempt++) {
				await delay(1000, undefined, { signal });
				sessionSnapshot = snapshot(await relay.request("subscribe", { channel: session.sessionUri }, signal));
			}
			const sessionState = object(sessionSnapshot.state);
			channel = string(sessionState.defaultChat) || string(records(sessionState.chats)[0]?.resource);
			if (!/^ahp-chat:\/[\w-]+$/u.test(channel) || sessionState.lifecycle !== "ready")
				throw new CloudError("The GitHub agent did not make its chat available.");
			const current = snapshot(await relay.request("subscribe", { channel }, signal));
			if (!current.state) throw new CloudError("The GitHub agent did not return the cloud chat state.");
			const chat = new CloudChat(relay, channel, current, {
				channel: session.sessionUri,
				snapshot: sessionSnapshot,
				clientId: credentials.clientId,
				supportsShell: result.terminalCommandPrefix === "!",
			});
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
		clearTimeout(this.#configChange?.timeout);
		this.#relay.close();
	}

	get waitingForApproval(): boolean {
		return this.#approvals.size > 0;
	}

	get busy(): boolean {
		return Boolean(this.#active);
	}

	get mode(): string {
		return string(this.#configValues.mode);
	}

	get approvalMode(): string {
		const effective = string(this.#configValues.effectiveApprovalMode);
		return effective && effective !== "unknown" ? effective : this.requestedApprovalMode;
	}

	get requestedApprovalMode(): string {
		return string(this.#configValues.approvalMode);
	}

	get approvalModes(): string[] {
		const advertised = this.#configOptions("approvalMode");
		const available = this.#configValues.availableApprovalModes;
		return Array.isArray(available) ? advertised.filter((mode) => available.includes(mode)) : advertised;
	}

	setPlanMode(enabled: boolean): void {
		const mode = enabled ? "plan" : "interactive";
		this.#changeConfig("mode", mode, this.#configOptions("mode"));
	}

	setApprovalMode(mode: string): void {
		this.#changeConfig("approvalMode", mode, this.approvalModes);
	}

	#configOptions(key: string): string[] {
		const property = object(this.#configProperties[key]);
		return property.sessionMutable === true && Array.isArray(property.enum)
			? property.enum.filter((value): value is string => typeof value === "string")
			: [];
	}

	#changeConfig(key: string, value: string, allowed: string[]): void {
		if (!allowed.includes(value)) throw new CloudError("GitHub does not offer this setting for the cloud session.");
		if (this.#configChange) throw new CloudError("Wait for GitHub to confirm the previous setting change.");
		if (this.#configValues[key] === value) return;
		const clientSeq = this.#relay.dispatch(this.#sessionChannel, {
			type: "session/configChanged",
			config: { [key]: value },
		});
		const timeout = setTimeout(() => {
			this.#configChange = undefined;
			this.#status = "GitHub did not confirm the cloud setting change.";
			this.onChange?.();
		}, 10_000);
		this.#configChange = { key, value, clientSeq, timeout };
		this.#status = "Waiting for GitHub to confirm the cloud setting…";
		this.onChange?.();
	}

	transcript(): string {
		return [...this.#turns.values()]
			.map((turn) => {
				const response = [...turn.parts.values()].join("");
				const shell = this.supportsShell && turn.prompt.startsWith("!");
				return `${shell ? "Shell" : "You"}\n${turn.prompt}${response ? `\n\n${shell ? "Output" : "Copilot"}\n${response}` : ""}${turn.status ? `\n${turn.status}` : ""}`;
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

	send(prompt: string, model?: string): void {
		if (this.busy) throw new CloudError("Wait for the current reply or use Escape to cancel it.");
		if (this.#configChange) throw new CloudError("Wait for GitHub to confirm the cloud setting.");
		const shell = prompt.startsWith("!");
		if (shell && !this.supportsShell) throw new CloudError("GitHub did not advertise shell commands for this chat.");
		if (shell && !prompt.slice(1).trim()) throw new CloudError("Enter a command after !.");
		const id = randomUUID();
		this.#relay.dispatch(this.#channel, {
			type: "chat/turnStarted",
			turnId: id,
			startedAt: new Date().toISOString(),
			message: { text: prompt, origin: { kind: "user" }, ...(model && !shell ? { model: { id: model } } : {}) },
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
			if (part.kind === "toolCall") {
				const call = object(part.toolCall);
				this.#shellOutput(turn, call.toolCallId, call.content ?? object(call.result).content);
				if (
					id === this.#active &&
					(call.status === "pending-confirmation" || call.status === "pending-result-confirmation")
				) {
					this.#rememberApproval(call, call.status === "pending-result-confirmation");
				}
			}
		}
		this.#turns.set(id, turn);
	}

	#shellOutput(turn: CloudTurn | undefined, toolCallId: unknown, content: unknown): void {
		if (!this.supportsShell || !turn?.prompt.startsWith("!") || typeof toolCallId !== "string") return;
		const lines = records(content)
			.flatMap((item) => {
				if (item.type === "text") return [string(item.text)];
				if (item.type !== "terminal") return [];
				const result = object(item.result);
				return [
					string(result.preview),
					...(result.truncated === true ? ["[Output truncated by GitHub]"] : []),
					...(typeof result.exitCode === "number" ? [`Exit code: ${result.exitCode}`] : []),
				];
			})
			.filter(Boolean);
		if (lines.length) turn.parts.set(toolCallId, lines.join("\n"));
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
		if (event.channel === this.#sessionChannel) {
			const action = object(event.action);
			if (action.type !== "session/configChanged") return;
			if (typeof event.serverSeq === "number") {
				if (event.serverSeq <= this.#sessionSeq) return;
				this.#sessionSeq = event.serverSeq;
			}
			const pending = this.#configChange;
			const origin = object(event.origin);
			const ours = pending && origin.clientId === this.#clientId && origin.clientSeq === pending.clientSeq;
			const patch = object(action.config);
			if (!event.rejectionReason) {
				this.#configValues = action.replace === true ? patch : { ...this.#configValues, ...patch };
			}
			if (pending && (ours || (!event.rejectionReason && patch[pending.key] === pending.value))) {
				clearTimeout(pending.timeout);
				this.#configChange = undefined;
				this.#status = event.rejectionReason ? "GitHub rejected the cloud setting change." : "";
			}
			this.onChange?.();
			return;
		}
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
				this.#shellOutput(turn, action.toolCallId, object(action.result).content);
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
