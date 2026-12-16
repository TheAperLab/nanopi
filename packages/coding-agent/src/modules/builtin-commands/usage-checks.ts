/**
 * Subscription quota readers for `/usage`.
 *
 * Each reader returns the same shape: used/remaining percentages, reset time,
 * and optional detail. A missing credential is not an error: the report keeps
 * the provider row with "not configured" so the omission is explicit.
 *
 * Read-only rule: none of these calls sends a model request. Providers without
 * a quota endpoint are reported as unsupported instead of being probed with a
 * billable token request.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthResult } from "@nanopi/pi-ai";
import { clientHeaders } from "@nanopi/pi-ai/api/antigravity-request";
import { getOpenAICodexAccountId } from "@nanopi/pi-ai/utils/openai-codex-account-id";
import type { ModelRegistry } from "../../core/model-registry.ts";

export interface UsageWindow {
	label: string;
	usedPercent?: number;
	remainingPercent?: number;
	resetAt?: number;
}

export interface UsageCheckResult {
	provider: string;
	label: string;
	windows: UsageWindow[];
	detail?: string;
	error?: string;
}

export interface UsageCheckContext {
	modelRegistry: ModelRegistry;
	signal?: AbortSignal;
	/** Agent dir; the Antigravity credential stores its project id in auth.json. */
	agentDir: string;
	fetch?: typeof fetch;
	now?: () => number;
}

const CHECK_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 512_000;

type JsonObject = Record<string, unknown>;

function unavailable(provider: string, label: string, error: string): UsageCheckResult {
	return { provider, label, windows: [], error };
}

