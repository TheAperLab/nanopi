import { APP_NAME, CONFIG_DIR_NAME } from "../config.ts";
import { emitProjectTrustEvent } from "./modules/registry.ts";
import type { LoadModulesResult, ProjectTrustContext } from "./modules/types.ts";
import { SETTINGS_DEFAULTS } from "./settings-defaults.ts";
import type { DefaultProjectTrust } from "./settings-schema.ts";
import {
	getProjectTrustOptions,
	hasTrustRequiringProjectResources,
	type ProjectTrustOption,
	type ProjectTrustStore,
} from "./trust-manager.ts";

export type AppMode = "interactive" | "print" | "json" | "rpc" | "webui";

interface ResolveProjectTrustedOptions {
	cwd: string;
	agentDir: string;
	trustStore: ProjectTrustStore;
	mcpEnabled?: boolean;
	trustOverride?: boolean;
	defaultProjectTrust?: DefaultProjectTrust;
	modulesResult?: LoadModulesResult;
	projectTrustContext: ProjectTrustContext;
	onExtensionError?: (message: string) => void;
}

function formatProjectTrustPrompt(cwd: string): string {
	return `Trust project folder?\n${cwd}\n\nThis allows ${APP_NAME} to load ${CONFIG_DIR_NAME} settings and resources, install missing project packages, and execute the project's modules.`;
}

async function selectProjectTrustOption(
	cwd: string,
	ctx: ProjectTrustContext,
): Promise<ProjectTrustOption | undefined> {
	const options = getProjectTrustOptions(cwd, { includeSessionOnly: true });
	const selected = await ctx.ui.select(
		formatProjectTrustPrompt(cwd),
		options.map((option) => option.label),
	);
	return options.find((option) => option.label === selected);
}

function saveProjectTrustPromptResult(trustStore: ProjectTrustStore, result: ProjectTrustOption): void {
	if (result.updates.length > 0) {
		trustStore.setMany(result.updates);
	}
}

export async function resolveProjectTrusted(options: ResolveProjectTrustedOptions): Promise<boolean> {
	if (options.trustOverride !== undefined) {
		return options.trustOverride;
	}

	// A saved rejection survives even when the folder holds no trust-requiring resources,
	// so a project with only AGENTS.md cannot quietly re-trust itself.
	const savedDecision = options.trustStore.get(options.cwd);
	if (savedDecision === false) {
		return false;
	}
	if (!hasTrustRequiringProjectResources(options.cwd, options.agentDir, options.mcpEnabled)) {
		return true;
	}

	if (options.modulesResult) {
		const { result, errors } = await emitProjectTrustEvent(
			options.modulesResult.modules,
			{ type: "project_trust", cwd: options.cwd },
			options.projectTrustContext,
		);
		for (const error of errors) {
			options.onExtensionError?.(`RegisteredModule "${error.moduleName}" project_trust error: ${error.error}`);
		}
		if (result) {
			const trusted = result.trusted === "yes";
			if (result.remember === true) {
				options.trustStore.set(options.cwd, trusted);
			}
			return trusted;
		}
	}

	if (savedDecision !== null) {
		return savedDecision;
	}

	switch (options.defaultProjectTrust ?? SETTINGS_DEFAULTS.defaultProjectTrust) {
		case "always":
			return true;
		case "never":
			return false;
		case "ask":
			break;
	}

	if (!options.projectTrustContext.hasUI) {
		return false;
	}

	const selected = await selectProjectTrustOption(options.cwd, options.projectTrustContext);
	if (selected !== undefined) {
		saveProjectTrustPromptResult(options.trustStore, selected);
		return selected.trusted;
	}
	return false;
}

// Package-internal: the option bag of `resolveProjectTrusted`, which is the entry point.
export type { ResolveProjectTrustedOptions };
