import { createHash } from "node:crypto";
import type {
	Api,
	AssistantMessage,
	CacheChangeReason,
	CacheTelemetry,
	Message,
	Model,
	SimpleStreamOptions,
	SystemMessage,
	TranscriptContext,
	Usage,
} from "@nanopi/pi-ai";
import {
	getCurrentSystemMessage,
	getCurrentTools,
	getInitialSystemMessage,
	getSystemMessageText,
	renderSystemMessageUpdate,
	resolveTranscriptTools,
} from "@nanopi/pi-ai";
import { countTextTokens } from "@nanopi/pi-ai/module-surface";
import { getProviderEnvValue } from "@nanopi/pi-ai/utils/provider-env";
import { modelsMatch } from "./model-identity.ts";
import type { SessionEntry } from "./session-store.ts";
import { cacheUnknownTokens as getUnknown, hasReportedCache } from "./usage-totals.ts";

type Prefix = Pick<CacheTelemetry, "systemHash" | "toolsHash" | "prefixHash" | "toolSchemaTokens">;
type CacheShape = Prefix & {
	bodyHash: string;
	bodyMessages: number;
	carriedMessages: number;
	bodyChanged: boolean;
	firstChangedMessage?: number;
	modelKey: string;
	thinkingLevel: string;
	cacheRetention: NonNullable<CacheTelemetry["cacheRetention"]>;
	scopeHash?: string;
	requestStartedAt: number;
};

interface PriorRequest {
	usage: Usage;
	finishedAt: number;
	entryId?: string;
}

interface ObserveOptions {
	previous?: PriorRequest;
	/** Dispatch time when the caller observes after the request started. */
	requestStartedAt?: number;
	/** Equivalent to an expected context reset, e.g. a summary request. */
	contextReset?: boolean;
	bodyChange?: CacheTelemetry["bodyChange"];
	/** Payload hooks can change fields after this host-side probe. Never estimate client waste then. */
	unverifiedPayload?: boolean;
	/** A matching refresh of the conversation cache may be newer than the response. */
	warmedAt?: number;
}

export interface CacheObservation {
	prefixHash: string;
	finish(usage: Usage): CacheTelemetry;
}

