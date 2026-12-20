/**
 * Account-scoped Devin model catalog and quota snapshot.
 *
 * Two unary Connect RPCs on the same host as GetChatMessage. Neither starts a
 * chat turn, so both are zero-billable:
 *
 *   - GetCliModelConfigs lists selectors the signed-in account can name and their context windows.
 *   - GetUserStatus reports the plan, per-selector credit rates and quota resets.
 *
 * Wire field numbers follow the WindsurfAPI Connect adapter (calibrated against
 * a live free account). A response the adapter cannot parse throws; the provider
 * keeps its packaged snapshot on failure.
 */

import { randomBytes } from "node:crypto";
import type { Credential } from "../auth/types.ts";
import type { Model } from "../types.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { bytesField, decodeProto, messageField } from "./connect-wire.ts";
import { DEVIN_CATALOG_URL, DEVIN_STATUS_URL } from "./endpoint.ts";
import { DEVIN_SESSION_TOKEN_PREFIX } from "./session-token.ts";

// GetCliModelConfigs returns only defaults, not model rows, for nanopi/1.0.0.
// Request the Devin CLI catalog with the same client metadata as WindsurfAPI.
const CLIENT_NAME = "chisel";
const CLIENT_VERSION = "2026.8.18";
const CATALOG_TIMEOUT_MS = 15_000;

/** Config field numbers in GetCliModelConfigsResponse.client_model_configs. */
const F_LABEL = 1;
const F_DISABLED = 4;
const F_CONFIG_CONTEXT_WINDOW = 18;
const F_SELECTOR = 22;
const F_MODEL_INFO = 23;
const F_INFO_CONTEXT_WINDOW = 4;
const F_ALIAS = 23;

/** User-status field numbers. */
const F_ACCOUNT = 1;
const F_PLAN_BLOCK = 2;
const F_BILLING = 13;
const F_PLAN_DETAIL = 1;
const F_PLAN_NAME = 2;
const F_BALANCE = 16;
const F_DAILY_RESET = 17;
const F_WEEKLY_RESET = 18;
const F_RATE_TABLE = 33;
const F_RATE_CONFIG = 1;
const F_RATE_SELECTOR = 22;
const F_RATE_MULTIPLIER = 3;

export interface DevinCatalogEntry {
	selector: string;
	label: string;
	alias: string;
	contextWindow?: number;
}

/** Per-model quota annotation carried on a personalized Devin chat model. */
export interface DevinModelQuota {
	plan: string;
	/** Credits charged per request for this selector. Missing means the upstream sent no quote. */
	creditRate?: number;
	dailyQuotaResetAt?: number;
	weeklyQuotaResetAt?: number;
}

export type DevinChatModel = Model<"devin-connect"> & { quota?: DevinModelQuota };

/** Compact account-scoped discovery data stored on the OAuth credential. */
export interface DevinCatalogMetadata {
	fetchedAt: number;
	plan: string;
	selectors: readonly string[];
	creditRates: Readonly<Record<string, number>>;
	/** Context windows reported by the account catalog, keyed by selector. */
	contextWindows?: Readonly<Record<string, number>>;
	dailyQuotaResetAt?: number;
	weeklyQuotaResetAt?: number;
	balanceUsd?: number;
}

/** Read the compact catalog metadata a Devin credential carries, if any. */
export function devinCatalogOf(credential: Credential | undefined): DevinCatalogMetadata | undefined {
	if (credential?.type !== "oauth") return undefined;
	const value = credential.devinCatalog;
	if (!value || typeof value !== "object") return undefined;
	const data = value as Partial<DevinCatalogMetadata>;
	if (!Array.isArray(data.selectors) || typeof data.plan !== "string" || !data.creditRates) return undefined;
	return data as DevinCatalogMetadata;
}

/** Convert a fetched snapshot into the compact form persisted on the credential. */
export function toCatalogMetadata(catalog: DevinAccountCatalog): DevinCatalogMetadata {
	const contextWindows = Object.fromEntries(
		catalog.models.flatMap(({ selector, contextWindow }) =>
			contextWindow === undefined ? [] : [[selector, contextWindow]],
		),
	);
	return {
		fetchedAt: catalog.fetchedAt,
		plan: catalog.plan,
		selectors: catalog.selectors,
		creditRates: catalog.creditRates,
		...(Object.keys(contextWindows).length > 0 ? { contextWindows } : {}),
		...(catalog.dailyQuotaResetAt !== undefined ? { dailyQuotaResetAt: catalog.dailyQuotaResetAt } : {}),
		...(catalog.weeklyQuotaResetAt !== undefined ? { weeklyQuotaResetAt: catalog.weeklyQuotaResetAt } : {}),
		...(catalog.balanceUsd !== undefined ? { balanceUsd: catalog.balanceUsd } : {}),
	};
}

