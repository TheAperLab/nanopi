import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import chalk from "chalk";
import { CONFIG_DIR_NAME } from "../config.ts";
import { projectResourceDirs } from "./agents-dirs.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";

export type { ResourceCollision, ResourceDiagnostic } from "./diagnostics.ts";

import { canonicalizePath, isLocalPath, resolvePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { createEventBus, type EventBus } from "./event-bus.ts";
import { findGitPaths } from "./footer-data-provider.ts";
import { MessageTypeRegistry } from "./messages/registry.ts";
import { type ModuleHotReloadTarget, ModuleHotReloadWatcher } from "./modules/hot-reload.ts";
import {
	diskModuleName,
	diskModuleStatKey,
	diskModulesIncluded,
	loadDiskModuleFile,
	loadDiskModules,
	scanDiskModules,
} from "./modules/jiti-loader.ts";
import { createModuleRuntime, loadModule, loadModules } from "./modules/registry.ts";
import type { LoadModulesResult, RegisteredModule, SessionModule } from "./modules/types.ts";
import type { PromptTemplate } from "./prompt-templates.ts";
import { loadPromptTemplates } from "./prompt-templates.ts";
import { type PathMetadata, type ResolvedResource, resolveLocalResources } from "./resource-discovery.ts";
import { SettingsManager } from "./settings-manager.ts";
import type { Skill } from "./skills.ts";
import { loadSkills } from "./skills.ts";
import { createSourceInfo, getSyntheticPathSource, isSyntheticPath, type SourceInfo } from "./source-info.ts";
import { resetTimings } from "./timings.ts";

interface ResourceExtensionPaths {
	skillPaths?: Array<{ path: string; metadata: PathMetadata }>;
	promptPaths?: Array<{ path: string; metadata: PathMetadata }>;
}

interface ResourceLoaderReloadOptions {
	resolveProjectTrust?: (input: { modulesResult: LoadModulesResult }) => Promise<boolean>;
}

/** What one disk reconciliation did, per file. */
export interface DiskModuleReloadResult {
	applied: Array<{ path: string; module: string; action: "loaded" | "reloaded" | "unloaded" }>;
	failures: Array<{ path: string; error: string }>;
}

/** One module file as it was loaded: what to compare, and what to tear down. */
interface DiskModuleRecord {
	/** Stat identity at load time; a different key means the file changed. */
	key: string;
	/** Module name the file produced, or undefined when it failed to load. */
	name?: string;
	/** Failure from the last attempt; unchanged broken files are not retried. */
	error?: string;
}

export interface ResourceLoader {
	getModules(): LoadModulesResult;
	getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] };
	getPrompts(): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] };
	getAgentsFiles(): { agentsFiles: Array<{ path: string; content: string }> };
	getSystemPrompt(): string | undefined;
	getSystemPromptSource(): { path: string } | undefined;
	getAppendSystemPrompt(): string[];
	getAppendSystemPromptSources(): Array<{ path: string }>;
	extendResources(paths: ResourceExtensionPaths): void;
	reload(options?: ResourceLoaderReloadOptions): Promise<void>;
	/**
	 * Reconcile the module files on disk against the files that were loaded, and
	 * swap only what changed.
	 *
	 * `target` is the live registry: the loader decides what changed and builds
	 * the replacement module objects, the target performs the swap so teardown
	 * (the module's `dispose` and its `session_shutdown{reason:"unload"}`) runs
	 * against the running session rather than a detached copy.
	 *
	 * Optional because a hand-written loader (the SDK escape hatch) owns its own
	 * module set: it has no files to reconcile, and the session treats its
	 * absence as "nothing to hot reload" rather than an error.
	 */
	reloadDiskModules?(target: ModuleHotReloadTarget): Promise<DiskModuleReloadResult>;
	/** Start watching the module directories. No-op when nothing can be watched. */
	watchDiskModules?(onChange: () => void): void;
	/** Stop watching. Called on session teardown and when the loader is replaced. */
	stopWatchingDiskModules?(): void;
}

function resolvePromptInput(input: string | undefined, description: string): string | undefined {
	if (!input) {
		return undefined;
	}

	if (existsSync(input)) {
		try {
			return stripBom(readFileSync(input, "utf-8"));
		} catch (error) {
			console.error(chalk.yellow(`Warning: Could not read ${description} file ${input}: ${error}`));
			return input;
		}
	}

	return input;
}

function loadContextFileFromDir(dir: string): { path: string; content: string } | null {
	const candidates = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
	for (const filename of candidates) {
		const filePath = join(dir, filename);
		if (existsSync(filePath)) {
			try {
				if (!statSync(filePath).isFile()) {
					continue;
				}
				return {
					path: filePath,
					content: stripBom(readFileSync(filePath, "utf-8")),
				};
			} catch (error) {
				console.error(chalk.yellow(`Warning: Could not read ${filePath}: ${error}`));
			}
		}
	}
	return null;
}