function json(value: unknown): JsonObject | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function text(value: unknown, maxLength = 200): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength)}…` : trimmed;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clampPercent(value: number): number {
	return Math.min(100, Math.max(0, value));
}

function parseResetAt(value: unknown): number | undefined {
	if (typeof value === "number") {
		if (!Number.isFinite(value) || value <= 0) return undefined;
		// Unix seconds and milliseconds are both used by these endpoints.
		return Math.round(value > 1_000_000_000_000 ? value / 1000 : value);
	}
	if (typeof value !== "string" || !value.trim()) return undefined;
	const numeric = Number(value);
	if (Number.isFinite(numeric) && numeric > 0) {
		return Math.round(numeric > 1_000_000_000_000 ? numeric / 1000 : numeric);
	}
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? Math.round(parsed / 1000) : undefined;
}

function resetAfter(value: unknown, nowSeconds: number): number | undefined {
	const seconds = finiteNumber(value);
	return seconds && seconds > 0 ? nowSeconds + Math.round(seconds) : undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function safeParse(body: string): unknown {
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}

async function fetchText(url: string, init: RequestInit, ctx: UsageCheckContext): Promise<string> {
	const timeout = AbortSignal.timeout(CHECK_TIMEOUT_MS);
	const combined = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
	const response = await (ctx.fetch ?? globalThis.fetch)(url, { ...init, signal: combined, redirect: "error" });
	const reader = response.body?.getReader();
	if (!reader) {
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return "";
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > MAX_BODY_BYTES) throw new Error("response body too large");
			chunks.push(value);
		}
	} finally {
		try {
			reader.releaseLock();
		} catch {
			/* already released */
		}
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	const body = new TextDecoder().decode(bytes);
	if (!response.ok) {
		const parsed = json(safeParse(body));
		const detail = text(parsed?.error) ?? text(parsed?.message);
		throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
	}
	return body;
}

async function fetchJson(url: string, init: RequestInit, ctx: UsageCheckContext): Promise<unknown> {
	return safeParse(await fetchText(url, init, ctx));
}

async function resolvedAuth(registry: ModelRegistry, provider: string): Promise<AuthResult | undefined> {
	try {
		return await registry.getProviderAuth(provider);
	} catch {
		return undefined;
	}
}

function bearerToken(auth: AuthResult | undefined): string | undefined {
	const header = Object.entries(auth?.auth.headers ?? {}).find(([name]) => name.toLowerCase() === "authorization");
	if (typeof header?.[1] === "string") {
		const match = /^Bearer\s+(.+)$/i.exec(header[1]);
		if (match) return match[1].trim();
	}
	return auth?.auth.apiKey?.trim() || undefined;
}

function fromUsed(label: string, used: number | undefined, resetAt: number | undefined): UsageWindow {
	return {
		label,
		...(used === undefined
			? {}
			: {
					usedPercent: clampPercent(used),
					remainingPercent: clampPercent(100 - used),
				}),
		resetAt,
	};
}

function nowSeconds(ctx: UsageCheckContext): number {
	return Math.round((ctx.now?.() ?? Date.now()) / 1000);
}

const GROK_BUILD_CLIENT_VERSION = "1.0.60";
const GROK_BUILD_BASE_URL = "https://cli-chat-proxy.grok.com/v1";
const GROK_BUILD_HEADERS = {
	"x-grok-client-version": GROK_BUILD_CLIENT_VERSION,
	"x-grok-client-identifier": "grok-shell",
	"x-grok-client-mode": "headless",
	"x-xai-token-auth": "xai-grok-cli",
	"User-Agent": `grok-shell/${GROK_BUILD_CLIENT_VERSION} (linux; x86_64)`,
};

function usedPercent(value: unknown, used: unknown, cap: unknown): number | undefined {
	const direct = finiteNumber(value);
	if (direct !== undefined) return direct;
	const consumed = finiteNumber(used);
	const limit = finiteNumber(cap);
	return consumed !== undefined && limit && limit > 0 ? (consumed / limit) * 100 : undefined;
}

async function checkGrokBuild(ctx: UsageCheckContext): Promise<UsageCheckResult> {
	const base = { provider: "grok-build", label: "Grok Build" };
	const auth = await resolvedAuth(ctx.modelRegistry, "xai");
	const token = bearerToken(auth);
	if (!token) return unavailable(base.provider, base.label, "not configured");
	try {
		const [billing, user] = await Promise.all([
			fetchJson(
				`${GROK_BUILD_BASE_URL}/billing?format=credits`,
				{
					headers: { Authorization: `Bearer ${token}`, ...GROK_BUILD_HEADERS },
				},
				ctx,
			),
			fetchJson(
				`${GROK_BUILD_BASE_URL}/user?include=subscription`,
				{
					headers: { Authorization: `Bearer ${token}`, ...GROK_BUILD_HEADERS },
				},
				ctx,
			).catch(() => undefined),
		]);
		const config = json(billing)?.config;
		const source = json(config) ?? json(billing);
		if (!source) throw new Error("billing response is not an object");
		const period = json(source.currentPeriod);
		const resetAt = parseResetAt(period?.end);
		const windows: UsageWindow[] = [];
		const monthlyUsed = usedPercent(
			source.creditUsagePercent,
			finiteNumber(source.used) ?? finiteNumber(source.totalUsed) ?? finiteNumber(source.includedUsed),
			source.monthlyLimit,
		);
		if (monthlyUsed !== undefined || resetAt !== undefined) {
			windows.push(fromUsed("month", monthlyUsed, resetAt));
		}
		const onDemandUsed = usedPercent(undefined, source.onDemandUsed, source.onDemandCap);
		if (onDemandUsed !== undefined) {
			windows.push(fromUsed("on-demand", onDemandUsed, resetAt));
		}
		if (windows.length === 0) {
			return unavailable(base.provider, base.label, "billing endpoint returned no usage windows");
		}
		const root = json(billing);
		const tier =
			text(json(user)?.subscriptionTier) ??
			text(json(json(user)?.user)?.subscriptionTier) ??
			text(source.planName) ??
			text(source.subscriptionTier) ??
			text(root?.planName) ??
			text(root?.subscriptionTier);
		const onDemand = source.onDemandEnabled === true ? "on-demand enabled" : undefined;
		const detail = [tier && `plan ${tier}`, onDemand].filter(Boolean).join(", ") || undefined;
		return { ...base, windows, detail };
	} catch (error) {
		return unavailable(base.provider, base.label, errorMessage(error));
	}
}

async function checkChatGPTLogin(ctx: UsageCheckContext): Promise<UsageCheckResult> {
	const base = { provider: "openai", label: "Sign in with ChatGPT", windows: [] };
	try {
		// Only inspect saved login metadata; this OAuth grant does not expose quota.
		const credentials = await ctx.modelRegistry.listCredentials({ signal: ctx.signal });
		return {
			...base,
			detail: credentials.some(({ providerId, type }) => providerId === base.provider && type === "oauth")
				? "login stored; view usage at https://chatgpt.com/settings/usage"
				: "not signed in",
		};
	} catch (error) {
		return { ...base, error: errorMessage(error) };
	}
}

async function checkOpenAICodex(ctx: UsageCheckContext): Promise<UsageCheckResult> {
	const base = { provider: "openai-codex", label: "OpenAI Codex" };
	try {
		// Sign in with ChatGPT (openai) is a separate grant for the public Responses API.
		const auth = await ctx.modelRegistry.getProviderAuth(base.provider);
		const token = auth?.source === "OAuth" ? auth.auth.apiKey?.trim() : undefined;
		if (!token) {
			return unavailable(base.provider, base.label, "not signed in; run nanopi auth login --provider openai-codex");
		}
		const accountId = getOpenAICodexAccountId(token);
		if (!accountId) {
			return unavailable(base.provider, base.label, "Codex OAuth token has no ChatGPT account ID; sign in again");
		}
		const data = json(
			await fetchJson(
				"https://chatgpt.com/backend-api/wham/usage",
				{
					headers: {
						Authorization: `Bearer ${token}`,
						"ChatGPT-Account-Id": accountId,
						Accept: "application/json",
						"User-Agent": "nanopi-usage",
					},
				},
				ctx,
			),
		);
		const rate = json(data?.rate_limit);
		const now = nowSeconds(ctx);
		const primary = json(rate?.primary_window);
		const secondary = json(rate?.secondary_window);
		const windows: UsageWindow[] = [];
		for (const [label, value] of [
			["5h", primary],
			["week", secondary],
		] as const) {
			if (!value) continue;
			const used = finiteNumber(value.used_percent);
			const reset = resetAfter(value.reset_after_seconds, now) ?? parseResetAt(value.reset_at);
			if (used !== undefined || reset !== undefined) windows.push(fromUsed(label, used, reset));
		}
		if (windows.length === 0)
			return unavailable(base.provider, base.label, "quota endpoint returned no usage windows");
		const plan = text(data?.plan_type);
		return {
			...base,
			windows,
			detail:
				[plan && `plan ${plan}`, rate?.limit_reached === true && "rate limited"]
					.filter((part): part is string => Boolean(part))
					.join(", ") || undefined,
		};
	} catch (error) {
		return unavailable(base.provider, base.label, errorMessage(error));
	}
}

async function checkAnthropic(ctx: UsageCheckContext): Promise<UsageCheckResult> {
	const base = { provider: "anthropic", label: "Anthropic" };
	const auth = await resolvedAuth(ctx.modelRegistry, "anthropic");
	const token = bearerToken(auth);
	if (!token?.startsWith("sk-ant-oat"))
		return unavailable(base.provider, base.label, "subscription login not configured");
	try {
		const data = json(
			await fetchJson(
				"https://api.anthropic.com/api/oauth/usage",
				{
					headers: {
						Authorization: `Bearer ${token}`,
						Accept: "application/json",
						"anthropic-beta": "oauth-2025-04-20",
						"User-Agent": "claude-cli/2.1.75",
					},
				},
				ctx,
			),
		);
		const windows: UsageWindow[] = [];
		for (const [label, entry] of [
			["5h", json(data?.five_hour)],
			["week", json(data?.seven_day)],
		] as const) {
			if (!entry) continue;
			const used = finiteNumber(entry.utilization);
			const reset = parseResetAt(entry.resets_at);
			if (used !== undefined || reset !== undefined) windows.push(fromUsed(label, used, reset));
		}
		return windows.length > 0
			? { ...base, windows }
			: unavailable(base.provider, base.label, "quota endpoint returned no usage windows");
	} catch (error) {
		return unavailable(base.provider, base.label, errorMessage(error));
	}
}

function parseGoWindow(html: string, key: string, now: number): UsageWindow | undefined {
	const match = new RegExp(`${key}Usage:\\$R\\[\\d+\\]=\\{([^}]*)\\}`).exec(html);
	const usedMatch = match && /usagePercent:([\d.]+)/.exec(match[1]);
	if (!usedMatch) return undefined;
	const used = finiteNumber(Number(usedMatch[1]));
	const resetMatch = match && /resetInSec:([\d.]+)/.exec(match[1]);
	return fromUsed(key, used, resetAfter(resetMatch?.[1], now));
}

async function checkOpenCodeGo(ctx: UsageCheckContext): Promise<UsageCheckResult> {
	const base = { provider: "opencode-go", label: "OpenCode Go" };
	const workspaceId = process.env.OPENCODE_GO_WORKSPACE_ID?.trim();
	const cookie = process.env.OPENCODE_GO_AUTH_COOKIE?.trim();
	if (!workspaceId || !cookie) {
		return unavailable(base.provider, base.label, "set OPENCODE_GO_WORKSPACE_ID and OPENCODE_GO_AUTH_COOKIE");
	}
	try {
		const url = `https://opencode.ai/workspace/${encodeURIComponent(workspaceId)}/go`;
		const html = await fetchText(
			url,
			{
				headers: { Cookie: `auth=${cookie}`, Accept: "text/html", "User-Agent": "nanopi-usage" },
			},
			ctx,
		);
		const now = nowSeconds(ctx);
		const labels: Record<string, string> = { rolling: "rolling", week: "week", monthly: "month" };
		const windows = Object.entries(labels)
			.map(([key, label]) => {
				const parsed = parseGoWindow(html, key, now);
				return parsed ? { ...parsed, label } : undefined;
			})
			.filter((value): value is UsageWindow => value !== undefined);
		return windows.length > 0
			? { ...base, windows }
			: unavailable(base.provider, base.label, "dashboard quota data not found");
	} catch (error) {
		return unavailable(base.provider, base.label, errorMessage(error));
	}
}