export interface DevinAccountCatalog {
	fetchedAt: number;
	plan: string;
	models: readonly DevinCatalogEntry[];
	/** Enabled selectors from the account's catalog. */
	selectors: readonly string[];
	/** Credits charged per request, keyed by selector. Missing means the upstream sent no quote. */
	creditRates: Record<string, number>;
	dailyQuotaResetAt?: number;
	weeklyQuotaResetAt?: number;
	balanceUsd?: number;
}

type ProtoFields = Map<number, (bigint | Buffer | { fixed32: number } | { fixed64: bigint })[]>;

function text(fields: ProtoFields, tag: number): string {
	const value = fields.get(tag)?.at(-1);
	return Buffer.isBuffer(value) ? value.toString("utf8") : "";
}

function number(fields: ProtoFields, tag: number): number | undefined {
	const value = fields.get(tag)?.at(-1);
	return typeof value === "bigint" && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
}

function submessage(fields: ProtoFields, tag: number, index = 0): ProtoFields | undefined {
	const value = fields.get(tag)?.[index];
	return Buffer.isBuffer(value) ? decodeProto(value) : undefined;
}

function clientMetadata(token: string): Buffer {
	return messageField(1, [
		bytesField(1, CLIENT_NAME),
		bytesField(2, CLIENT_VERSION),
		bytesField(3, token),
		bytesField(4, "en"),
		bytesField(5, "windows"),
		bytesField(7, CLIENT_VERSION),
		bytesField(12, CLIENT_NAME),
		bytesField(31, randomBytes(366).toString("hex")),
	]);
}

async function unary(url: string, token: string, signal: AbortSignal): Promise<Buffer> {
	const label = url === DEVIN_CATALOG_URL ? "GetCliModelConfigs" : "GetUserStatus";
	const deadline = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
	const requestSignal = AbortSignal.any([signal, deadline]);
	const response = await raceWithAbortSignal(
		fetch(url, {
			method: "POST",
			redirect: "error",
			headers: {
				accept: "*/*",
				"content-type": "application/proto",
				"connect-protocol-version": "1",
				"user-agent": "connect-es/2.0.0",
				authorization: `Basic ${token}-${token}`,
			},
			body: new Uint8Array(clientMetadata(token)),
			signal: requestSignal,
		}),
		requestSignal,
	);
	if (!response.ok) {
		void response.body?.cancel().catch(() => undefined);
		throw new Error(`Devin ${label} failed (HTTP ${response.status})`);
	}
	return Buffer.from(await raceWithAbortSignal(response.arrayBuffer(), requestSignal));
}

function decodeCatalog(raw: Buffer): DevinCatalogEntry[] {
	const fields = decodeProto(raw);
	const models: DevinCatalogEntry[] = [];
	let hasSelectors = false;
	for (const value of fields.get(1) ?? []) {
		if (!Buffer.isBuffer(value)) continue;
		const config = decodeProto(value);
		const selector = text(config, F_SELECTOR).trim();
		if (!selector) continue;
		hasSelectors = true;
		// Field 4 is `disabled`: the selector exists but must not be advertised.
		if (number(config, F_DISABLED) === 1) continue;
		const info = submessage(config, F_MODEL_INFO);
		const configWindow = number(config, F_CONFIG_CONTEXT_WINDOW) ?? 0;
		const contextWindow = configWindow > 0 ? configWindow : ((info && number(info, F_INFO_CONTEXT_WINDOW)) ?? 0);
		models.push({
			selector,
			label: text(config, F_LABEL) || selector,
			alias: info ? text(info, F_ALIAS) : "",
			...(contextWindow > 0 ? { contextWindow } : {}),
		});
	}
	// A 200 with no model configs is not a catalog. An all-disabled catalog is.
	if (!hasSelectors) throw new Error("Devin GetCliModelConfigs returned no selectors");
	return models;
}