/**
 * The main repo's context file that a nested linked worktree's own copy shadows: both
 * occupy the same logical repository scope, so loading both applies that context twice. Returns
 * undefined when nothing is shadowed, leaving normal ancestor inheritance alone.
 *
 * Returned canonicalized (realpath), because `git worktree add` writes the `.git`
 * file's `gitdir:` target in realpath form while cwd may still be symlinked
 * (macOS `/tmp` -> `/private/tmp`).
 */
function findShadowedContextFile(cwd: string): string | undefined {
	const gitPaths = findGitPaths(cwd);
	if (!gitPaths) return undefined;
	const commonGitDir = canonicalizePath(gitPaths.commonGitDir);
	const worktreeRoot = canonicalizePath(gitPaths.repoDir);
	const mainRepoRoot = dirname(commonGitDir);
	// False for an ordinary repo, where the two are the same dir, and for a sibling
	// worktree (`git worktree add ../feat`), whose main repo is not an ancestor.
	if (!worktreeRoot.startsWith(`${mainRepoRoot}${sep}`)) return undefined;
	// dirname of the common git dir is the main worktree root only when that dir is
	// itself checked out from the same repo. In a bare layout (`proj/.bare` +
	// `proj/main`) it is just the directory holding `.bare`, which tracks nothing; a
	// submodule's gitdir has no `commondir`, so it lands under `.git/modules`.
	if (canonicalizePath(join(mainRepoRoot, ".git")) !== commonGitDir) return undefined;
	const worktreeContextFile = loadContextFileFromDir(worktreeRoot);
	return worktreeContextFile ? join(mainRepoRoot, basename(worktreeContextFile.path)) : undefined;
}

function loadProjectContextFiles(options: { cwd: string; agentDir: string }): Array<{ path: string; content: string }> {
	const resolvedCwd = resolvePath(options.cwd);
	const resolvedAgentDir = resolvePath(options.agentDir);

	const contextFiles: Array<{ path: string; content: string }> = [];
	const seenPaths = new Set<string>();

	const globalContext = loadContextFileFromDir(resolvedAgentDir);
	if (globalContext) {
		contextFiles.push(globalContext);
		seenPaths.add(globalContext.path);
	}

	const ancestorContextFiles: Array<{ path: string; content: string }> = [];

	const shadowedContextFile = findShadowedContextFile(resolvedCwd);
	let currentDir = resolvedCwd;

	while (true) {
		const contextFile = loadContextFileFromDir(currentDir);
		// Compare the directory's real path, not the file's: a worktree AGENTS.md that
		// symlinks to the main repo's file resolves to the shadowed path itself.
		const isShadowed =
			shadowedContextFile !== undefined &&
			contextFile !== null &&
			join(canonicalizePath(currentDir), basename(contextFile.path)) === shadowedContextFile;
		if (contextFile && !isShadowed && !seenPaths.has(contextFile.path)) {
			ancestorContextFiles.unshift(contextFile);
			seenPaths.add(contextFile.path);
		}

		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) break;
		currentDir = parentDir;
	}

	contextFiles.push(...ancestorContextFiles);

	return contextFiles;
}

interface DefaultResourceLoaderOptions {
	cwd: string;
	agentDir: string;
	settingsManager?: SettingsManager;
	eventBus?: EventBus;
	/** Programmatic modules to load (built-ins are passed by the CLI; SDK users pass their own). */
	modules?: SessionModule[];
	additionalSkillPaths?: string[];
	additionalPromptTemplatePaths?: string[];
	noSkills?: boolean;
	noPromptTemplates?: boolean;
	noContextFiles?: boolean;
	systemPrompt?: string;
	appendSystemPrompt?: string[];
	/** Preset prompt file or preset name; appended before any `appendSystemPrompt` entry. */
	preset?: string;
	/** Replace or filter the loaded module set (tests use this). */
	modulesOverride?: (base: LoadModulesResult) => LoadModulesResult;
	/** Additional module names skipped alongside `modules.disabled` from settings. */
	disabledModules?: readonly string[];
	skillsOverride?: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
		skills: Skill[];
		diagnostics: ResourceDiagnostic[];
	};
	promptsOverride?: (base: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] }) => {
		prompts: PromptTemplate[];
		diagnostics: ResourceDiagnostic[];
	};
	agentsFilesOverride?: (base: { agentsFiles: Array<{ path: string; content: string }> }) => {
		agentsFiles: Array<{ path: string; content: string }>;
	};
	systemPromptOverride?: (base: string | undefined) => string | undefined;
	appendSystemPromptOverride?: (base: string[]) => string[];
}