function storedAntigravityProject(agentDir: string): string | undefined {
	try {
		const credential = json(json(readFileSync(join(agentDir, "auth.json"), "utf8"))?.antigravity);
		if (credential?.type !== "oauth") return undefined;
		return text(json(credential.env)?.ANTIGRAVITY_PROJECT_ID);
	} catch {
		return undefined;
	}
}

function projectIdFrom(value: unknown): string | undefined {
	const data = json(value);
	if (!data) return undefined;
	for (const key of ["project", "cloudaicompanionProject", "projectId"]) {
		const candidate = data[key];
		if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
		if (candidate && typeof candidate === "object") {
			const id = text((candidate as JsonObject).id);
			if (id) return id;
		}
	}
	return undefined;
}

const ANTIGRAVITY_ENDPOINTS = [
	"https://daily-cloudcode-pa.googleapis.com",
	"https://daily-cloudcode-pa.sandbox.googleapis.com",
];

async function checkAntigravity(ctx: UsageCheckContext): Promise<UsageCheckResult> {
	const base = { provider: "antigravity", label: "Antigravity" };
	const auth = await resolvedAuth(ctx.modelRegistry, "antigravity");
	const token = bearerToken(auth);
	if (!token) return unavailable(base.provider, base.label, "not configured");
	const headers = {
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
		Accept: "application/json",
		...clientHeaders(),
	};
	try {
		let project = storedAntigravityProject(ctx.agentDir);
		let lookupError: unknown;
		if (!project) {
			for (const endpoint of ANTIGRAVITY_ENDPOINTS) {
				try {
					const data = await fetchJson(
						`${endpoint}/v1internal:loadCodeAssist`,
						{
							method: "POST",
							headers,
							body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
						},
						ctx,
					);
					project = projectIdFrom(data);
					if (project) break;
				} catch (error) {
					lookupError = error;
				}
			}
		}
		let summary: JsonObject | undefined;
		let quotaError: unknown = lookupError;
		for (const endpoint of ANTIGRAVITY_ENDPOINTS) {
			try {
				const data = await fetchJson(
					`${endpoint}/v1internal:retrieveUserQuotaSummary`,
					{
						method: "POST",
						headers,
						body: JSON.stringify(project ? { project } : {}),
					},
					ctx,
				);
				summary = json(data);
				if (summary) break;
			} catch (error) {
				quotaError = error;
			}
		}
		if (!summary) throw quotaError ?? new Error("no quota summary returned");

		const groups = Array.isArray(summary.groups) ? summary.groups : [];
		const windows: UsageWindow[] = [];
		for (const group of groups) {
			const buckets = json(group)?.buckets;
			if (!Array.isArray(buckets)) continue;
			for (const bucket of buckets) {
				const value = json(bucket);
				if (!value) continue;
				const fraction = finiteNumber(value.remainingFraction);
				const resetAt = parseResetAt(value.resetTime);
				// proto3 omits zero values: a bucket with a reset and no fraction is exhausted.
				if (fraction === undefined && resetAt === undefined) continue;
				const remaining = clampPercent((fraction ?? 0) * 100);
				windows.push({
					label: text(value.bucketId) ?? text(value.window) ?? "quota",
					usedPercent: clampPercent(100 - remaining),
					remainingPercent: remaining,
					resetAt,
				});
			}
		}
		return windows.length > 0
			? { ...base, windows }
			: unavailable(base.provider, base.label, "quota endpoint returned no buckets");
	} catch (error) {
		return unavailable(base.provider, base.label, errorMessage(error));
	}
}