function hash(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** Canonicalize objects, not arrays: tool declaration and schema array order can affect the provider prefix. */
function stableJson(value: unknown): string {
	return JSON.stringify(value, (_key, child: unknown) =>
		child && typeof child === "object" && !Array.isArray(child)
			? Object.fromEntries(Object.entries(child).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: child,
	);
}

const EMPTY_BODY = hash("nanopi-cache-body-v1");

type TranscriptCompat = {
	supportsMidConvoSystemMessages?: boolean;
	supportsMidConvoToolChanges?: boolean;
	supportsMidConvoToolAdditions?: boolean;
	supportsAdditionalTools?: boolean;
	supportsToolSearch?: boolean;
};

/** Match the adapter's transcript layout where it is declared; opaque adapter changes are not proof of a cache miss. */
function prefixLayout(model: Model<Api>, messages: readonly Message[]) {
	const compat = model.compat as TranscriptCompat | undefined;
	const mid = model.api === "nanopi-messages" || compat?.supportsMidConvoSystemMessages === true;
	const initial = getInitialSystemMessage(messages);
	if (!mid) return { mid, inlineTools: false, initial };
	if (model.api === "nanopi-messages") return { mid, inlineTools: true, initial };
	if (model.api === "anthropic-messages") {
		return {
			mid,
			inlineTools: compat?.supportsMidConvoToolChanges === true && !!initial?.toolsAdded?.length,
			initial,
		};
	}
	const additional =
		model.api === "openai-completions"
			? compat?.supportsMidConvoToolAdditions
			: compat?.supportsAdditionalTools || compat?.supportsToolSearch;
	return { mid, inlineTools: !!additional && resolveTranscriptTools(messages, true).anchorsAdditions, initial };
}

/**
 * One probe per request lane. No message text, options, or credentials are retained by the probe.
 *
 * Digest and prefix memoization relies on transcript messages (including nested content and
 * tool declarations) being immutable. Supply a new message object for any changed content.
 */
export class CacheProbe {
	private prefixMemo?: { key: string; refs: WeakRef<SystemMessage>[]; prefix: Prefix };
	private readonly digests = new WeakMap<Message, string>();
	private readonly inlineSystemDigests = new WeakMap<Message, string>();
	private body?: { digests: string[]; chain: string[] };

	observe(
		model: Model<Api>,
		context: TranscriptContext,
		options: SimpleStreamOptions | undefined,
		comparison: ObserveOptions = {},
	): CacheObservation | undefined {
		const requestStartedAt = comparison.requestStartedAt ?? Date.now();
		try {
			const cacheRetention =
				options?.cacheRetention ??
				(getProviderEnvValue("NANOPI_CACHE_RETENTION", options?.env) === "long" ? "long" : "short");
			const thinkingLevel = options?.reasoning ?? "off";
			const modelKey = `${model.provider}/${model.id}`;
			const scopeHash = comparison.unverifiedPayload
				? undefined
				: hash(
						stableJson([
							model.api,
							model.baseUrl,
							options?.sessionId,
							cacheRetention,
							thinkingLevel,
							options?.thinkingBudgets,
							options?.toolChoice,
							model.compat,
						]),
					);
			const priorCache = comparison.previous?.usage.cache;
			const previous = priorCache?.version === 1 ? priorCache : undefined;
			const layout = prefixLayout(model, context.messages);
			const prefix = this.fingerprintPrefix(context.messages, layout, scopeHash ?? modelKey);
			const shape = {
				...prefix,
				...this.fingerprintBody(context.messages, layout, previous),
				modelKey,
				thinkingLevel,
				cacheRetention,
				scopeHash,
				requestStartedAt,
			};
			const ttlSeconds = cacheRetention === "none" ? undefined : model.promptCache?.[cacheRetention];
			return { prefixHash: prefix.prefixHash, finish: (usage) => classify(shape, usage, comparison, ttlSeconds) };
		} catch {
			// Extensions can supply non-serializable request data. Observation must not change dispatch.
			return undefined;
		}
	}

	private fingerprintPrefix(
		messages: readonly Message[],
		layout: ReturnType<typeof prefixLayout>,
		key: string,
	): Prefix {
		const { mid, inlineTools, initial } = layout;
		const system = messages.filter((message): message is SystemMessage => message.role === "system");
		const refs = inlineTools ? (initial ? [initial] : []) : system;
		const memoKey = `${key}:${mid}:${inlineTools}`;
		const memo = this.prefixMemo;
		if (
			memo?.key === memoKey &&
			memo.refs.length === refs.length &&
			memo.refs.every((ref, i) => ref.deref() === refs[i])
		) {
			return memo.prefix;
		}
		const head = mid ? initial : getCurrentSystemMessage(system);
		const systemHash = hash(head ? getSystemMessageText(head) : "");
		const tools = inlineTools ? (initial?.toolsAdded ?? []) : getCurrentTools(system);
		const declarations = tools.map(({ name, description, parameters, constrainedSampling }) => ({
			name,
			description,
			parameters,
			constrainedSampling,
		}));
		const toolJson = stableJson(declarations);
		const toolsHash = hash(toolJson);
		const prefix = {
			systemHash,
			toolsHash,
			prefixHash: hash(`${systemHash}:${toolsHash}`),
			toolSchemaTokens: tools.length ? countTextTokens(toolJson) : 0,
		};
		this.prefixMemo = { key: memoKey, refs: refs.map((message) => new WeakRef(message)), prefix };
		return prefix;
	}

	private fingerprintBody(
		messages: readonly Message[],
		{ mid, inlineTools }: ReturnType<typeof prefixLayout>,
		previous?: CacheTelemetry,
	) {
		const digests: string[] = [];
		for (const [index, message] of messages.entries()) {
			if (message.role === "system" && (!mid || index === 0)) continue;
			const digest = this.messageDigest(message, inlineTools);
			if (digest !== "") digests.push(digest);
		}

		const last = this.body;
		let shared = 0;
		if (last) {
			while (shared < digests.length && digests[shared] === last.digests[shared]) shared++;
		}
		const chain = last ? last.chain.slice(0, shared + 1) : [EMPTY_BODY];
		for (let i = shared; i < digests.length; i++) chain.push(hash(`${chain[i]}:${digests[i]}`));
		this.body = { digests, chain };

		const bodyMessages = digests.length;
		const bodyHash = chain[bodyMessages];
		if (!previous) return { bodyHash, bodyMessages, carriedMessages: 0, bodyChanged: false };
		if (last?.chain.at(-1) === previous.bodyHash) {
			const bodyChanged = shared < last.digests.length;
			return {
				bodyHash,
				bodyMessages,
				carriedMessages: shared,
				bodyChanged,
				firstChangedMessage: bodyChanged ? shared : undefined,
			};
		}
		// Resume has the last digest and length, not the old messages or the entire chain on disk.
		const append = previous.bodyMessages !== undefined && chain[previous.bodyMessages] === previous.bodyHash;
		return {
			bodyHash,
			bodyMessages,
			carriedMessages: append ? previous.bodyMessages! : 0,
			bodyChanged: !append && bodyHash !== previous.bodyHash,
		};
	}

	private messageDigest(message: Message, inlineTools: boolean): string {
		const memo = message.role === "system" && inlineTools ? this.inlineSystemDigests : this.digests;
		const cached = memo.get(message);
		if (cached !== undefined) return cached;
		let digest: string;
		switch (message.role) {
			case "system": {
				const text = renderSystemMessageUpdate(message);
				const added = inlineTools ? message.toolsAdded : undefined;
				const removed = inlineTools ? message.toolsRemoved : undefined;
				digest =
					text || added?.length || removed?.length ? hash(stableJson([message.role, text, added, removed])) : "";
				break;
			}
			case "assistant":
				digest = hash(
					JSON.stringify([
						message.role,
						message.content,
						message.provider,
						message.api,
						message.model,
						message.providerThinkingLevel,
						message.thinkingLevel,
					]),
				);
				break;
			case "toolResult":
				digest = hash(
					JSON.stringify([message.role, message.content, message.toolCallId, message.toolName, message.isError]),
				);
				break;
			case "user": {
				const content = message.content;
				digest = hash(
					JSON.stringify([
						message.role,
						typeof content === "string" ? [{ type: "text", text: content }] : content,
					]),
				);
				break;
			}
		}
		memo.set(message, digest);
		return digest;
	}
}

/** Find the predecessor on this branch, not the last response in the file (which may be on a sibling). */
export function getCacheComparison(branch: readonly SessionEntry[], rewound: boolean): ObserveOptions {
	const compaction = branch.findLast((entry) => entry.type === "compaction");
	const warmers: Extract<SessionEntry, { type: "usage" }>[] = [];
	let edited = false;
	const bodyChange = () => (rewound ? "rewind" : edited ? "context_edit" : undefined);
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		// Kept entries can appear after the reparented compaction in path order, but predate it.
		if (
			entry.type === "compaction" ||
			entry.type === "branch_summary" ||
			(compaction && entry.timestamp < compaction.timestamp)
		) {
			return { contextReset: true, bodyChange: bodyChange() };
		}
		if (entry.type === "context_edit") edited = true;
		if (entry.type === "usage" && entry.kind === "cache_warm" && entry.usage.cacheRead > 0) warmers.push(entry);
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const { usage, stopReason } = entry.message;
		if (
			stopReason === "error" ||
			stopReason === "aborted" ||
			stopReason === "deferred" ||
			(usage.input + usage.cacheRead + usage.cacheWrite <= 0 && usage.cache?.version !== 1)
		)
			continue;
		const cache = usage.cache;
		const warmer = cache?.scopeHash
			? warmers.find(({ usage }) => {
					const warm = usage.cache;
					return (
						warm?.scopeHash === cache.scopeHash &&
						warm?.modelKey === cache.modelKey &&
						warm.prefixHash === cache.prefixHash &&
						warm.bodyHash === cache.bodyHash
					);
				})
			: undefined;
		return {
			previous: { usage, finishedAt: Date.parse(entry.timestamp), entryId: entry.id },
			bodyChange: bodyChange(),
			warmedAt: warmer ? Date.parse(warmer.timestamp) : undefined,
		};
	}
	return { bodyChange: bodyChange() };
}

/** Decorate usage without mutating the provider's response or its billed counters. */
export function getObservedCacheUsage(
	message: AssistantMessage,
	observation: CacheObservation | undefined,
	model: Model<Api>,
): Usage {
	const usage = message.usage;
	const unsettled =
		message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "deferred";
	if (!observation || (unsettled && usage.input + usage.cacheRead + usage.cacheWrite + usage.output <= 0))
		return usage;
	const cache = observation.finish(usage);
	if (
		unsettled ||
		message.provider !== model.provider ||
		!modelsMatch(model.id, message.responseModel ?? message.model)
	) {
		// A failed or substituted request is not evidence of a comparable cache namespace.
		cache.scopeHash = undefined;
		cache.previousEntryId = undefined;
	}
	return { ...usage, cache };
}

function classify(
	shape: CacheShape,
	usage: Usage,
	comparison: ObserveOptions,
	ttlSeconds: number | undefined,
): CacheTelemetry {
	const prior = comparison.previous;
	const prevUsage = prior?.usage;
	const previous = prevUsage?.cache?.version === 1 ? prevUsage.cache : undefined;
	const cacheReported = hasReportedCache(usage);
	const cacheUnknownTokens = getUnknown(usage);
	const modelChanged = !!previous && previous.modelKey !== shape.modelKey;
	const thinkingChanged = !!previous && previous.thinkingLevel !== shape.thinkingLevel;
	const retentionChanged = !!previous && previous.cacheRetention !== shape.cacheRetention;
	const coldStart = !prior && !comparison.contextReset && comparison.bodyChange !== "rewind";
	const lastRefresh = prior ? Math.max(prior.finishedAt, comparison.warmedAt ?? 0) : undefined;
	const idleMs =
		lastRefresh !== undefined && Number.isFinite(lastRefresh)
			? Math.max(0, shape.requestStartedAt - lastRefresh)
			: undefined;
	const expired =
		idleMs !== undefined &&
		ttlSeconds !== undefined &&
		ttlSeconds > 0 &&
		idleMs >= ttlSeconds * 900 &&
		!!shape.scopeHash &&
		shape.scopeHash === previous?.scopeHash &&
		!modelChanged &&
		!!prevUsage &&
		prevUsage.cacheRead + prevUsage.cacheWrite > 0;
	const bodyChange =
		shape.bodyChanged || comparison.bodyChange === "rewind"
			? (comparison.bodyChange ?? "body_unreported")
			: undefined;
	const known = usage.input + usage.cacheRead + usage.cacheWrite - cacheUnknownTokens;
	const previousPrompt = prevUsage ? prevUsage.input + prevUsage.cacheRead + prevUsage.cacheWrite : known;
	const knownMiss = Math.min(previousPrompt, known) > usage.cacheRead;
	const reasons: CacheChangeReason[] = [];
	if (coldStart) reasons.push("cold_start");
	if (!cacheReported || cacheUnknownTokens > 0) reasons.push("unknown_split");
	if (comparison.contextReset) reasons.push("context_reset");
	if (modelChanged) reasons.push("model_changed");
	if (thinkingChanged) reasons.push("thinking_changed");
	if (retentionChanged) reasons.push("retention_changed");
	if (previous && previous.systemHash !== shape.systemHash) reasons.push("system_changed");
	if (previous && previous.toolsHash !== shape.toolsHash) reasons.push("tools_changed");
	if (bodyChange) reasons.push("body_rewrite");
	if (expired && knownMiss) reasons.push("cache_expired");
	if (reasons.length === 0 && knownMiss)
		reasons.push(prior && !previous ? "legacy_unattributed" : "provider_unattributed");
	if (reasons.length === 0) reasons.push("none");
	return {
		version: 1,
		...shape,
		bodyChange,
		previousEntryId: previous && !comparison.contextReset && bodyChange !== "rewind" ? prior?.entryId : undefined,
		reasons,
		primaryReason: reasons[0],
		expected:
			coldStart ||
			!!comparison.contextReset ||
			modelChanged ||
			thinkingChanged ||
			retentionChanged ||
			expired ||
			bodyChange === "rewind" ||
			bodyChange === "context_edit",
		coldStart,
		modelChanged,
		idleMs,
		cacheReported,
		cacheUnknownTokens,
	};
}