export class DefaultResourceLoader implements ResourceLoader {
	private cwd: string;
	private agentDir: string;
	private settingsManager: SettingsManager;
	private eventBus: EventBus;
	private staticModules: SessionModule[];
	private disabledModules: Set<string>;
	private additionalSkillPaths: string[];
	private additionalPromptTemplatePaths: string[];
	private noSkills: boolean;
	private noPromptTemplates: boolean;
	private noContextFiles: boolean;
	private systemPromptSource?: string;
	private appendSystemPromptSource?: string[];
	private presetSource?: string;
	private modulesOverride?: (base: LoadModulesResult) => LoadModulesResult;
	private modulesLoaded = false;
	private diskModuleErrors: Array<{ path: string; error: string }> = [];
	/**
	 * One record per module file that was loaded or attempted, keyed by absolute
	 * path. This is the ledger a hot reload reconciles against: what the directory
	 * holds is compared with what was loaded, so a file nobody loaded never
	 * triggers work and a deleted one is remembered by path.
	 */
	private diskModules: Map<string, DiskModuleRecord> = new Map();
	private hotWatcher?: ModuleHotReloadWatcher;
	private skillsOverride?: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
		skills: Skill[];
		diagnostics: ResourceDiagnostic[];
	};
	private promptsOverride?: (base: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] }) => {
		prompts: PromptTemplate[];
		diagnostics: ResourceDiagnostic[];
	};
	private agentsFilesOverride?: (base: { agentsFiles: Array<{ path: string; content: string }> }) => {
		agentsFiles: Array<{ path: string; content: string }>;
	};
	private systemPromptOverride?: (base: string | undefined) => string | undefined;
	private appendSystemPromptOverride?: (base: string[]) => string[];

	private extensionsResult: LoadModulesResult;
	private skills: Skill[];
	private skillDiagnostics: ResourceDiagnostic[];
	private prompts: PromptTemplate[];
	private promptDiagnostics: ResourceDiagnostic[];
	private agentsFiles: Array<{ path: string; content: string }>;
	private systemPrompt?: string;
	private systemPromptSourcePath?: string;
	private appendSystemPrompt: string[];
	private appendSystemPromptSourcePaths: string[];
	private lastSkillPaths: string[];
	private extensionSkillSourceInfos: Map<string, SourceInfo>;
	private extensionPromptSourceInfos: Map<string, SourceInfo>;
	private resourceMetadataByPath: Map<string, PathMetadata>;
	private lastPromptPaths: string[];

	constructor(options: DefaultResourceLoaderOptions) {
		this.cwd = resolvePath(options.cwd);
		this.agentDir = resolvePath(options.agentDir);
		this.settingsManager = options.settingsManager ?? SettingsManager.create(this.cwd, this.agentDir);
		this.eventBus = options.eventBus ?? createEventBus();
		this.staticModules = options.modules ?? [];
		this.disabledModules = new Set(options.disabledModules ?? []);
		this.additionalSkillPaths = options.additionalSkillPaths ?? [];
		this.additionalPromptTemplatePaths = options.additionalPromptTemplatePaths ?? [];
		this.noSkills = options.noSkills ?? false;
		this.noPromptTemplates = options.noPromptTemplates ?? false;
		this.noContextFiles = options.noContextFiles ?? false;
		this.systemPromptSource = options.systemPrompt;
		this.appendSystemPromptSource = options.appendSystemPrompt;
		this.presetSource = options.preset;
		this.modulesOverride = options.modulesOverride;
		this.skillsOverride = options.skillsOverride;
		this.promptsOverride = options.promptsOverride;
		this.agentsFilesOverride = options.agentsFilesOverride;
		this.systemPromptOverride = options.systemPromptOverride;
		this.appendSystemPromptOverride = options.appendSystemPromptOverride;

		this.extensionsResult = {
			modules: [],
			errors: [],
			warnings: [],
			runtime: createModuleRuntime(),
			messageTypes: new MessageTypeRegistry(),
		};
		this.skills = [];
		this.skillDiagnostics = [];
		this.prompts = [];
		this.promptDiagnostics = [];
		this.agentsFiles = [];
		this.appendSystemPrompt = [];
		this.appendSystemPromptSourcePaths = [];
		this.lastSkillPaths = [];
		this.extensionSkillSourceInfos = new Map();
		this.extensionPromptSourceInfos = new Map();
		this.resourceMetadataByPath = new Map();
		this.lastPromptPaths = [];
	}

	getModules(): LoadModulesResult {
		return this.extensionsResult;
	}

	/** Names disabled in settings plus names passed by the caller as overrides. */
	private disabledModuleNames(): Set<string> {
		return new Set([...(this.settingsManager.getSettings().modules?.disabled ?? []), ...this.disabledModules]);
	}

	/** Run module factories once; later calls reuse the result (modules are static). */
	private async loadModulesOnce(modules: SessionModule[] = this.staticModules): Promise<LoadModulesResult> {
		if (!this.modulesLoaded) {
			const disabled = this.disabledModuleNames();
			this.extensionsResult = await loadModules(
				modules.filter((module) => !disabled.has(module.name)),
				this.cwd,
				this.eventBus,
			);
			this.extensionsResult.errors.push(...this.diskModuleErrors);
			this.addModuleConflictDiagnostics(this.extensionsResult);
			this.modulesLoaded = true;
		}
		return this.extensionsResult;
	}

	/**
	 * `staticModules` plus whatever module files are on disk. A build without
	 * jiti support, or a project nobody trusted, contributes none — the scan
	 * itself is then a no-op rather than an empty directory walk.
	 */
	private async withDiskModules(): Promise<SessionModule[]> {
		this.diskModuleErrors = [];
		if (!diskModulesIncluded()) return this.staticModules;
		const scan = this.scan();
		for (const path of scan.missing) {
			this.diskModuleErrors.push({ path, error: "no module file at this path" });
		}
		const { modules, errors } = await loadDiskModules(scan.files);
		const disabled = this.disabledModuleNames();
		const enabled = modules.filter((module) => !disabled.has(module.name));
		this.diskModuleErrors.push(...errors);
		const failed = new Map(errors.map((error) => [error.path, error.error]));
		for (const file of scan.files) {
			const module = modules.find((candidate) => candidate.name === diskModuleName(file));
			this.diskModules.set(file, {
				key: diskModuleStatKey(file) ?? "",
				name: module?.name,
				...(failed.has(file) ? { error: failed.get(file) } : {}),
			});
		}
		return enabled.length === 0 ? this.staticModules : [...this.staticModules, ...enabled];
	}

	private scan() {
		return scanDiskModules({
			cwd: this.cwd,
			agentDir: this.agentDir,
			projectTrusted: this.settingsManager.isProjectTrusted(),
		});
	}

	private applyModulesOverride(base: LoadModulesResult): LoadModulesResult {
		return this.modulesOverride ? this.modulesOverride(base) : base;
	}

	getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
		return { skills: this.skills, diagnostics: this.skillDiagnostics };
	}

	getPrompts(): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] } {
		return { prompts: this.prompts, diagnostics: this.promptDiagnostics };
	}

	getAgentsFiles(): { agentsFiles: Array<{ path: string; content: string }> } {
		return { agentsFiles: this.agentsFiles };
	}

	getSystemPrompt(): string | undefined {
		return this.systemPrompt;
	}

	getSystemPromptSource(): { path: string } | undefined {
		return this.systemPromptSourcePath ? { path: this.systemPromptSourcePath } : undefined;
	}

	getAppendSystemPrompt(): string[] {
		return this.appendSystemPrompt;
	}

	getAppendSystemPromptSources(): Array<{ path: string }> {
		return this.appendSystemPromptSourcePaths.map((path) => ({ path }));
	}

	extendResources(paths: ResourceExtensionPaths): void {
		const skillPaths = this.normalizeExtensionPaths(paths.skillPaths ?? []);
		const promptPaths = this.normalizeExtensionPaths(paths.promptPaths ?? []);

		for (const entry of skillPaths) {
			this.extensionSkillSourceInfos.set(entry.path, createSourceInfo(entry.path, entry.metadata));
		}
		for (const entry of promptPaths) {
			this.extensionPromptSourceInfos.set(entry.path, createSourceInfo(entry.path, entry.metadata));
		}

		if (skillPaths.length > 0) {
			this.lastSkillPaths = this.mergePaths(
				this.lastSkillPaths,
				skillPaths.map((entry) => entry.path),
			);
			this.updateSkillsFromPaths(this.lastSkillPaths, this.resourceMetadataByPath);
		}

		if (promptPaths.length > 0) {
			this.lastPromptPaths = this.mergePaths(
				this.lastPromptPaths,
				promptPaths.map((entry) => entry.path),
			);
			this.updatePromptsFromPaths(this.lastPromptPaths, this.resourceMetadataByPath);
		}
	}

	/**
	 * Reconcile the module files on disk against the load ledger and swap only
	 * what changed.
	 *
	 * Four outcomes per file, all decided by comparing the ledger with disk:
	 *
	 * - recorded, file gone          -> unload
	 * - recorded, stat key changed   -> unload, then run the factory again
	 * - recorded, stat key unchanged -> nothing, failed files included
	 * - not recorded, file present   -> load
	 *
	 * Unloads run before the loads so a changed file is replaced in place and a
	 * renamed one cannot collide with the module it replaces.
	 */
	async reloadDiskModules(target: ModuleHotReloadTarget): Promise<DiskModuleReloadResult> {
		const result: DiskModuleReloadResult = { applied: [], failures: [] };
		if (!diskModulesIncluded() || !this.modulesLoaded) return result;

		const scan = this.scan();
		const onDisk = new Set(scan.files);
		/** Files whose contents changed: unloaded here, re-run below. */
		const stale = new Set<string>();
		for (const [path, record] of this.diskModules) {
			if (!onDisk.has(path)) {
				this.diskModules.delete(path);
				if (record.name === undefined) continue;
				await target.unloadModule(record.name);
				result.applied.push({ path, module: record.name, action: "unloaded" });
				continue;
			}
			const key = diskModuleStatKey(path);
			if (key === record.key) continue;
			this.diskModules.delete(path);
			if (record.name !== undefined) await target.unloadModule(record.name);
			stale.add(path);
		}

		for (const path of scan.files.filter((file) => stale.has(file) || !this.diskModules.has(file))) {
			try {
				const sessionModule = await loadDiskModuleFile(path);
				const loaded = await loadModule(sessionModule, {
					cwd: this.cwd,
					eventBus: this.eventBus,
					runtime: this.extensionsResult.runtime,
					messageTypes: this.extensionsResult.messageTypes,
					loadedNames: this.extensionsResult.modules.map((module) => module.name),
				});
				loaded.diskPath = path;
				target.loadModule(loaded);
				this.diskModules.set(path, { key: diskModuleStatKey(path) ?? "", name: loaded.name });
				result.applied.push({
					path,
					module: loaded.name,
					action: stale.has(path) ? "reloaded" : "loaded",
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.diskModules.set(path, { key: diskModuleStatKey(path) ?? "", error: message });
				result.failures.push({ path, error: message });
			}
		}

		this.syncDiskModuleErrors(result);
		return result;
	}

	/**
	 * Fold this pass into the diagnostics the UI renders.
	 *
	 * A file that loaded cleanly drops its old diagnostic; a failure that is
	 * already on the list is not added twice.
	 */
	private syncDiskModuleErrors(result: DiskModuleReloadResult): void {
		// A file that loaded cleanly drops its old diagnostic, whatever it said.
		// Both ledgers are cleaned: `diskModuleErrors` is this pass's list, and the
		// `errors` on the result snapshot is what `/status` and the startup report
		// read, so a fixed file must stop being reported there too.
		const healed = new Set(result.applied.map((entry) => entry.path));
		this.diskModuleErrors = this.diskModuleErrors.filter((error) => !healed.has(error.path));
		this.extensionsResult.errors = this.extensionsResult.errors.filter((error) => !healed.has(error.path));
		for (const failure of result.failures) {
			const existing = this.diskModuleErrors.find((error) => error.path === failure.path);
			if (existing) existing.error = failure.error;
			else this.diskModuleErrors.push({ ...failure });
			if (!this.extensionsResult.errors.some((error) => error.path === failure.path)) {
				this.extensionsResult.errors.push({ ...failure });
			}
		}
	}

	/** Directories a hot reload has to watch: exactly the ones a scan reads. */
	watchDiskModules(onChange: () => void): void {
		if (!diskModulesIncluded()) return;
		this.hotWatcher ??= new ModuleHotReloadWatcher(onChange);
		this.hotWatcher.start(this.scan().directories);
	}

	stopWatchingDiskModules(): void {
		this.hotWatcher?.close();
		this.hotWatcher = undefined;
	}

	async reload(options?: ResourceLoaderReloadOptions): Promise<void> {
		resetTimings("extensions");

		if (options?.resolveProjectTrust) {
			// Modules are code and trusted by construction; the pre-trust pass only
			// exists so project_trust handlers (e.g. --yolo) can answer before
			// project-local files load. Only global settings are decided here: a
			// project's `modules.disabled` cannot be honoured before the project is
			// trusted. The result is a bootstrap: dispose it and load again below
			// once the final, merged settings are available.
			await this.settingsManager.reload();
			const preTrustDisabled = new Set([
				...(this.settingsManager.getGlobalSettings().modules?.disabled ?? []),
				...this.disabledModules,
			]);
			const modulesResult = await loadModules(
				this.staticModules.filter((module) => !preTrustDisabled.has(module.name)),
				this.cwd,
				this.eventBus,
			);
			const projectTrusted = await options.resolveProjectTrust({ modulesResult });
			this.settingsManager.setProjectTrusted(projectTrusted);
			for (const module of modulesResult.modules) {
				await module.dispose?.();
			}
		}

		// reload() preserves SettingsManager.projectTrusted and reloads settings for that trust state.
		await this.settingsManager.reload();
		if (!this.modulesLoaded) {
			// Disk modules join the load set here, not in the constructor: the
			// project directory is executable code, so whether it is scanned
			// depends on the trust decision reload() just recorded.
			const withDisk = await this.withDiskModules();
			this.extensionsResult = this.applyModulesOverride(await this.loadModulesOnce(withDisk));
		}
		const resolvedPaths = resolveLocalResources({
			cwd: this.cwd,
			globalBaseDir: this.agentDir,
			projectBaseDir: join(this.cwd, ".nanopi"),
			projectTrusted: this.settingsManager.isProjectTrusted(),
			globalSettings: this.settingsManager.getGlobalSettings(),
			projectSettings: this.settingsManager.getProjectSettings(),
		});
		this.resourceMetadataByPath = new Map();
		const metadataByPath = this.resourceMetadataByPath;

		this.extensionSkillSourceInfos = new Map();
		this.extensionPromptSourceInfos = new Map();

		// Helper to extract enabled paths and store metadata
		const getEnabledResources = (resources: ResolvedResource[]): ResolvedResource[] => {
			for (const r of resources) {
				if (!metadataByPath.has(r.path)) {
					metadataByPath.set(r.path, r.metadata);
				}
			}
			return resources.filter((r) => r.enabled);
		};

		const getEnabledPaths = (resources: ResolvedResource[]): string[] =>
			getEnabledResources(resources).map((r) => r.path);
		const enabledSkillResources = getEnabledResources(resolvedPaths.skills);
		const enabledPrompts = getEnabledPaths(resolvedPaths.prompts);
		const enabledSkills = enabledSkillResources.map((resource) => this.mapSkillPath(resource, metadataByPath));

		const skillPaths = this.noSkills
			? [...this.additionalSkillPaths]
			: this.mergePaths(enabledSkills, this.additionalSkillPaths);

		this.lastSkillPaths = skillPaths;
		this.updateSkillsFromPaths(skillPaths, metadataByPath);
		for (const p of this.additionalSkillPaths) {
			if (isLocalPath(p)) {
				const resolved = this.resolveResourcePath(p);
				if (!existsSync(resolved) && !this.skillDiagnostics.some((d) => d.path === resolved)) {
					this.skillDiagnostics.push({ type: "error", message: "Skill path does not exist", path: resolved });
				}
			}
		}

		const promptPaths = this.noPromptTemplates
			? [...this.additionalPromptTemplatePaths]
			: this.mergePaths(enabledPrompts, this.additionalPromptTemplatePaths);

		this.lastPromptPaths = promptPaths;
		this.updatePromptsFromPaths(promptPaths, metadataByPath);
		for (const p of this.additionalPromptTemplatePaths) {
			if (isLocalPath(p)) {
				const resolved = this.resolveResourcePath(p);
				if (!existsSync(resolved) && !this.promptDiagnostics.some((d) => d.path === resolved)) {
					this.promptDiagnostics.push({
						type: "error",
						message: "Prompt template path does not exist",
						path: resolved,
					});
				}
			}
		}

		const agentsFiles = {
			agentsFiles: this.noContextFiles
				? []
				: loadProjectContextFiles({
						cwd: this.cwd,
						agentDir: this.agentDir,
					}),
		};
		const resolvedAgentsFiles = this.agentsFilesOverride ? this.agentsFilesOverride(agentsFiles) : agentsFiles;
		this.agentsFiles = resolvedAgentsFiles.agentsFiles;

		const systemPromptSource = this.systemPromptSource ?? this.discoverSystemPromptFile();
		const baseSystemPrompt = resolvePromptInput(systemPromptSource, "system prompt");
		this.systemPrompt = this.systemPromptOverride ? this.systemPromptOverride(baseSystemPrompt) : baseSystemPrompt;
		this.systemPromptSourcePath =
			systemPromptSource && existsSync(systemPromptSource) ? resolvePath(systemPromptSource) : undefined;

		const presetSource = this.resolvePresetSource();
		const presetContent = presetSource ? resolvePromptInput(presetSource, "preset prompt") : undefined;

		let appendSources = this.appendSystemPromptSource;
		if (!appendSources) {
			const discoveredAppendSystemPromptFile = this.discoverAppendSystemPromptFile();
			appendSources = discoveredAppendSystemPromptFile ? [discoveredAppendSystemPromptFile] : [];
		}
		const baseAppend = appendSources
			.map((s) => resolvePromptInput(s, "append system prompt"))
			.filter((s): s is string => s !== undefined);
		// The preset is the base block; explicit appends follow it so a per-run
		// instruction can correct it without editing the preset file.
		const appended = presetContent === undefined ? baseAppend : [presetContent, ...baseAppend];
		this.appendSystemPrompt = this.appendSystemPromptOverride ? this.appendSystemPromptOverride(appended) : appended;
		this.appendSystemPromptSourcePaths = (presetSource ? [presetSource, ...appendSources] : appendSources)
			.filter((source) => existsSync(source))
			.map((source) => resolvePath(source));
	}

	private addModuleConflictDiagnostics(modulesResult: LoadModulesResult): void {
		// Detect module conflicts (tools, commands, flags with same names from different modules)
		// Keep all modules loaded. Conflicts are reported as diagnostics, and precedence is handled by load order.
		const conflicts = this.detectModuleConflicts(modulesResult.modules);
		for (const conflict of conflicts) {
			modulesResult.errors.push({ path: conflict.path, error: conflict.message });
		}
	}

	private findSourceInfoForPath(
		resourcePath: string,
		extraSourceInfos?: Map<string, SourceInfo>,
		metadataByPath?: Map<string, PathMetadata>,
	): SourceInfo | undefined {
		if (!resourcePath) {
			return undefined;
		}

		if (isSyntheticPath(resourcePath)) {
			return this.getDefaultSourceInfoForPath(resourcePath);
		}

		const normalizedResourcePath = resolve(resourcePath);
		if (extraSourceInfos) {
			for (const [sourcePath, sourceInfo] of extraSourceInfos.entries()) {
				const normalizedSourcePath = resolve(sourcePath);
				if (
					normalizedResourcePath === normalizedSourcePath ||
					normalizedResourcePath.startsWith(`${normalizedSourcePath}${sep}`)
				) {
					return { ...sourceInfo, path: resourcePath };
				}
			}
		}

		if (metadataByPath) {
			const exact = metadataByPath.get(normalizedResourcePath) ?? metadataByPath.get(resourcePath);
			if (exact) {
				return createSourceInfo(resourcePath, exact);
			}

			for (const [sourcePath, metadata] of metadataByPath.entries()) {
				const normalizedSourcePath = resolve(sourcePath);
				if (
					normalizedResourcePath === normalizedSourcePath ||
					normalizedResourcePath.startsWith(`${normalizedSourcePath}${sep}`)
				) {
					return createSourceInfo(resourcePath, metadata);
				}
			}
		}

		return undefined;
	}

	private getDefaultSourceInfoForPath(filePath: string): SourceInfo {
		const syntheticSource = getSyntheticPathSource(filePath);
		if (syntheticSource) {
			return {
				path: filePath,
				source: syntheticSource,
				scope: "temporary",
				origin: "top-level",
			};
		}

		const normalizedPath = resolve(filePath);
		const agentRoots = [
			join(this.agentDir, "skills"),
			join(this.agentDir, "prompts"),
			join(this.agentDir, "extensions"),
		];
		const projectRoots = [
			...projectResourceDirs(this.cwd, "skills"),
			...projectResourceDirs(this.cwd, "prompts"),
			join(this.cwd, CONFIG_DIR_NAME, "extensions"),
		];

		for (const root of agentRoots) {
			if (this.isUnderPath(normalizedPath, root)) {
				return { path: filePath, source: "local", scope: "user", origin: "top-level", baseDir: root };
			}
		}

		for (const root of projectRoots) {
			if (this.isUnderPath(normalizedPath, root)) {
				return { path: filePath, source: "local", scope: "project", origin: "top-level", baseDir: root };
			}
		}

		return {
			path: filePath,
			source: "local",
			scope: "temporary",
			origin: "top-level",
			baseDir: statSync(normalizedPath).isDirectory() ? normalizedPath : resolve(normalizedPath, ".."),
		};
	}

	private isUnderPath(target: string, root: string): boolean {
		const normalizedRoot = resolve(root);
		if (target === normalizedRoot) {
			return true;
		}
		const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
		return target.startsWith(prefix);
	}

	private mapSkillPath(resource: ResolvedResource, metadataByPath: Map<string, PathMetadata>): string {
		if (resource.metadata.source !== "auto" && resource.metadata.origin !== "package") {
			return resource.path;
		}
		try {
			const stats = statSync(resource.path);
			if (!stats.isDirectory()) {
				return resource.path;
			}
		} catch {
			return resource.path;
		}
		const skillFile = join(resource.path, "SKILL.md");
		if (existsSync(skillFile)) {
			if (!metadataByPath.has(skillFile)) {
				metadataByPath.set(skillFile, resource.metadata);
			}
			return skillFile;
		}
		return resource.path;
	}

	private normalizeExtensionPaths(
		entries: Array<{ path: string; metadata: PathMetadata }>,
	): Array<{ path: string; metadata: PathMetadata }> {
		return entries.map((entry) => {
			const metadata = entry.metadata.baseDir
				? { ...entry.metadata, baseDir: this.resolveResourcePath(entry.metadata.baseDir) }
				: entry.metadata;
			return {
				path: this.resolveResourcePath(entry.path),
				metadata,
			};
		});
	}

	private updateSkillsFromPaths(skillPaths: string[], metadataByPath?: Map<string, PathMetadata>): void {
		let skillsResult: { skills: Skill[]; diagnostics: ResourceDiagnostic[] };
		if (this.noSkills && skillPaths.length === 0) {
			skillsResult = { skills: [], diagnostics: [] };
		} else {
			skillsResult = loadSkills({
				cwd: this.cwd,
				agentDir: this.agentDir,
				skillPaths,
				includeDefaults: false,
			});
		}
		const resolvedSkills = this.skillsOverride ? this.skillsOverride(skillsResult) : skillsResult;
		this.skills = resolvedSkills.skills.map((skill) => ({
			...skill,
			sourceInfo:
				this.findSourceInfoForPath(skill.filePath, this.extensionSkillSourceInfos, metadataByPath) ??
				skill.sourceInfo ??
				this.getDefaultSourceInfoForPath(skill.filePath),
		}));
		this.skillDiagnostics = resolvedSkills.diagnostics;
	}

	private updatePromptsFromPaths(promptPaths: string[], metadataByPath?: Map<string, PathMetadata>): void {
		let promptsResult: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] };
		if (this.noPromptTemplates && promptPaths.length === 0) {
			promptsResult = { prompts: [], diagnostics: [] };
		} else {
			const loaded = loadPromptTemplates({
				cwd: this.cwd,
				agentDir: this.agentDir,
				promptPaths,
				includeDefaults: false,
			});
			const deduped = this.dedupePrompts(loaded.templates);
			promptsResult = {
				prompts: deduped.prompts,
				diagnostics: [...loaded.diagnostics, ...deduped.diagnostics],
			};
		}
		const resolvedPrompts = this.promptsOverride ? this.promptsOverride(promptsResult) : promptsResult;
		this.prompts = resolvedPrompts.prompts.map((prompt) => ({
			...prompt,
			sourceInfo:
				this.findSourceInfoForPath(prompt.filePath, this.extensionPromptSourceInfos, metadataByPath) ??
				prompt.sourceInfo ??
				this.getDefaultSourceInfoForPath(prompt.filePath),
		}));
		this.promptDiagnostics = resolvedPrompts.diagnostics;
	}

	private mergePaths(primary: string[], additional: string[]): string[] {
		const merged: string[] = [];
		const seen = new Set<string>();

		for (const p of [...primary, ...additional]) {
			const resolved = this.resolveResourcePath(p);
			const canonicalPath = canonicalizePath(resolved);
			if (seen.has(canonicalPath)) continue;
			seen.add(canonicalPath);
			merged.push(resolved);
		}

		return merged;
	}

	private resolveResourcePath(p: string): string {
		return isSyntheticPath(p) ? p : resolvePath(p, this.cwd, { trim: true });
	}

	private dedupePrompts(prompts: PromptTemplate[]): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] } {
		const seen = new Map<string, PromptTemplate>();
		const diagnostics: ResourceDiagnostic[] = [];

		for (const prompt of prompts) {
			const existing = seen.get(prompt.name);
			if (existing) {
				diagnostics.push({
					type: "collision",
					message: `name "/${prompt.name}" collision`,
					path: prompt.filePath,
					collision: {
						resourceType: "prompt",
						name: prompt.name,
						winnerPath: existing.filePath,
						loserPath: prompt.filePath,
					},
				});
			} else {
				seen.set(prompt.name, prompt);
			}
		}

		return { prompts: Array.from(seen.values()), diagnostics };
	}

	private discoverSystemPromptFile(): string | undefined {
		const projectPath = join(this.cwd, CONFIG_DIR_NAME, "SYSTEM.md");
		if (this.settingsManager.isProjectTrusted() && existsSync(projectPath)) {
			return projectPath;
		}

		const globalPath = join(this.agentDir, "SYSTEM.md");
		if (existsSync(globalPath)) {
			return globalPath;
		}

		return undefined;
	}

	/**
	 * Resolve `--preset`: an existing path wins, otherwise the value is a name
	 * looked up under `presets/` in the project, then the agent directory.
	 */
	private resolvePresetSource(): string | undefined {
		if (!this.presetSource) {
			return this.discoverPresetFile();
		}

		if (existsSync(this.presetSource)) {
			return this.presetSource;
		}

		const name = this.presetSource.endsWith(".md") ? this.presetSource : `${this.presetSource}.md`;
		const candidates = [join(this.cwd, CONFIG_DIR_NAME, "presets", name), join(this.agentDir, "presets", name)];
		for (const candidate of candidates) {
			if (existsSync(candidate)) return candidate;
		}

		// A preset name is not prompt text: falling back to it would inject the
		// literal name into the prompt, so report and skip instead.
		console.error(
			chalk.yellow(`Warning: preset "${this.presetSource}" matched no file; tried ${candidates.join(", ")}`),
		);
		return undefined;
	}

	private discoverPresetFile(): string | undefined {
		const projectPath = join(this.cwd, CONFIG_DIR_NAME, "PRESET_PROMPTS.md");
		if (this.settingsManager.isProjectTrusted() && existsSync(projectPath)) {
			return projectPath;
		}

		const globalPath = join(this.agentDir, "PRESET_PROMPTS.md");
		if (existsSync(globalPath)) {
			return globalPath;
		}

		return undefined;
	}

	private discoverAppendSystemPromptFile(): string | undefined {
		const projectPath = join(this.cwd, CONFIG_DIR_NAME, "APPEND_SYSTEM.md");
		if (this.settingsManager.isProjectTrusted() && existsSync(projectPath)) {
			return projectPath;
		}

		const globalPath = join(this.agentDir, "APPEND_SYSTEM.md");
		if (existsSync(globalPath)) {
			return globalPath;
		}

		return undefined;
	}

	private detectModuleConflicts(extensions: RegisteredModule[]): Array<{ path: string; message: string }> {
		const conflicts: Array<{ path: string; message: string }> = [];

		// Track which extension registered each tool and flag
		const toolOwners = new Map<string, string>();
		const flagOwners = new Map<string, string>();

		for (const ext of extensions) {
			// Check tools
			for (const toolName of ext.tools.keys()) {
				const existingOwner = toolOwners.get(toolName);
				if (existingOwner && existingOwner !== ext.name) {
					conflicts.push({
						path: ext.name,
						message: `Tool "${toolName}" conflicts with ${existingOwner}`,
					});
				} else {
					toolOwners.set(toolName, ext.name);
				}
			}

			// Check flags
			for (const flagName of ext.flags.keys()) {
				const existingOwner = flagOwners.get(flagName);
				if (existingOwner && existingOwner !== ext.name) {
					conflicts.push({
						path: ext.name,
						message: `Flag "--${flagName}" conflicts with ${existingOwner}`,
					});
				} else {
					flagOwners.set(flagName, ext.name);
				}
			}
		}

		return conflicts;
	}
}

export type { DefaultResourceLoaderOptions, ResourceExtensionPaths, ResourceLoaderReloadOptions };
// Package-internal: `DefaultResourceLoader` is what the session constructs and `ResourceLoader` is
// the interface a module sees. The `AGENTS.md` walk and the option bags its constructor and
// `reload` take are how that loader is wired, not what a caller names.
export { loadProjectContextFiles };