async function checkDevin(ctx: UsageCheckContext): Promise<UsageCheckResult> {
	const base = { provider: "devin", label: "Devin CLI" };
	const auth = await resolvedAuth(ctx.modelRegistry, "devin");
	const token = bearerToken(auth);
	if (!token) return unavailable(base.provider, base.label, "not configured");
	try {
		const status = json(
			await fetchJson(
				"https://app.devin.ai/api/users/current-membership",
				{
					headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
				},
				ctx,
			),
		);
		const org = json(status?.org) ?? json(status?.organization);
		const orgId = text(org?.org_id) ?? text(status?.org_id);
		if (!orgId || !/^org-[A-Za-z0-9-]+$/.test(orgId)) {
			return unavailable(base.provider, base.label, "could not resolve Devin organization");
		}
		const headers = { Authorization: `Bearer ${token}`, Accept: "application/json", "x-cog-org-id": orgId };
		const [quota, billing] = await Promise.all([
			fetchJson(`https://app.devin.ai/api/${orgId}/billing/quota/usage`, { headers }, ctx),
			fetchJson(`https://app.devin.ai/api/${orgId}/billing/status`, { headers }, ctx),
		]);
		const q = json(quota) ?? {};
		const statusData = json(billing) ?? {};
		// Devin's usage endpoint reports consumed percentages; do not invert them.
		const dailyUsed = finiteNumber(q.daily_percentage);
		const weeklyUsed = finiteNumber(q.weekly_percentage);
		const windows: UsageWindow[] = [];
		if (dailyUsed !== undefined || q.daily_reset_at !== undefined) {
			windows.push(fromUsed("day", dailyUsed, parseResetAt(q.daily_reset_at)));
		}
		if (weeklyUsed !== undefined || q.weekly_reset_at !== undefined) {
			windows.push(fromUsed("week", weeklyUsed, parseResetAt(q.weekly_reset_at)));
		}
		if (windows.length === 0)
			return unavailable(base.provider, base.label, "quota endpoint returned no usage windows");
		const plan = text(statusData.plan_slug);
		return { ...base, windows, detail: plan && `plan ${plan}` };
	} catch (error) {
		return unavailable(base.provider, base.label, errorMessage(error));
	}
}

