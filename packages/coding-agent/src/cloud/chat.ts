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
export const CLOUD_AUTO_MODEL = "auto";

function snapshot(result: JsonObject): JsonObject {
	return object(result.snapshot);
}

function displayText(value: unknown): string {
	return string(value) || string(object(value).markdown);
}

function turnError(part: JsonObject): { message: string; detail: string } {
	const error = object(part.error);
	const message = displayText(error.message) || displayText(part.message) || "GitHub did not provide error details.";
	const labels = new Set<string>();
	for (const value of [error.code ?? part.code, error.errorType, error.status ?? part.status]) {
		if (typeof value === "number" && Number.isSafeInteger(value)) labels.add(String(value));
		else if (typeof value === "string" && /^[\w.-]{1,80}$/u.test(value)) labels.add(value);
	}
	return { message, detail: labels.size ? `[${[...labels].join(", ")}] ${message}` : message };
}

function workspacePath(path: string): string {
	return path.startsWith("/") && !path.includes("\0")
		? `file://${path.split("/").map(encodeURIComponent).join("/")}`
		: "";
}

function tokenCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Context-window figures the cloud host may report alongside token usage.
 *
 * The field names follow the Copilot runtime's `session.usage_info` event
 * (`currentTokens`, `tokenLimit`, `systemTokens`, `conversationTokens`,
 * `toolDefinitionsTokens`). AHP only projects this when the host chooses to;
 * older hosts send none of it, which is why every field is optional.
 */
export interface CloudContextInfo {
	currentTokens?: number;
	tokenLimit?: number;
	systemTokens?: number;
	conversationTokens?: number;
	toolDefinitionsTokens?: number;
}

function contextInfo(usage: JsonObject): CloudContextInfo | undefined {
	const meta = object(usage._meta);
	const candidates = [
		usage,
		object(usage.contextInfo),
		object(usage.usageInfo),
		object(meta["copilot.contextInfo"]),
		object(meta["copilot.usageInfo"]),
	];
	let info: CloudContextInfo | undefined;
	for (const candidate of candidates) {
		const parsed: CloudContextInfo = {
			...(tokenCount(candidate.currentTokens) === undefined
				? {}
				: { currentTokens: tokenCount(candidate.currentTokens) }),
			...(tokenCount(candidate.tokenLimit) === undefined ? {} : { tokenLimit: tokenCount(candidate.tokenLimit) }),
			...(tokenCount(candidate.systemTokens) === undefined
				? {}
				: { systemTokens: tokenCount(candidate.systemTokens) }),
			...(tokenCount(candidate.conversationTokens) === undefined
				? {}
				: { conversationTokens: tokenCount(candidate.conversationTokens) }),
			...(tokenCount(candidate.toolDefinitionsTokens) === undefined
				? {}
				: { toolDefinitionsTokens: tokenCount(candidate.toolDefinitionsTokens) }),
		};
		if (Object.keys(parsed).length) info = { ...info, ...parsed };
	}
	return info;
}

function turnUsage(value: unknown): CloudTurnUsage | undefined {
	const usage = object(value);
	const input = tokenCount(usage.inputTokens);
	const output = tokenCount(usage.outputTokens);
	const cacheRead = tokenCount(usage.cacheReadTokens);
	if (input === undefined && output === undefined && cacheRead === undefined) return undefined;
	const context = contextInfo(usage);
	return {
		input: input ?? 0,
		output: output ?? 0,
		cacheRead: cacheRead ?? 0,
		model: string(usage.model) || undefined,
		...(context ? { context } : {}),
	};
}