function decodeStatus(
	raw: Buffer,
	catalog: readonly DevinCatalogEntry[],
): {
	plan: string;
	creditRates: Record<string, number>;
	dailyQuotaResetAt?: number;
	weeklyQuotaResetAt?: number;
	balanceUsd?: number;
} {
	const top = decodeProto(raw);
	const account = submessage(top, F_ACCOUNT) ?? new Map();
	// Plan name lives at #1.13.1.2; older servers put it at #2.2.
	const billing = submessage(account, F_BILLING);
	const planDetail = billing ? submessage(billing, F_PLAN_DETAIL) : undefined;
	let plan = planDetail ? text(planDetail, F_PLAN_NAME) : "";
	if (!plan) {
		const fallback = submessage(top, F_PLAN_BLOCK);
		if (fallback) plan = text(fallback, F_PLAN_NAME);
	}
	const creditRates: Record<string, number> = {};
	const cascade = submessage(account, F_RATE_TABLE);
	if (cascade) {
		for (const value of cascade.get(F_RATE_CONFIG) ?? []) {
			if (!Buffer.isBuffer(value)) continue;
			const config = decodeProto(value);
			const selector = text(config, F_RATE_SELECTOR).trim();
			const rate = config.get(F_RATE_MULTIPLIER)?.at(-1);
			if (selector && rate && typeof rate === "object" && "fixed32" in rate && Number.isFinite(rate.fixed32)) {
				creditRates[selector] = rate.fixed32;
			}
		}
	}
	// Legacy rate table: repeated fixed32 values paired with catalog order.
	if (Object.keys(creditRates).length === 0) {
		const rates = planDetail?.get(21) ?? [];
		for (let index = 0; index < Math.min(rates.length, catalog.length); index++) {
			const rate = rates[index];
			if (rate && typeof rate === "object" && "fixed32" in rate && Number.isFinite(rate.fixed32)) {
				creditRates[catalog[index].selector] = rate.fixed32;
			}
		}
	}
	const billingFields = billing ?? new Map();
	const balanceMicro = number(billingFields, F_BALANCE);
	const dailyResetEpoch = number(billingFields, F_DAILY_RESET);
	const weeklyResetEpoch = number(billingFields, F_WEEKLY_RESET);
	const result: {
		plan: string;
		creditRates: Record<string, number>;
		dailyQuotaResetAt?: number;
		weeklyQuotaResetAt?: number;
		balanceUsd?: number;
	} = { plan: plan.trim().toLowerCase(), creditRates };
	if (dailyResetEpoch !== undefined) result.dailyQuotaResetAt = dailyResetEpoch * 1000;
	if (weeklyResetEpoch !== undefined) result.weeklyQuotaResetAt = weeklyResetEpoch * 1000;
	// uint64 -1 is an "unknown/unlimited" sentinel; only plausible balances are real.
	if (balanceMicro !== undefined && balanceMicro >= 0 && balanceMicro <= 1e12) {
		result.balanceUsd = balanceMicro / 1e6;
	}
	return result;
}

/** Fetch and decode the account catalog and quota snapshot. Never sends a chat request. */
export async function fetchDevinCatalog(token: string, signal: AbortSignal): Promise<DevinAccountCatalog> {
	if (!token.startsWith(DEVIN_SESSION_TOKEN_PREFIX)) throw new Error("Missing Devin session token");
	const catalogRaw = await unary(DEVIN_CATALOG_URL, token, signal);
	const models = decodeCatalog(catalogRaw);
	const statusRaw = await unary(DEVIN_STATUS_URL, token, signal);
	const status = decodeStatus(statusRaw, models);
	return {
		fetchedAt: Date.now(),
		plan: status.plan,
		models,
		selectors: models.map((entry) => entry.selector),
		creditRates: status.creditRates,
		...(status.dailyQuotaResetAt !== undefined ? { dailyQuotaResetAt: status.dailyQuotaResetAt } : {}),
		...(status.weeklyQuotaResetAt !== undefined ? { weeklyQuotaResetAt: status.weeklyQuotaResetAt } : {}),
		...(status.balanceUsd !== undefined ? { balanceUsd: status.balanceUsd } : {}),
	};
}

/** Connect-RPC probe paths, exposed for tests that stub the transport. */
export const DEVIN_CATALOG_ENDPOINTS = { catalog: DEVIN_CATALOG_URL, status: DEVIN_STATUS_URL };
