import { setTimeout as delay } from "node:timers/promises";
import { isGitHubRepository } from "./repository.ts";

const cloudApi = "https://api.githubcopilot.com/agents";

export type JsonObject = Record<string, unknown>;

export function object(value: unknown): JsonObject {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

export function records(value: unknown): JsonObject[] {
	return Array.isArray(value) ? value.map(object) : [];
}

export function string(value: unknown): string {
	return typeof value === "string" ? value : "";
}

export class CloudError extends Error {
	constructor(message: string, status?: number, rejectedCredential = false) {
		super(message);
		this.status = status;
		this.rejectedCredential = rejectedCredential;
	}
	readonly status: number | undefined;
	readonly rejectedCredential: boolean;
}

export interface CloudSession {
	taskId: string;
	environmentId: string;
	sessionId: string;
	sessionUri: string;
	repository?: string;
}

function taskRepository(task: JsonObject): string | undefined {
	const repository = string(object(task.repository).full_name);
	return isGitHubRepository(repository) ? repository : undefined;
}

function creditCount(value: unknown): number | undefined {
	if (typeof value !== "number" && !(typeof value === "string" && /^\d+(?:\.\d+)?$/u.test(value))) return undefined;
	const count = Number(value);
	return Number.isFinite(count) && count >= 0 ? count : undefined;
}

function recordedTurnCredits(events: JsonObject[], session: CloudSession): number | undefined {
	const turns = new Map<string, { seq: number; nano: number }>();
	for (const event of events) {
		if (
			event.session_id !== session.sessionId ||
			event.environment_id !== session.environmentId ||
			event.ns !== "ahp"
		)
			continue;
		const action = object(object(object(event.payload).data).action);
		if (action.type !== "chat/usage" || typeof action.turnId !== "string" || typeof event.seq !== "number") continue;
		const usage = object(object(object(action.usage)._meta)["copilot.turnUsage"]);
		const nano = creditCount(usage.totalNanoAiu);
		const previous = turns.get(action.turnId);
		if (nano !== undefined && usage.aiCreditsStatus !== "unavailable" && (!previous || previous.seq < event.seq)) {
			turns.set(action.turnId, { seq: event.seq, nano });
		}
	}
	return turns.size ? [...turns.values()].reduce((total, turn) => total + turn.nano, 0) / 1e9 : undefined;
}

export interface RelayCredentials {
	relayUrl: URL;
	clientId: string;
	sealedToken: string;
	toHost: string;
	toClient: string;
	broadcast: string;
}

export function cloudId(value: unknown): string {
	const id = string(value);
	return /^[\w-]{1,160}$/u.test(id) ? id : "";
}

function readSession(task: JsonObject): CloudSession {
	const taskId = cloudId(task.id);
	for (const session of records(task.sessions)) {
		const environmentId = cloudId(session.environment_id);
		const sessionId = cloudId(session.id);
		if (taskId && environmentId && environmentId !== "github-sandbox" && sessionId) {
			const resource = string(session.ahp_resource_uri);
			return {
				taskId,
				environmentId,
				sessionId,
				sessionUri: /^ahp-session:\/[\w-]+$/u.test(resource) ? resource : `ahp-session:/${sessionId}`,
				repository: taskRepository(task),
			};
		}
	}
	throw new CloudError("GitHub did not associate a sandbox session with the task.");
}

export class GitHubCloud {
	readonly #token: string;
	readonly #connectionSecrets = new Set<string>();

	constructor(token: string) {
		this.#token = token;
	}

	redact(value: string): string {
		for (const secret of this.#connectionSecrets) value = value.replaceAll(secret, "[redacted]");
		return value
			.replaceAll(this.#token, "[redacted]")
			.replace(/\b(?:gh[opurs]_[\w-]+|github_pat_[\w-]+|copilot-sealed\.v1\.[\w.-]+)/gu, "[redacted]")
			.replace(/\bBearer[ \t]+[\w.+/=-]+/giu, "Bearer [redacted]")
			.replace(/([?&](?:access_token|token|sig)=)[^\s&#"'<>]+/giu, "$1[redacted]");
	}

	async #request(operation: string, url: string, signal: AbortSignal, body?: JsonObject, accept = "application/json") {
		let response: Response;
		let data: JsonObject;
		try {
			response = await fetch(url, {
				method: body ? "POST" : "GET",
				headers: {
					Authorization: `Bearer ${this.#token}`,
					Accept: accept,
					"User-Agent": "nanopi-cloud",
					...(url.startsWith(`${cloudApi}/`) ? { "Copilot-Integration-Id": "nanopi" } : {}),
					...(body ? { "Content-Type": "application/json" } : {}),
				},
				body: body ? JSON.stringify(body) : undefined,
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
			});
			data = object(await response.json().catch(() => undefined));
		} catch {
			signal.throwIfAborted();
			throw new CloudError(`${operation} failed to reach GitHub.`);
		}
		if (!response.ok) {
			const message = string(data.message);
			const unsupportedApp =
				response.status === 403 && /require a supported GitHub App or OAuth App token/iu.test(message);
			let detail = "";
			if (unsupportedApp) detail = " A supported GitHub App or OAuth App user token is required.";
			else if (
				response.status === 403 &&
				/repository is not enabled for managed sandbox provisioning/iu.test(message)
			) {
				detail = " GitHub Copilot cloud sandboxes are disabled for this repository.";
			} else if (body?.repositories && (response.status === 403 || response.status === 404)) {
				detail = " GitHub did not allow a cloud sandbox for this repository with the current login.";
			}
			throw new CloudError(
				`${operation} failed (HTTP ${response.status}).${detail}`,
				response.status,
				response.status === 401 || unsupportedApp,
			);
		}
		return { response, data };
	}

	async create(repo: string | undefined, signal: AbortSignal): Promise<CloudSession> {
		const { data: account } = await this.#request("GitHub sign-in", "https://api.github.com/user", signal);
		const owner = cloudId(account.login);
		if (!owner) throw new CloudError("GitHub sign-in did not return a user account.", undefined, true);
		const [repoOwner, name] = repo?.split("/") ?? [];
		const { data } = await this.#request("Cloud sandbox creation", `${cloudApi}/tasks`, signal, {
			environment_id: "github-sandbox",
			...(repo ? { repositories: [{ owner: repoOwner, name }] } : { compute: { scope: owner } }),
		});
		return readSession(data);
	}

	async resume(taskId: string, signal: AbortSignal): Promise<CloudSession> {
		const { data } = await this.#request(
			"Cloud session lookup",
			`${cloudApi}/tasks/${encodeURIComponent(taskId)}`,
			signal,
		);
		const session = readSession(data);
		if (taskId !== session.taskId) throw new CloudError("GitHub returned a different cloud session.");
		return session;
	}

	async listSessions(signal: AbortSignal): Promise<{ id: string; title: string; repository?: string }[]> {
		const pages = await Promise.all(
			["type=chat", "with_repo=true&include_environment_kinds=managed-sandbox"].map((filter) =>
				this.#request("Cloud session list", `${cloudApi}/tasks?per_page=100&${filter}`, signal),
			),
		);
		const tasks = pages.flatMap(({ data }) => records(data.tasks));
		const sessions = new Map<string, { id: string; title: string; repository?: string; updated: number }>();
		for (const task of tasks) {
			const id = cloudId(task.id);
			if (
				!id ||
				task.archived_at ||
				task.remote_steerable !== true ||
				object(task.current_environment).kind !== "managed-sandbox"
			)
				continue;
			sessions.set(id, {
				id,
				title: string(task.name),
				repository: taskRepository(task),
				updated: Date.parse(string(task.updated_at)) || 0,
			});
		}
		return [...sessions.values()].sort((a, b) => b.updated - a.updated);
	}

	async accountCredits(signal: AbortSignal): Promise<{ used?: number; limit?: number }> {
		const { data } = await this.#request(
			"Copilot account usage",
			"https://api.github.com/copilot_internal/user",
			signal,
		);
		const snapshots = object(data.quota_snapshots);
		// GitHub can leave a zeroed premium bucket while reporting the account's credits under chat.
		for (const name of ["premium_interactions", "chat"]) {
			const quota = object(snapshots[name]);
			if (quota.has_quota === false || (quota.token_based_billing ?? data.token_based_billing) !== true) continue;
			const used = creditCount(quota.credits_used);
			const limit = creditCount(quota.entitlement);
			if (used === undefined || (used === 0 && !limit && quota.unlimited !== true)) continue;
			return { used, limit: quota.unlimited === true ? undefined : limit };
		}
		return {};
	}

	async listModels(signal: AbortSignal): Promise<{ id: string; name: string }[]> {
		const { data } = await this.#request("Copilot model list", "https://api.githubcopilot.com/models", signal);
		const available = records(data.data).filter(
			(model) =>
				/^[\w.-]{1,128}$/u.test(string(model.id)) &&
				model.model_picker_enabled === true &&
				object(model.policy).state !== "disabled" &&
				object(object(model.capabilities).supports).tool_calls !== false,
		);
		return [
			...new Map(
				available.map((model) => {
					const id = string(model.id);
					return [id, { id, name: string(model.name) || id }];
				}),
			).values(),
		];
	}

	async sessionCredits(
		session: CloudSession,
		signal: AbortSignal,
	): Promise<{ used?: number; reportedTurns?: boolean }> {
		const url = `${cloudApi}/tasks/${encodeURIComponent(session.taskId)}`;
		const { data: task } = await this.#request("Cloud session usage", url, signal);
		const sessions = records(task.sessions);
		if (task.id !== session.taskId || !sessions.some((entry) => entry.id === session.sessionId)) return {};
		const reported = object(sessions.find((entry) => entry.id === session.sessionId)?.usage);
		if (reported.type === "ai_credits" && creditCount(reported.credits) !== undefined) {
			return { used: creditCount(reported.credits) };
		}
		if (sessions.length === 1 && task.session_count === 1) {
			// The SDK event view is task-wide, so only use its checkpoint for a single-session task.
			const { data } = await this.#request("Cloud session usage", `${url}/events`, signal);
			const events = records(data.events);
			if (data.total === events.length) {
				for (const event of events.toReversed()) {
					if (event.type !== "session.usage_checkpoint") continue;
					const nano = creditCount(object(event.data).totalNanoAiu);
					if (nano !== undefined) return { used: nano / 1e9 };
				}
			}
		}
		const { data } = await this.#request(
			"Cloud session usage",
			`${url}/events`,
			signal,
			undefined,
			"application/vnd.github.ahp+json",
		);
		const events = records(data.events);
		return data.total === events.length ? { used: recordedTurnCredits(events, session), reportedTurns: true } : {};
	}

	async connect(session: CloudSession, signal: AbortSignal, waiting?: () => void): Promise<RelayCredentials> {
		const query = new URLSearchParams({ session_id: session.sessionId });
		const url = `${cloudApi}/environments/${encodeURIComponent(session.environmentId)}/connect?${query}`;
		const wakeSignal = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
		while (!wakeSignal.aborted) {
			const { response, data } = await this.#request("Cloud sandbox connection", url, wakeSignal);
			if (response.status === 200 && data.encrypted_github_token) return this.#readRelay(data);
			if (response.status !== 202 && !(response.status === 200 && data.access_token)) break;
			waiting?.();
			const retrySeconds = Number(response.headers.get("retry-after") ?? 5);
			await delay(
				Number.isFinite(retrySeconds) ? Math.min(30_000, Math.max(1000, retrySeconds * 1000)) : 5000,
				undefined,
				{ signal: wakeSignal },
			);
		}
		throw new CloudError("GitHub did not finish starting the cloud sandbox.");
	}

	#readRelay(data: JsonObject): RelayCredentials {
		const accessToken = string(data.access_token);
		const clientId = cloudId(data.client_id);
		const sealedToken = string(data.encrypted_github_token);
		const groups = object(data.groups);
		const toHost = string(groups.to_host);
		const toClient = string(groups.to_client);
		const broadcast = string(groups.broadcast);
		if (
			!accessToken ||
			!clientId ||
			!sealedToken.startsWith("copilot-sealed.v1.") ||
			!toHost ||
			!toClient ||
			!broadcast
		) {
			throw new CloudError("GitHub did not issue complete sandbox connection credentials.");
		}
		const endpoint = string(data.wps_endpoint).replace(/^(https?|wss?):\/\//iu, "");
		const relayUrl = URL.parse(`wss://${endpoint}`);
		if (
			!relayUrl?.hostname.endsWith(".webpubsub.azure.com") ||
			relayUrl.username ||
			relayUrl.password ||
			relayUrl.hash ||
			relayUrl.port
		) {
			throw new CloudError("GitHub returned an unexpected sandbox relay endpoint.");
		}
		relayUrl.searchParams.set("access_token", accessToken);
		relayUrl.searchParams.set("clientId", clientId);
		this.#connectionSecrets.add(accessToken);
		this.#connectionSecrets.add(sealedToken);
		return { relayUrl, clientId, sealedToken, toHost, toClient, broadcast };
	}
}