export interface CloudModelLimits {
	maxContextWindow?: number;
	maxPromptTokens?: number;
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

export interface CloudTurnUsage {
	input: number;
	output: number;
	cacheRead: number;
	model?: string;
	context?: CloudContextInfo;
}

export interface CloudTurn {
	id: string;
	prompt: string;
	parts: Map<string, CloudResponsePart>;
	shellOutput?: string;
	shellExitCode?: number;
	stopReason?: "error" | "aborted";
	errorMessage?: string;
	resumable?: boolean;
	modelUnavailable?: boolean;
	model?: string;
	usage?: CloudTurnUsage;
}

export interface CloudModelInfo {
	id: string;
	name: string;
	maxContextWindow?: number;
	maxPromptTokens?: number;
}

export type CloudResponsePart = { kind: "markdown"; text: string } | CloudToolCall;

export interface CloudToolCall {
	kind: "tool";
	name: string;
	label: string;
	input?: string;
	output?: string;
	status: string;
	isError?: boolean;
}

function toolContent(content: unknown): { text: string; exitCode?: number } {
	let exitCode: number | undefined;
	const lines = records(content).flatMap((item) => {
		if (item.type === "text") return [string(item.text)];
		if (item.type !== "terminal") return [];
		const result = object(item.result);
		if (typeof result.exitCode === "number") exitCode = result.exitCode;
		return [string(result.preview), ...(result.truncated === true ? ["[Output truncated by GitHub]"] : [])];
	});
	return { text: lines.filter(Boolean).join("\n"), exitCode };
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
	#title: string;
	#active = "";
	#serverSeq = -1;
	#status = "";
	onChange?: () => void;
	onModelUnavailable?: (model: string) => void;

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
		const sessionState = object(session.snapshot.state);
		this.#title = string(sessionState.title) || string(object(sessionState.summary).title);
		const config = object(sessionState.config);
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
				if ((channel && event.channel === channel) || event.channel === session.sessionUri) {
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

	get activeTurnId(): string {
		return this.#active;
	}

	get turns(): ReadonlyMap<string, CloudTurn> {
		return this.#turns;
	}

	get title(): string {
		return this.#title;
	}

	setTitle(title: string): void {
		this.#relay.dispatch(this.#sessionChannel, { type: "session/titleChanged", title });
		this.#status = "Waiting for GitHub to confirm the cloud session name…";
		this.onChange?.();
	}

	async #hostModels(signal: AbortSignal): Promise<CloudModelInfo[]> {
		const { state } = snapshot(await this.#relay.request("subscribe", { channel: root }, signal));
		const provider = records(object(state).agents).find((agent) => agent.provider === "copilot");
		return records(provider?.models).flatMap((model) => {
			const id = string(model.id);
			if (!id || /[\s\u0000-\u001f\u007f-\u009f]/u.test(id)) return [];
			const maxContextWindow = tokenCount(model.maxContextWindow ?? model.maxContextWindowTokens);
			const maxPromptTokens = tokenCount(model.maxPromptTokens);
			return [
				{
					id,
					name: string(model.name) || id,
					...(maxContextWindow ? { maxContextWindow } : {}),
					...(maxPromptTokens ? { maxPromptTokens } : {}),
				},
			];
		});
	}

	async listModels(github: GitHubCloud, signal: AbortSignal): Promise<CloudModelInfo[]> {
		try {
			const models = await this.#hostModels(signal);
			if (models.length) return models;
		} catch (error) {
			signal.throwIfAborted();
			if (!(error instanceof CloudError)) throw error;
		}
		return github.listModels(signal);
	}

	/** Context-window limits the host advertises for its models; empty when GitHub does not report them. */
	async modelLimits(signal: AbortSignal): Promise<Map<string, CloudModelLimits>> {
		const limits = new Map<string, CloudModelLimits>();
		try {
			for (const model of await this.#hostModels(signal)) {
				if (model.maxContextWindow === undefined && model.maxPromptTokens === undefined) continue;
				limits.set(model.id, {
					...(model.maxContextWindow ? { maxContextWindow: model.maxContextWindow } : {}),
					...(model.maxPromptTokens ? { maxPromptTokens: model.maxPromptTokens } : {}),
				});
			}
		} catch (error) {
			signal.throwIfAborted();
			if (!(error instanceof CloudError)) throw error;
		}
		return limits;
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

	status(): string {
		const approvals = [...this.#approvals.values()];
		if (approvals.length) {
			const approval = approvals[0];
			const choices = approval.options.map((item, index) => `${index + 1}. ${displayText(item.label)}`);
			return `${approval.message}\n${choices.length ? `${choices.join("\n")}\nUse /approve <number> or /deny.` : "Use /approve or /deny."}`;
		}
		return this.#status || (this.busy ? "Working…" : "");
	}

	send(prompt: string, model = CLOUD_AUTO_MODEL): void {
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
			message: { text: prompt, origin: { kind: "user" }, ...(!shell ? { model: { id: model } } : {}) },
		});
		this.#active = id;
		this.#status = "";
		this.#turns.set(id, { id, prompt, parts: new Map(), model: shell ? undefined : model });
		this.onChange?.();
	}

	retry(model: string): void {
		if (this.busy) throw new CloudError("Wait for the current reply or use Escape to cancel it.");
		if (this.#configChange) throw new CloudError("Wait for GitHub to confirm the cloud setting.");
		const last = [...this.#turns.values()].at(-1);
		if (last?.stopReason !== "error") throw new CloudError("The latest cloud turn did not fail.");
		if (last.modelUnavailable && ![...last.parts.values()].some((part) => part.kind === "tool")) {
			this.send(last.prompt, model);
			return;
		}
		if (!last.resumable) throw new CloudError("GitHub did not mark the failed turn as resumable.");
		this.#relay.dispatch(this.#channel, { type: "chat/turnResume", turnId: last.id });
		this.#active = last.id;
		this.#status = "Waiting for GitHub to resume the turn…";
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
		const message = object(raw.message);
		const turn: CloudTurn = {
			id,
			prompt: string(message.text),
			parts: new Map(),
			model: string(object(message.model).id),
		};
		const usage = turnUsage(raw.usage);
		if (usage) turn.usage = usage;
		if (raw.state === "cancelled") turn.stopReason = "aborted";
		const parts = records(raw.responseParts);
		for (const part of parts) {
			if (part.kind === "markdown" && typeof part.id === "string") {
				turn.parts.set(part.id, { kind: "markdown", text: string(part.content) });
			}
			if (
				part.kind === "error" &&
				id !== this.#active &&
				(raw.state === "error" || (raw.state === undefined && part === parts.at(-1)))
			) {
				this.#recordError(turn, part);
				if (part !== parts.at(-1)) turn.resumable = false;
			}
			if (part.kind === "toolCall") {
				const call = object(part.toolCall);
				this.#recordTool(turn, call, string(call.status));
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

	#recordError(turn: CloudTurn, part: JsonObject): void {
		const failure = turnError(part);
		turn.stopReason = "error";
		turn.errorMessage = failure.detail;
		turn.resumable = part.resumable === true;
		const unavailable = /(?:^|: )Model "([^"]+)" is not available[.!]?$/u.exec(failure.message)?.[1];
		turn.modelUnavailable = Boolean(unavailable && unavailable === turn.model && unavailable !== CLOUD_AUTO_MODEL);
	}

	#recordTool(turn: CloudTurn | undefined, call: JsonObject, status?: string): void {
		const id = string(call.toolCallId);
		if (!turn || !id) return;
		const result = object(call.result);
		const { text, exitCode } = toolContent(result.content ?? call.content);
		if (this.supportsShell && turn.prompt.startsWith("!")) {
			if (text) turn.shellOutput = text;
			if (exitCode !== undefined) turn.shellExitCode = exitCode;
			return;
		}
		const part = turn.parts.get(id);
		const previous = part?.kind === "tool" ? part : undefined;
		const state = status || previous?.status || "streaming";
		const name = string(call.toolName) || previous?.name || "Tool";
		const isError = typeof result.success === "boolean" ? !result.success : previous?.isError;
		const error = displayText(object(result.error).message) || displayText(call.reasonMessage) || string(call.reason);
		const summary = displayText(result.pastTenseMessage) || displayText(call.invocationMessage);
		turn.parts.set(id, {
			kind: "tool",
			name,
			label: string(call.displayName) || previous?.label || name,
			input: string(call.editedToolInput) || string(call.toolInput) || string(call.partialInput) || previous?.input,
			output:
				[text, error].filter(Boolean).join("\n") ||
				(state === "cancelled" ? previous?.output || "Tool call cancelled." : summary || previous?.output),
			status: state,
			isError: state === "cancelled" || isError,
		});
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
			if (action.type !== "session/configChanged" && action.type !== "session/titleChanged") return;
			if (typeof event.serverSeq === "number") {
				if (event.serverSeq <= this.#sessionSeq) return;
				this.#sessionSeq = event.serverSeq;
			}
			const origin = object(event.origin);
			if (action.type === "session/titleChanged") {
				if (!event.rejectionReason) this.#title = string(action.title);
				if (origin.clientId === this.#clientId) {
					this.#status = event.rejectionReason
						? `GitHub rejected the cloud session name: ${string(event.rejectionReason)}`
						: `Cloud session named ${this.#title}.`;
				}
				this.onChange?.();
				return;
			}
			const pending = this.#configChange;
			const ours = pending && origin.clientId === this.#clientId && origin.clientSeq === pending.clientSeq;
			const patch = object(action.config);
			if (!event.rejectionReason) {
				this.#configValues = action.replace === true ? patch : { ...this.#configValues, ...patch };
			}
			if (pending && (ours || (!event.rejectionReason && patch[pending.key] === pending.value))) {
				clearTimeout(pending.timeout);
				this.#configChange = undefined;
				this.#status = event.rejectionReason
					? `GitHub rejected the cloud setting change: ${string(event.rejectionReason)}`
					: "";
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
				turn.stopReason = "error";
				turn.errorMessage = string(event.rejectionReason) || "The cloud agent did not accept this message.";
				this.#turns.set(turnId, { ...turn });
				if (turnId === this.#active) this.#active = "";
			} else {
				if (action.type === "chat/turnResume" && turnId === this.#active) this.#active = "";
				this.#status = string(event.rejectionReason) || "The cloud agent did not accept this action.";
			}
			this.onChange?.();
			return;
		}
		switch (action.type) {
			case "chat/turnStarted":
				if (!turnId) return;
				this.#active = turnId;
				this.#status = "";
				if (!turn) {
					const message = object(action.message);
					this.#turns.set(turnId, {
						id: turnId,
						prompt: string(message.text),
						parts: new Map(),
						model: string(object(message.model).id),
					});
				}
				break;
			case "chat/turnResume":
				if (!turn) return;
				this.#active = turnId;
				this.#status = "";
				turn.stopReason = undefined;
				turn.errorMessage = undefined;
				turn.resumable = undefined;
				turn.modelUnavailable = undefined;
				break;
			case "chat/responsePart": {
				const part = object(action.part);
				if (part.kind === "markdown" && typeof part.id === "string") {
					turn?.parts.set(part.id, { kind: "markdown", text: string(part.content) });
				}
				if (part.kind === "toolCall") {
					const call = object(part.toolCall);
					this.#recordTool(turn, call, string(call.status));
				}
				break;
			}
			case "chat/delta": {
				const partId = string(action.partId);
				const part = turn?.parts.get(partId);
				if (partId && part?.kind !== "tool") {
					turn?.parts.set(partId, { kind: "markdown", text: `${part?.text ?? ""}${string(action.content)}` });
				}
				break;
			}
			case "chat/toolCallStart":
				this.#recordTool(turn, action, "streaming");
				break;
			case "chat/toolCallDelta": {
				const part = turn?.parts.get(string(action.toolCallId));
				const input = part?.kind === "tool" ? (part.input ?? "") : "";
				this.#recordTool(turn, { ...action, partialInput: input + string(action.content), content: undefined });
				break;
			}
			case "chat/toolCallReady":
				this.#recordTool(turn, action, action.confirmed ? "running" : "pending-confirmation");
				if (!action.confirmed) this.#rememberApproval(action, false);
				break;
			case "chat/toolCallContentChanged":
				this.#recordTool(turn, action);
				break;
			case "chat/toolCallComplete":
				this.#recordTool(
					turn,
					action,
					action.requiresResultConfirmation ? "pending-result-confirmation" : "completed",
				);
				if (action.requiresResultConfirmation) this.#rememberApproval(action, true);
				else this.#approvals.delete(string(action.toolCallId));
				break;
			case "chat/toolCallConfirmed":
			case "chat/toolCallResultConfirmed":
				this.#recordTool(
					turn,
					action,
					action.approved === false
						? "cancelled"
						: action.type === "chat/toolCallConfirmed"
							? "running"
							: "completed",
				);
				this.#approvals.delete(string(action.toolCallId));
				break;
			case "chat/activityChanged":
				this.#status = string(action.activity);
				break;
			case "chat/usage": {
				const usage = turnUsage(action.usage);
				if (turn && usage) turn.usage = usage;
				break;
			}
			case "chat/error":
			case "chat/turnCancelled":
			case "chat/turnComplete":
				if (turn && action.type === "chat/error") {
					this.#recordError(turn, object(action.part));
					if (turn.modelUnavailable && turn.model) this.onModelUnavailable?.(turn.model);
				} else if (turn && action.type === "chat/turnCancelled") {
					turn.stopReason = "aborted";
				}
				if (turnId === this.#active) {
					this.#active = "";
					this.#status = "";
					this.#approvals.clear();
				}
				break;
			default:
				return;
		}
		if (turn) this.#turns.set(turnId, { ...turn });
		this.onChange?.();
	}
}
