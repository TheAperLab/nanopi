/**
 * List available models with optional fuzzy search
 */

import type { Api, DevinModelQuota, Model } from "@nanopi/pi-ai";
import { fuzzyFilter } from "@nanopi/pi-tui";
import chalk from "chalk";
import { formatNoModelsAvailableMessage } from "../core/auth-guidance.ts";
import type { ModelRuntime } from "../core/model-runtime.ts";

/** Compact per-model quota from a subscription provider, shown only when known. */
function formatQuota(model: Model<Api>): string {
	const quota = (model as Model<Api> & { quota?: DevinModelQuota }).quota;
	if (!quota) return "-";
	const parts: string[] = [];
	if (quota.plan) parts.push(quota.plan);
	if (quota.creditRate !== undefined) parts.push(`${quota.creditRate} credits`);
	return parts.join(" ") || "-";
}

/**
 * Format a number as human-readable (e.g., 200000 -> "200K", 1000000 -> "1M")
 */
function formatTokenCount(count: number): string {
	if (count >= 1_000_000) {
		const millions = count / 1_000_000;
		return millions % 1 === 0 ? `${millions}M` : `${millions.toFixed(1)}M`;
	}
	if (count >= 1_000) {
		const thousands = count / 1_000;
		return thousands % 1 === 0 ? `${thousands}K` : `${thousands.toFixed(1)}K`;
	}
	return count.toString();
}

export interface ListModelsOptions {
	/**
	 * Refetch provider catalogs before listing. Without it the list is the cached
	 * snapshot built at startup, which `ModelRuntime.create` deliberately builds
	 * with `allowNetwork: false`.
	 */
	refresh?: boolean;
	signal?: AbortSignal;
}

/**
 * List available models, optionally filtered by search pattern
 */
export async function listModels(
	modelRuntime: ModelRuntime,
	searchPattern?: string,
	options: ListModelsOptions = {},
): Promise<void> {
	const { refresh = false, signal } = options;
	if (refresh) {
		// A provider that fails to refresh keeps its cached catalog, so a partial
		// failure degrades to the old list instead of an empty one.
		const result = await modelRuntime.refresh({ allowNetwork: true, force: true, signal });
		if (result.errors.size > 0) {
			console.error(
				chalk.yellow(
					`Warning: could not refresh ${[...result.errors.keys()].join(", ")}; showing cached models for ${result.errors.size === 1 ? "that provider" : "those providers"}.`,
				),
			);
		}
	}

	const loadWarning = modelRuntime.getWarnings();
	if (loadWarning) {
		console.error(chalk.yellow(`Warning: models.json entries skipped by this build:\n${loadWarning}`));
	}

	const models = [...(await modelRuntime.getAvailable(undefined, { signal }))];

	if (models.length === 0) {
		console.log(formatNoModelsAvailableMessage());
		return;
	}

	// Apply fuzzy filter if search pattern provided
	let filteredModels: Model<Api>[] = models;
	if (searchPattern) {
		filteredModels = fuzzyFilter(models, searchPattern, (m) => `${m.provider} ${m.id}`);
	}

	if (filteredModels.length === 0) {
		console.log(`No models matching "${searchPattern}"`);
		return;
	}

	// Sort by provider, then by model id
	filteredModels.sort((a, b) => {
		const providerCmp = a.provider.localeCompare(b.provider);
		if (providerCmp !== 0) return providerCmp;
		return a.id.localeCompare(b.id);
	});

	// Calculate column widths
	const rows = filteredModels.map((m) => ({
		provider: m.provider,
		model: m.id,
		context: formatTokenCount(m.contextWindow),
		maxOut: formatTokenCount(m.maxTokens),
		thinking: m.reasoning ? "yes" : "no",
		images: m.input.includes("image") ? "yes" : "no",
		quota: formatQuota(m),
	}));

	const headers = {
		provider: "provider",
		model: "model",
		context: "context",
		maxOut: "max-out",
		thinking: "thinking",
		images: "images",
		quota: "quota",
	};

	const widths = {
		provider: Math.max(headers.provider.length, ...rows.map((r) => r.provider.length)),
		model: Math.max(headers.model.length, ...rows.map((r) => r.model.length)),
		context: Math.max(headers.context.length, ...rows.map((r) => r.context.length)),
		maxOut: Math.max(headers.maxOut.length, ...rows.map((r) => r.maxOut.length)),
		thinking: Math.max(headers.thinking.length, ...rows.map((r) => r.thinking.length)),
		images: Math.max(headers.images.length, ...rows.map((r) => r.images.length)),
		quota: Math.max(headers.quota.length, ...rows.map((r) => r.quota.length)),
	};

	// Print header
	const headerLine = [
		headers.provider.padEnd(widths.provider),
		headers.model.padEnd(widths.model),
		headers.context.padEnd(widths.context),
		headers.maxOut.padEnd(widths.maxOut),
		headers.thinking.padEnd(widths.thinking),
		headers.images.padEnd(widths.images),
		headers.quota.padEnd(widths.quota),
	].join("  ");
	console.log(headerLine);

	// Print rows
	for (const row of rows) {
		const line = [
			row.provider.padEnd(widths.provider),
			row.model.padEnd(widths.model),
			row.context.padEnd(widths.context),
			row.maxOut.padEnd(widths.maxOut),
			row.thinking.padEnd(widths.thinking),
			row.images.padEnd(widths.images),
			row.quota.padEnd(widths.quota),
		].join("  ");
		console.log(line);
	}
}
