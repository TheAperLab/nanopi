import { devinConnectApi } from "../api/devin-connect.lazy.ts";
import { lazyOAuth } from "../auth/helpers.ts";
import { loadDevinOAuth } from "../auth/oauth/load.ts";
import type { Credential } from "../auth/types.ts";
import { type DevinChatModel, devinCatalogOf } from "../devin/catalog.ts";
import { createProvider, type Provider } from "../models.ts";
import { DEVIN_MODELS } from "./devin.models.ts";

/** Selectors that exist as an unpaid-tier entitlement floor outside the catalog. */
const FREE_REACHABLE_SELECTORS = new Set(["swe-1-6-slow"]);

/**
 * Narrow Devin chat models to selectors the signed-in account can actually name.
 *
 * The packaged catalog is hand-maintained and unvalidated; without this filter
 * a high/max thinking variant the account cannot name is sent upstream and
 * rejected as not_found. When no catalog metadata is stored (offline, first
 * login, or a failed probe) the full catalog stays as the fallback. Every
 * surviving model carries the account's quota snapshot so callers can show
 * plan and per-model credit rates without another network request.
 */
export function filterDevinModels(
	models: readonly DevinChatModel[],
	credential: Credential | undefined,
): readonly DevinChatModel[] {
	const meta = devinCatalogOf(credential);
	if (!meta) return models;
	const selectors = new Set(meta.selectors);
	const quota = {
		plan: meta.plan,
		...(meta.dailyQuotaResetAt !== undefined ? { dailyQuotaResetAt: meta.dailyQuotaResetAt } : {}),
		...(meta.weeklyQuotaResetAt !== undefined ? { weeklyQuotaResetAt: meta.weeklyQuotaResetAt } : {}),
	};
	return models.flatMap((model) => {
		const level = model.thinkingLevelMap;
		const candidates = level ? Object.values(level).filter((value): value is string => !!value) : [model.id];
		const allowed = candidates.filter(
			(selector) => selectors.has(selector) || FREE_REACHABLE_SELECTORS.has(selector),
		);
		if (allowed.length === 0) return [];
		const thinkingLevelMap = level
			? (Object.fromEntries(
					Object.entries(level).map(([key, value]) => [
						key,
						value && !selectors.has(value) && !FREE_REACHABLE_SELECTORS.has(value) ? null : value,
					]),
				) as NonNullable<DevinChatModel["thinkingLevelMap"]>)
			: undefined;
		const defaultSelector = allowed[0];
		const creditRate = meta.creditRates[defaultSelector];
		const contextWindow = meta.contextWindows?.[defaultSelector];
		return [
			{
				...model,
				contextWindow:
					contextWindow !== undefined && Number.isSafeInteger(contextWindow) && contextWindow > 0
						? contextWindow
						: model.contextWindow,
				...(thinkingLevelMap ? { thinkingLevelMap } : {}),
				quota: {
					...quota,
					...(creditRate !== undefined ? { creditRate } : {}),
				},
			},
		];
	});
}

export function devinProvider(): Provider<"devin-connect"> {
	return createProvider<"devin-connect">({
		id: "devin",
		name: "Devin",
		auth: {
			oauth: lazyOAuth({
				name: "Devin",
				loginLabel: "Sign in with Devin",
				isSubscription: true,
				load: loadDevinOAuth,
			}),
		},
		models: Object.values(DEVIN_MODELS),
		filterModels: (models, credential) => filterDevinModels(models as DevinChatModel[], credential) as typeof models,
		// Devin's catalog is credential-scoped and read by the OAuth availability
		// probe instead of a public model-listing endpoint. A no-op fetch keeps
		// this provider in Models.refresh() so that probe actually runs.
		fetchModels: async () => Object.values(DEVIN_MODELS),
		api: devinConnectApi(),
	});
}