export const usageChecks = [
	checkGrokBuild,
	checkChatGPTLogin,
	checkOpenAICodex,
	checkAnthropic,
	checkOpenCodeGo,
	checkAntigravity,
	checkDevin,
] as const;

export async function runUsageChecks(ctx: UsageCheckContext): Promise<UsageCheckResult[]> {
	return Promise.all(usageChecks.map((check) => check(ctx)));
}

/** Reset time in the host's local time zone by default, e.g. `2026-12-03 08:00 (GMT+8)`. */
export function formatResetTime(resetAt: number, timeZone?: string): string {
	const date = new Date(resetAt * 1000);
	if (Number.isNaN(date.getTime())) return String(resetAt);
	const zone = new Intl.DateTimeFormat(undefined, {
		timeZone,
		timeZoneName: "shortOffset",
	}).formatToParts(date);
	const parts = (type: string) => zone.find((part) => part.type === type)?.value ?? "";
	const offset = parts("timeZoneName");
	const clock = new Intl.DateTimeFormat("sv-SE", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	}).format(date);
	return offset ? `${clock} (${offset})` : clock;
}

export function formatUsageReport(results: readonly UsageCheckResult[], timeZone?: string): string {
	const lines: string[] = [];
	for (const result of results) {
		if (result.windows.length === 0) {
			lines.push(`${result.label}: ${result.error ?? result.detail ?? "unavailable"}`);
			continue;
		}
		lines.push(
			`${result.label}${result.detail ? ` (${result.detail})` : ""}${result.error ? ` — ${result.error}` : ""}`,
		);
		for (const value of result.windows) {
			const percent = value.usedPercent !== undefined ? `${Math.round(value.usedPercent)}% used` : "usage unknown";
			const reset = value.resetAt ? `, resets ${formatResetTime(value.resetAt, timeZone)}` : "";
			lines.push(`  ${value.label}: ${percent}${reset}`);
		}
	}
	return lines.join("\n") || "No quota providers configured";
}
