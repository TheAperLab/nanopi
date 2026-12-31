/**
 * Main entry point for the coding agent CLI.
 *
 * This file handles CLI argument parsing and translates them into
 * createAgentSession() options. The SDK does the heavy lifting.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type ImageContent, modelsAreEqual } from "@nanopi/pi-ai";
import { devinProvider } from "@nanopi/pi-ai/providers/devin";
import { setCapabilityOverrides } from "@nanopi/pi-tui";
import chalk from "chalk";
import { isBuildComponentEnabled } from "./build-components.ts";
import { type Args, normalizeSessionName, type OutputMode, parseArgs, printHelp } from "./cli/args.ts";
import {
	type AuthCheckResult,
	checkProviderAuth,
	createAuthCheckModelRuntime,
	getProviderCredential,
} from "./cli/auth-check.ts";
import {
	type AuthCommand,
	AuthCommandError,
	getAuthCommandName,
	getAuthCommandUsage,
	isAuthCommandHelp,
	parseAuthCommand,
	printAuthCommandHelp,
	validateAuthCommandArgs,
} from "./cli/auth-command.ts";
import { runAuthLogin } from "./cli/auth-login.ts";
import { runCloudCommand } from "./cli/cloud-command.ts";
import { resolveCredentialForPrint } from "./cli/credential-print.ts";
import { processFileArguments } from "./cli/file-processor.ts";
import { buildInitialMessage } from "./cli/initial-message.ts";
import { listModels } from "./cli/list-models.ts";
import {
	isMcpCommandHelp,
	McpCommandError,
	parseMcpCommand,
	printMcpCommandHelp,
	runMcpCommand,
} from "./cli/mcp-command.ts";
import { MCP_ONLY_SYSTEM_PROMPT } from "./cli/mcp-only-prompt.ts";
import { createProjectTrustContext } from "./cli/project-trust.ts";
import { selectSession } from "./cli/session-picker.ts";
import { showStartupSelector } from "./cli/startup-ui.ts";
import type { RemoteHost } from "./cloud/remote-host/host.ts";
import { APP_NAME, ENV_SESSION_DIR, expandTildePath, getAgentDir } from "./config.ts";
import { type CreateAgentSessionRuntimeFactory, createAgentSessionRuntime } from "./core/agent-session-runtime.ts";
import {
	type AgentSessionRuntimeDiagnostic,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./core/agent-session-services.ts";
import { formatNoModelsAvailableMessage } from "./core/auth-guidance.ts";
import { AuthStorage, ReadOnlyAuthStorage } from "./core/auth-storage.ts";
import { BUILD_VERSION } from "./core/build-version.ts";
import { exportFromFile } from "./core/export-html/index.ts";
import { exportSessionToMarkdown } from "./core/export-markdown/index.ts";
import { applyHttpProxySettings, configureHttpDispatcher } from "./core/http-dispatcher.ts";
import { formatMemorySample, sampleMemory } from "./core/memory-usage.ts";
import { resolveCliModel, resolveModelScope, type ScopedModel } from "./core/model-resolver.ts";
import { ModelRuntime } from "./core/model-runtime.ts";
import type { SessionModule } from "./core/modules/types.ts";
import { restoreStdout, takeOverStdout } from "./core/output-guard.ts";
import { type AppMode, resolveProjectTrusted } from "./core/project-trust.ts";
import type { CreateAgentSessionOptions } from "./core/sdk.ts";
import {
	formatMissingSessionCwdPrompt,
	getMissingSessionCwdIssue,
	type MissingSessionCwdChoice,
	MissingSessionCwdError,
	type SessionCwdIssue,
} from "./core/session-cwd.ts";
import { exportSessionToJsonl } from "./core/session-export.ts";
import {
	formatNotIncludedMessage,
	isExportFormatEnabled,
	parseExportFormat,
	pdfExportHint,
	type SessionExportFormat,
} from "./core/session-export-formats.ts";
import { assertValidSessionId, SessionManager } from "./core/session-manager.ts";
import { collectSettingsDiagnostics, deduplicateDiagnostics } from "./core/settings-diagnostics.ts";
import { SettingsManager } from "./core/settings-manager.ts";
import { printTimings, resetTimings, time } from "./core/timings.ts";
import { hasTrustRequiringProjectResources, isMcpModuleConfigured, ProjectTrustStore } from "./core/trust-manager.ts";
import { runMigrations, showDeprecationWarnings } from "./migrations.ts";
import {
	DEFAULT_WEBUI_PORT,
	InteractiveMode,
	parseTokenTtl,
	parseWebuiPort,
	runPrintMode,
	runRpcMode,
	runWebuiMode,
} from "./modes/index.ts";
import { initTheme } from "./modes/interactive/theme/theme.ts";
import { enabledModules } from "./modules/index.ts";
import { isLocalPath, normalizePath, resolvePath } from "./utils/paths.ts";

const MODULE_LOAD_FAILURE_HINT =
	"Hint: a built-in module failed to initialize; this is a bug in the module, not in your configuration.";

/**
 * Format of a `--export` run. The output path decides when it names one of the
 * export extensions; HTML is the historical default, so a path with any other
 * extension or no extension at all still produces the HTML document.
 */
function resolveExportFormat(outputPath: string | undefined): SessionExportFormat {
	const extension = outputPath ? /\.[^./]+$/.exec(outputPath)?.[0]?.slice(1) : undefined;
	const parsed = extension ? parseExportFormat(extension) : undefined;
	if (parsed === "pdf") throw new Error(pdfExportHint());
	return parsed ?? "html";
}

/** The path an export writes to when the caller named none. */
function defaultExportPath(inputPath: string, format: SessionExportFormat): string | undefined {
	if (format !== "md") return undefined;
	const basename = inputPath.replace(/\.[^./\\]+$/, "").replace(/^.*[\\/]/, "");
	return `${basename}.md`;
}

/**
 * Write a session file in the requested format. HTML is rendered from the
 * templates by exportFromFile; Markdown and JSONL are rendered in Node, so they
 * open the session through SessionManager instead.
 */
async function exportSessionFile(
	inputPath: string,
	format: SessionExportFormat,
	outputPath: string | undefined,
): Promise<string> {
	if (format === "html") return await exportFromFile(inputPath, outputPath);
	const resolvedInputPath = resolvePath(inputPath);
	if (!existsSync(resolvedInputPath)) {
		throw new Error(`File not found: ${resolvedInputPath}`);
	}
	// The JSONL export writes the branch back out, so `--export in.jsonl out.jsonl`
	// produces the file the caller named instead of echoing the input path back.
	// It always names one: a derived path would be the input session file itself.
	if (format === "jsonl") {
		if (outputPath === undefined) {
			throw new Error(
				`JSONL export needs an output path: \`--export ${inputPath} <output>.jsonl\` writes a copy and leaves the input session alone`,
			);
		}
		return exportSessionToJsonl(SessionManager.open(resolvedInputPath), outputPath);
	}
	const target = outputPath ?? defaultExportPath(resolvedInputPath, format);
	return exportSessionToMarkdown(SessionManager.open(resolvedInputPath), { outputPath: target });
}

/**
 * Read all content from piped stdin.
 * Returns undefined if stdin is a TTY (interactive terminal).
 */
async function readPipedStdin(): Promise<string | undefined> {
	// If stdin is a TTY, we're running interactively - don't read stdin
	if (process.stdin.isTTY) {
		return undefined;
	}

	return new Promise((resolve) => {
		let data = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			data += chunk;
		});
		process.stdin.on("end", () => {
			resolve(data.trim() || undefined);
		});
		process.stdin.resume();
	});
}

function reportDiagnostics(diagnostics: readonly AgentSessionRuntimeDiagnostic[]): void {
	for (const diagnostic of diagnostics) {
		const color = diagnostic.type === "error" ? chalk.red : diagnostic.type === "warning" ? chalk.yellow : chalk.dim;
		const prefix = diagnostic.type === "error" ? "Error: " : diagnostic.type === "warning" ? "Warning: " : "";
		console.error(color(`${prefix}${diagnostic.message}`));
	}
}

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function resolveAppMode(parsed: Args, stdinIsTTY: boolean, stdoutIsTTY: boolean): AppMode {
	if (parsed.output === "rpc") {
		return "rpc";
	}
	if (parsed.output === "json") {
		return "json";
	}
	if (parsed.print || !stdinIsTTY || !stdoutIsTTY) {
		return "print";
	}
	return "interactive";
}

function toPrintOutputMode(appMode: AppMode): Exclude<OutputMode, "rpc"> {
	return appMode === "json" ? "json" : "text";
}

function isPlainRuntimeMetadataCommand(parsed: Args): boolean {
	return !parsed.print && parsed.output === undefined && (parsed.help === true || parsed.listModels !== undefined);
}

async function runAuthCommand(args: string[]): Promise<boolean> {
	if (isAuthCommandHelp(args)) {
		printAuthCommandHelp();
		return true;
	}

	let command: AuthCommand | undefined;
	try {
		command = parseAuthCommand(args);
	} catch (error) {
		const message = error instanceof AuthCommandError ? error.message : "Failed to parse auth command";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = 1;
		return true;
	}
	if (!command) return false;

	try {
		const parsed = parseArgs(command.args);
		// `--no-browser` is consumed by parseAuthCommand; parseArgs only sees a flag it does not know.
		parsed.unknownFlags.delete("no-browser");
		if (parsed.unknownFlags.size > 0) {
			const option = parsed.unknownFlags.keys().next().value;
			console.error(chalk.red(`Unknown option --${option} for "${getAuthCommandName(command.kind)}".`));
			console.error(chalk.dim(`Use "${APP_NAME} --help" or "${getAuthCommandUsage(command.kind)}".`));
			process.exitCode = 1;
			return true;
		}
		if (parsed.diagnostics.length > 0) {
			throw new AuthCommandError(parsed.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
		}
		if (command.kind === "login") {
			if (command.cloud) {
				if (!isBuildComponentEnabled("cloud")) {
					throw new AuthCommandError(
						'Cloud sign-in is not included in this build (buildconfig.json component "cloud" is disabled).',
					);
				}
				const { provider } = validateAuthCommandArgs(parsed, command.kind);
				if (provider !== "openai" && provider !== "devin")
					throw new AuthCommandError("Cloud sign-in requires --provider openai or devin.");
				if (parsed.offline || isTruthyEnvFlag(process.env.NANOPI_OFFLINE))
					throw new AuthCommandError("Cloud sign-in requires network access.");
				parsed.provider = provider === "openai" ? "openai-codex" : provider;
			}
			// Sign-in waits for a human: no timeout, and the credential store is the one
			// the TUI writes, so the session started afterwards already sees the login.
			const signal = new AbortController().signal;
			const modelRuntime = await ModelRuntime.create({
				credentials: AuthStorage.create(),
				allowModelNetwork: false,
			});
			if (command.cloud && parsed.provider === "devin") modelRuntime.registerNativeProvider(devinProvider());
			const { name } = await runAuthLogin(parsed, modelRuntime, {
				signal,
				openBrowser: !command.noBrowser,
				getDeviceId: () => SettingsManager.create(process.cwd(), getAgentDir()).getOrCreateDeviceId(),
			});
			console.error(chalk.green(`Logged in to ${name}.`));
			return true;
		}
		if (command.kind !== "check") {
			const signal = AbortSignal.timeout(15_000);
			const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false, signal });
			const credential = await resolveCredentialForPrint(
				parsed,
				modelRuntime,
				command.kind,
				command.minExpiryMs,
				signal,
			);
			process.stdout.write(`${credential}\n`);
			return true;
		}

		const requestedAuth = validateAuthCommandArgs(parsed, command.kind);
		let result: AuthCheckResult;
		let credential: string | undefined;
		try {
			const credentials = command.noRefresh ? new ReadOnlyAuthStorage() : AuthStorage.create();
			const modelRuntime = await createAuthCheckModelRuntime(credentials);
			result = await checkProviderAuth(parsed, modelRuntime, { refresh: !command.noRefresh });
			if (command.credentials && result.status === "ready") {
				credential = await getProviderCredential(result.provider, modelRuntime, credentials, {
					refresh: !command.noRefresh,
				});
				if (!credential) {
					result = { status: "not_ready", provider: result.provider, reason: "credential_not_available" };
				}
			}
		} catch {
			result = {
				status: "invalid",
				provider: requestedAuth.provider ?? requestedAuth.model!,
				reason: "invalid_state",
			};
		}
		const output = command.json
			? JSON.stringify({ ...result, ...(credential ? { credentials: credential } : {}) })
			: (credential ?? result.status);
		process.stdout.write(`${output}\n`);
		process.exitCode = result.status === "ready" ? 0 : result.status === "not_ready" ? 1 : 2;
	} catch (error) {
		const message = error instanceof AuthCommandError ? error.message : "Failed to resolve credential";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = command.kind === "check" ? 2 : 1;
	}
	return true;
}

/**
 * `nanopi mcp …` runs before any session exists: it edits the config files
 * mcp-lite reads and exits, so a container can add a server without a model,
 * a credential, or a TTY.
 */
function runMcpCommandLine(args: string[]): boolean {
	if (isMcpCommandHelp(args)) {
		printMcpCommandHelp();
		return true;
	}
	let command: ReturnType<typeof parseMcpCommand>;
	try {
		command = parseMcpCommand(args);
	} catch (error) {
		const message = error instanceof McpCommandError ? error.message : "Failed to parse mcp command";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = 1;
		return true;
	}
	if (!command) return false;
	try {
		process.exitCode = runMcpCommand(command, { cwd: process.cwd() });
	} catch (error) {
		// `McpConfigError` is the write layer refusing (bad JSON, name clash): the
		// message already names the file and the flag that resolves it.
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = 1;
	}
	return true;
}

async function prepareInitialMessage(
	parsed: Args,
	stdinContent?: string,
): Promise<{
	initialMessage?: string;
	initialImages?: ImageContent[];
}> {
	if (parsed.fileArgs.length === 0) {
		return buildInitialMessage({ parsed, stdinContent });
	}

	// AgentSession resizes these after extension hooks select the request model.
	const { text, images } = await processFileArguments(parsed.fileArgs, { autoResizeImages: false });
	return buildInitialMessage({
		parsed,
		fileText: text,
		fileImages: images,
		stdinContent,
	});
}

/** Result from resolving a session argument */
type ResolvedSession =
	| { type: "path"; path: string } // Direct file path
	| { type: "local"; path: string } // Found in current project
	| { type: "global"; path: string; cwd: string } // Found in different project
	| { type: "not_found"; arg: string }; // Not found anywhere

/**
 * Resolve a session argument to a file path.
 * If it looks like a path, use as-is. Otherwise try to match as session ID prefix.
 */
function findLocalSessionByExactId(
	sessionId: string,
	cwd: string,
	sessionDir?: string,
): { type: "local"; path: string } | undefined {
	const path = SessionManager.findById(cwd, sessionId, sessionDir);
	return path ? { type: "local", path } : undefined;
}

async function resolveSessionPath(sessionArg: string, cwd: string, sessionDir?: string): Promise<ResolvedSession> {
	// If it looks like a file path, resolve it before handing it to the session manager.
	if (sessionArg.includes("/") || sessionArg.includes("\\") || sessionArg.endsWith(".jsonl")) {
		return { type: "path", path: resolvePath(sessionArg, cwd) };
	}

	// Exact IDs only require reading session headers. Fall back to the full
	// metadata listing for prefix matches.
	const exactLocalMatch = findLocalSessionByExactId(sessionArg, cwd, sessionDir);
	if (exactLocalMatch) {
		return exactLocalMatch;
	}

	const localSessions = await SessionManager.list(cwd, sessionDir);
	const localMatch = localSessions.find((s) => s.id.startsWith(sessionArg));

	if (localMatch) {
		return { type: "local", path: localMatch.path };
	}

	// Try global search across all projects
	const allSessions = await SessionManager.listAll(sessionDir);
	const globalMatch =
		allSessions.find((s) => s.id === sessionArg) ?? allSessions.find((s) => s.id.startsWith(sessionArg));

	if (globalMatch) {
		return { type: "global", path: globalMatch.path, cwd: globalMatch.cwd };
	}

	// Not found anywhere
	return { type: "not_found", arg: sessionArg };
}

/** Prompt user for yes/no confirmation */
async function promptConfirm(message: string): Promise<boolean> {
	return new Promise((resolve) => {
		const rl = createInterface({
			input: process.stdin,
			output: process.stdout,
		});
		rl.question(`${message} [y/N] `, (answer) => {
			rl.close();
			resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
		});
	});
}

function validateForkFlags(parsed: Args): void {
	if (!parsed.fork) return;

	const conflictingFlags = [
		parsed.session ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --fork cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}
}

function validateSessionIdFlags(parsed: Args): void {
	if (parsed.sessionId === undefined) return;

	const conflictingFlags = [
		parsed.session ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --session-id cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}

	try {
		assertValidSessionId(parsed.sessionId);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

function openSessionOrExit(path: string, sessionDir?: string, cwd?: string): SessionManager {
	try {
		return SessionManager.open(path, sessionDir, cwd);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

function forkSessionOrExit(sourcePath: string, cwd: string, sessionDir?: string, sessionId?: string): SessionManager {
	try {
		return SessionManager.forkFrom(sourcePath, cwd, sessionDir, { id: sessionId });
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

/**
 * Copy a session whose stored cwd is gone into the current directory as a new
 * session, so the next resume finds a live cwd and does not ask again. A failed
 * copy surfaces as the original error rather than a half-written session.
 */
function forkIntoCurrentCwd(sourcePath: string, cwd: string, sessionDir: string | undefined): SessionManager {
	return SessionManager.forkFrom(sourcePath, cwd, sessionDir);
}

async function createSessionManager(
	parsed: Args,
	cwd: string,
	sessionDir: string | undefined,
	settingsManager: SettingsManager,
	remoteWorkspace = false,
): Promise<SessionManager> {
	if (parsed.noSession || parsed.help || parsed.listModels !== undefined) {
		return SessionManager.inMemory(cwd, parsed.sessionId !== undefined ? { id: parsed.sessionId } : undefined);
	}

	if (parsed.fork) {
		if (parsed.sessionId) {
			const existingTarget = findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir);
			if (existingTarget) {
				console.error(chalk.red(`Session already exists with id '${parsed.sessionId}'`));
				process.exit(1);
			}
		}

		const resolved = await resolveSessionPath(parsed.fork, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
			case "global":
				return forkSessionOrExit(resolved.path, cwd, sessionDir, parsed.sessionId);

			case "not_found":
				console.error(chalk.red(`No session found matching '${resolved.arg}'`));
				process.exit(1);
		}
	}

	if (parsed.session) {
		if (remoteWorkspace) {
			const id = parsed.session;
			const sessions = await SessionManager.listAll(sessionDir);
			const session = sessions.find((item) => item.id === id) ?? sessions.find((item) => item.id.startsWith(id));
			if (session) return openSessionOrExit(session.path, sessionDir, cwd);
			console.error(chalk.red(`No session found matching '${id}' in this SSH workspace.`));
			process.exit(1);
		}
		const resolved = await resolveSessionPath(parsed.session, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
				return openSessionOrExit(resolved.path, sessionDir);

			case "global": {
				console.log(chalk.yellow(`Session found in different project: ${resolved.cwd}`));
				const shouldFork = await promptConfirm("Fork this session into current directory?");
				if (!shouldFork) {
					console.log(chalk.dim("Aborted."));
					process.exit(0);
				}
				return forkSessionOrExit(resolved.path, cwd, sessionDir);
			}

			case "not_found":
				console.error(chalk.red(`No session found matching '${resolved.arg}'`));
				process.exit(1);
		}
	}

	if (parsed.resume) {
		const selectedPath = await selectSession(
			(onProgress, signal) => SessionManager.list(cwd, sessionDir, onProgress, signal),
			(onProgress, signal) => SessionManager.listAll(sessionDir, onProgress, signal),
			settingsManager,
		);
		if (!selectedPath) {
			console.log(chalk.dim("No session selected"));
			process.exit(0);
		}
		return SessionManager.open(selectedPath, sessionDir);
	}

	if (parsed.continue) {
		return SessionManager.continueRecent(cwd, sessionDir);
	}

	if (parsed.sessionId) {
		const existingSession = findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir);
		if (existingSession) {
			return SessionManager.open(existingSession.path, sessionDir);
		}
		console.error(
			chalk.yellow(
				`Warning: No project session found with id '${parsed.sessionId}'; creating a new session with that id.`,
			),
		);
	}

	return SessionManager.create(cwd, sessionDir, { id: parsed.sessionId });
}

function buildSessionOptions(
	parsed: Args,
	scopedModels: ScopedModel[],
	hasExistingSession: boolean,
	modelRuntime: ModelRuntime,
	settingsManager: SettingsManager,
): {
	options: CreateAgentSessionOptions;
	cliThinkingFromModel: boolean;
	diagnostics: AgentSessionRuntimeDiagnostic[];
} {
	const options: CreateAgentSessionOptions = {};
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	let cliThinkingFromModel = false;

	// Model from CLI
	// - supports --provider <name> --model <pattern>
	// - supports --model <provider>/<pattern>
	if (parsed.provider && !parsed.model) {
		diagnostics.push({
			type: "error",
			message: `--provider requires --model (for example: --provider ${parsed.provider} --model <pattern>)`,
		});
	}
	if (parsed.model) {
		const resolved = resolveCliModel({
			cliProvider: parsed.provider,
			cliModel: parsed.model,
			cliThinking: parsed.thinking,
			modelRuntime,
		});
		if (resolved.warning) {
			diagnostics.push({ type: "warning", message: resolved.warning });
		}
		if (resolved.error) {
			diagnostics.push({ type: "error", message: resolved.error });
		}
		if (resolved.model) {
			options.model = resolved.model;
			// Allow "--model <pattern>:<thinking>" as a shorthand.
			// Explicit --thinking still takes precedence (applied later).
			if (!parsed.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
				cliThinkingFromModel = true;
			}
		}
	}

	if (!options.model && scopedModels.length > 0 && !hasExistingSession) {
		// Check if saved default is in scoped models - use it if so, otherwise first scoped model
		const savedProvider = settingsManager.getDefaultProvider();
		const savedModelId = settingsManager.getDefaultModel();
		const savedModel = savedProvider && savedModelId ? modelRuntime.getModel(savedProvider, savedModelId) : undefined;
		const savedInScope = savedModel ? scopedModels.find((sm) => modelsAreEqual(sm.model, savedModel)) : undefined;

		if (savedInScope) {
			options.model = savedInScope.model;
			// Use thinking level from scoped model config if explicitly set
			if (!parsed.thinking && savedInScope.thinkingLevel) {
				options.thinkingLevel = savedInScope.thinkingLevel;
			}
		} else {
			options.model = scopedModels[0].model;
			// Use thinking level from first scoped model if explicitly set
			if (!parsed.thinking && scopedModels[0].thinkingLevel) {
				options.thinkingLevel = scopedModels[0].thinkingLevel;
			}
		}
	}

	// Thinking level from CLI (takes precedence over scoped model thinking levels set above)
	if (parsed.thinking) {
		options.thinkingLevel = parsed.thinking;
	}

	// Scoped models for Ctrl+P cycling
	// Keep thinking level undefined when not explicitly set in the model pattern.
	// Undefined means "inherit current session thinking level" during cycling.
	if (scopedModels.length > 0) {
		options.scopedModels = scopedModels.map((sm) => ({
			model: sm.model,
			thinkingLevel: sm.thinkingLevel,
		}));
	}

	// API key from CLI - set as a non-persistent runtime override
	// (handled by caller before createAgentSession)

	// Tools
	if (parsed.noTools) {
		options.noTools = "all";
	} else if (parsed.noBuiltinTools) {
		options.noTools = "builtin";
	}
	if (parsed.tools) {
		options.tools = [...parsed.tools];
	}
	if (parsed.excludeTools) {
		options.excludeTools = [...parsed.excludeTools];
	}

	return { options, cliThinkingFromModel, diagnostics };
}

function resolveCliPaths(cwd: string, paths: string[] | undefined): string[] | undefined {
	return paths?.map((value) => (isLocalPath(value) ? resolvePath(value, cwd) : value));
}

async function promptForMissingSessionCwd(
	issue: SessionCwdIssue,
	settingsManager: SettingsManager,
): Promise<MissingSessionCwdChoice> {
	const choice = await showStartupSelector<MissingSessionCwdChoice>(
		settingsManager,
		formatMissingSessionCwdPrompt(issue),
		[
			{ label: "Continue", value: "continue" },
			{ label: "Fork", value: "fork" },
			{ label: "Cancel", value: "cancel" },
		],
	);
	return choice ?? "cancel";
}

interface MainOptions {
	/** Extra programmatic modules to load in addition to the built-ins. */
	modules?: SessionModule[];
	remoteHost?: RemoteHost;
}

const remoteWorkspaceModules = new Set([
	"extra",
	"ask-lite",
	"batch",
	"builtin-commands",
	"context-ledger",
	"compaction",
	"mcp-lite",
	"pi-btw",
	"pi-image",
	"pi-lsp-mini",
	"pi-ui",
	"quota-guard",
	"todo-lite",
	"tool-result-store",
	"tool-search",
	"websearch",
]);

/**
 * Parse `--modules a,b` without going through `parseArgs`, which runs later and
 * would need the module list already resolved. Names that match no built-in are
 * dropped: a child pinned to `--modules` sees the same build it was launched
 * from, so a stale name means the child is newer than its launcher, not a
 * configuration error worth failing the run over.
 */
function parseModulesFlag(args: readonly string[]): Set<string> | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		const inline = arg.startsWith("--modules=") ? arg.slice("--modules=".length) : undefined;
		const value = inline ?? (arg === "--modules" ? args[i + 1] : undefined);
		if (value === undefined) continue;
		return new Set(
			value
				.split(",")
				.map((name) => name.trim())
				.filter((name) => name.length > 0),
		);
	}
	return undefined;
}

export async function main(args: string[], options?: MainOptions) {
	if (args[0] === "cloud") {
		if (!isBuildComponentEnabled("cloud")) {
			console.error(
				chalk.red(
					'Error: the cloud chat is not included in this build (buildconfig.json component "cloud" is disabled)',
				),
			);
			process.exit(1);
		}
		await runCloudCommand(
			args.slice(1),
			isTruthyEnvFlag(process.env.NANOPI_OFFLINE),
			undefined,
			(remoteHost, resume) => main(resume ? ["--session", resume] : [], { ...options, remoteHost }),
		);
		return;
	}
	resetTimings();
	const requestedModules = parseModulesFlag(args);
	// A flavor can leave out built-in modules; `--modules` narrows that set, it
	// cannot add one the build does not carry.
	const builtinModules = requestedModules
		? enabledModules().filter((module) => requestedModules.has(module.name))
		: enabledModules();
	const remoteHost = options?.remoteHost;
	const modules = [
		...builtinModules.filter((module) => !remoteHost || remoteWorkspaceModules.has(module.name)),
		...(options?.modules ?? []),
	];
	const offlineMode = args.includes("--offline") || isTruthyEnvFlag(process.env.NANOPI_OFFLINE);
	if (offlineMode) {
		process.env.NANOPI_OFFLINE = "1";
		process.env.NANOPI_SKIP_VERSION_CHECK = "1";
	}

	if (await runAuthCommand(args)) {
		return;
	}
	if (runMcpCommandLine(args)) {
		return;
	}

	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const bootstrapSettingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	applyHttpProxySettings(bootstrapSettingsManager.getGlobalSettings().httpProxy);
	configureHttpDispatcher();

	// WebUI subcommand: `nanopi webui [-p <port>]` serves the browser UI.
	let webuiRequested = false;
	let webuiPort = DEFAULT_WEBUI_PORT;
	let webuiTokenTtlMs: number | undefined;
	if (args[0] === "webui") {
		if (!isBuildComponentEnabled("webui")) {
			console.error(
				chalk.red(
					'Error: the webui is not included in this build (buildconfig.json component "webui" is disabled)',
				),
			);
			process.exit(1);
		}
		webuiRequested = true;
		const rest: string[] = [];
		for (let i = 1; i < args.length; i++) {
			const arg = args[i];
			if (arg === "--help" || arg === "-h") {
				console.log(`Start the nanopi browser UI on a loopback port.`);
				console.log(``);
				console.log(`Usage: ${APP_NAME} webui [-p <port>] [--token-ttl <duration>]`);
				console.log(``);
				console.log(
					`  -p, --port <port>   Port to listen on, 0 for an OS-assigned port (default ${DEFAULT_WEBUI_PORT})`,
				);
				console.log(`  --token-ttl <dur>   Expire the launch URL token after 30s/5m/2h/1d (default: never)`);
				process.exit(0);
			}
			let portValue: string | undefined;
			if (arg === "-p" || arg === "--port") {
				portValue = args[++i];
			} else if (arg.startsWith("--port=")) {
				portValue = arg.slice("--port=".length);
			} else if (arg.startsWith("-p=")) {
				portValue = arg.slice("-p=".length);
			} else if (arg === "--token-ttl") {
				const ttlValue = args[++i];
				webuiTokenTtlMs = parseTokenTtl(ttlValue);
				if (webuiTokenTtlMs === undefined) {
					console.error(chalk.red(`Invalid webui token TTL: ${ttlValue}`));
					process.exit(1);
				}
			} else if (arg.startsWith("--token-ttl=")) {
				const ttlValue = arg.slice("--token-ttl=".length);
				webuiTokenTtlMs = parseTokenTtl(ttlValue);
				if (webuiTokenTtlMs === undefined) {
					console.error(chalk.red(`Invalid webui token TTL: ${ttlValue}`));
					process.exit(1);
				}
			} else {
				rest.push(arg);
			}
			if (portValue !== undefined) {
				const port = parseWebuiPort(portValue);
				if (port === undefined) {
					console.error(chalk.red(`Invalid webui port: ${portValue}`));
					process.exit(1);
				}
				webuiPort = port;
			}
		}
		args = rest;
	}

	const parsed = parseArgs(args);
	if (parsed.diagnostics.length > 0) {
		for (const d of parsed.diagnostics) {
			const color = d.type === "error" ? chalk.red : chalk.yellow;
			console.error(color(`${d.type === "error" ? "Error" : "Warning"}: ${d.message}`));
		}
		if (parsed.diagnostics.some((d) => d.type === "error")) {
			process.exit(1);
		}
	}
	time("parseArgs");

	if (parsed.version) {
		console.log(BUILD_VERSION);
		process.exit(0);
	}

	if (parsed.export) {
		// The export renderer derives its CSS variables from the active theme, so
		// the theme has to exist before the first `getResolvedThemeColors()` call.
		initTheme();
		let result: string;
		try {
			const outputPath = parsed.messages.length > 0 ? parsed.messages[0] : undefined;
			// An explicit `--export-format` may name a format this build has no
			// writer for, so it is checked before the path-derived one.
			const format = parsed.exportFormat ?? resolveExportFormat(outputPath);
			if (!isExportFormatEnabled(format)) {
				throw new Error(formatNotIncludedMessage(format));
			}
			result = await exportSessionFile(parsed.export, format, outputPath);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : "Failed to export session";
			console.error(chalk.red(`Error: ${message}`));
			process.exit(1);
		}
		console.log(`Exported to: ${result}`);
		process.exit(0);
	}

	let appMode = resolveAppMode(parsed, process.stdin.isTTY, process.stdout.isTTY);
	if (webuiRequested) {
		appMode = "webui";
	}
	const shouldTakeOverStdout = appMode !== "interactive" && !isPlainRuntimeMetadataCommand(parsed);
	if (shouldTakeOverStdout) {
		takeOverStdout();
	}

	if (parsed.output === "rpc" && parsed.fileArgs.length > 0) {
		console.error(chalk.red("Error: @file arguments are not supported in RPC mode"));
		process.exit(1);
	}

	validateForkFlags(parsed);
	validateSessionIdFlags(parsed);

	// Run migrations (pass cwd for project-local migrations)
	const { migratedAuthProviders: migratedProviders, deprecationWarnings } = runMigrations(cwd);
	time("runMigrations");

	const startupSettingsManager = SettingsManager.create(cwd, agentDir);
	const startupSettingsDiagnostics = collectSettingsDiagnostics(startupSettingsManager);

	// Decide the final runtime cwd before creating cwd-bound runtime services.
	// --session and --resume may select a session from another project, so project-local
	// settings, resources, provider registrations, and models must be resolved only after
	// the target session cwd is known. The startup-cwd settings manager is used only for
	// sessionDir lookup during session selection.
	const envSessionDir = process.env[ENV_SESSION_DIR];
	const sessionDir =
		(remoteHost ? join(agentDir, "remote-sessions", remoteHost.workspaceId) : undefined) ??
		(parsed.sessionDir ? normalizePath(parsed.sessionDir) : undefined) ??
		(envSessionDir ? expandTildePath(envSessionDir) : undefined) ??
		startupSettingsManager.getSessionDir();
	let sessionManager = await createSessionManager(parsed, cwd, sessionDir, startupSettingsManager, !!remoteHost);
	const missingSessionCwdIssue = getMissingSessionCwdIssue(sessionManager, cwd);
	if (missingSessionCwdIssue) {
		if (appMode === "interactive") {
			const choice = await promptForMissingSessionCwd(missingSessionCwdIssue, startupSettingsManager);
			if (choice === "cancel") {
				process.exit(0);
			}
			const resumePath = missingSessionCwdIssue.sessionFile!;
			sessionManager =
				choice === "fork"
					? forkIntoCurrentCwd(resumePath, cwd, sessionDir)
					: SessionManager.open(resumePath, sessionDir, cwd);
		} else {
			console.error(chalk.red(new MissingSessionCwdError(missingSessionCwdIssue).message));
			process.exit(1);
		}
	}
	if (parsed.name !== undefined) {
		const name = normalizeSessionName(parsed.name);
		if (name === undefined) {
			console.error(chalk.red("Error: --name requires a non-empty value"));
			process.exit(1);
		}
		sessionManager.appendSessionInfo(name);
	}
	time("createSessionManager");

	const trustStore = new ProjectTrustStore(agentDir);
	const sessionCwd = sessionManager.getCwd();
	const mcpEnabledAtStartup = isMcpModuleConfigured({ modules }, startupSettingsManager.getGlobalSettings());
	// Only an explicit saved rejection can suppress implicit trust on reload; an auto-trusted
	// session looks exactly like a never-decided one to the trust store.
	const savedReloadTrustDecision = trustStore.get(sessionCwd);
	const autoTrustOnReloadCwd =
		parsed.projectTrustOverride === undefined &&
		!hasTrustRequiringProjectResources(sessionCwd, agentDir, mcpEnabledAtStartup) &&
		savedReloadTrustDecision !== false
			? sessionCwd
			: undefined;
	const trustPromptMode: AppMode = parsed.help || parsed.listModels !== undefined ? "print" : appMode;
	const projectTrustByCwd = new Map<string, boolean>();

	const resolvedSkillPaths = resolveCliPaths(cwd, parsed.skills);
	const resolvedPromptTemplatePaths = resolveCliPaths(cwd, parsed.promptTemplates);
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({
		cwd,
		agentDir,
		sessionManager,
		sessionStartEvent,
		projectTrustContext,
	}) => {
		const isInitialRuntime = sessionStartEvent === undefined;
		const projectTrustDiagnostics: AgentSessionRuntimeDiagnostic[] = [];
		const cachedProjectTrust = projectTrustByCwd.get(cwd);
		const runtimeSettingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const mcpEnabled = isMcpModuleConfigured({ modules }, runtimeSettingsManager.getGlobalSettings());
		const hasTrustRequiringResources = hasTrustRequiringProjectResources(cwd, agentDir, mcpEnabled);
		const shouldResolveProjectTrust =
			parsed.projectTrustOverride === undefined && cachedProjectTrust === undefined && hasTrustRequiringResources;
		const projectTrusted = shouldResolveProjectTrust
			? false
			: (cachedProjectTrust ??
				parsed.projectTrustOverride ??
				(!hasTrustRequiringResources || trustStore.get(cwd) === true));
		runtimeSettingsManager.setProjectTrusted(projectTrusted);
		// The flags are an override on top of settings.json, so `--hot` turns the
		// watcher on for this run only and `--no-hot` turns it off the same way.
		if (parsed.hot !== undefined || parsed.noHot !== undefined) {
			runtimeSettingsManager.applyOverrides({ modules: { hotReload: parsed.noHot !== true } });
		}
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager: runtimeSettingsManager,
			modelRuntimeSignal: AbortSignal.timeout(15_000),
			extensionFlagValues: parsed.unknownFlags,
			resourceLoaderReloadOptions: shouldResolveProjectTrust
				? {
						resolveProjectTrust: async ({ modulesResult }) => {
							const trusted = await resolveProjectTrusted({
								cwd,
								agentDir,
								trustStore,
								mcpEnabled,
								trustOverride: parsed.projectTrustOverride,
								defaultProjectTrust: startupSettingsManager.getDefaultProjectTrust(),
								modulesResult,
								projectTrustContext:
									projectTrustContext ??
									createProjectTrustContext({
										cwd,
										mode: isInitialRuntime ? trustPromptMode : appMode,
										settingsManager: startupSettingsManager,
										hasUI: isInitialRuntime && trustPromptMode === "interactive",
									}),
								onExtensionError: (message) => projectTrustDiagnostics.push({ type: "warning", message }),
							});
							projectTrustByCwd.set(cwd, trusted);
							return trusted;
						},
					}
				: undefined,
			resourceLoaderOptions: {
				modules,
				additionalSkillPaths: resolvedSkillPaths,
				additionalPromptTemplatePaths: resolvedPromptTemplatePaths,
				noSkills: parsed.noSkills,
				noPromptTemplates: parsed.noPromptTemplates,
				noContextFiles: parsed.noContextFiles,
				systemPrompt: parsed.mcpOnlyPrompt ? MCP_ONLY_SYSTEM_PROMPT : parsed.systemPrompt,
				appendSystemPrompt: parsed.appendSystemPrompt,
				preset: parsed.preset,
			},
		});
		const { settingsManager, modelRuntime, resourceLoader } = services;
		const diagnostics: AgentSessionRuntimeDiagnostic[] = [
			...projectTrustDiagnostics,
			...services.diagnostics,
			...collectSettingsDiagnostics(settingsManager),
			...resourceLoader.getModules().errors.map(({ path, error }) => ({
				type: "error" as const,
				message: `Failed to load extension "${path}": ${error}`,
			})),
			...(resourceLoader.getModules().warnings ?? []).map(({ path, warning }) => ({
				type: "warning" as const,
				message: `RegisteredModule package "${path}": ${warning}`,
			})),
		];

		const modelPatterns = parsed.models ?? settingsManager.getEnabledModels();
		const scopedModels =
			modelPatterns && modelPatterns.length > 0
				? await resolveModelScope(modelPatterns, modelRuntime, { signal: AbortSignal.timeout(15_000) })
				: [];
		const {
			options: sessionOptions,
			cliThinkingFromModel,
			diagnostics: sessionOptionDiagnostics,
		} = buildSessionOptions(
			parsed,
			scopedModels,
			sessionManager.buildSessionContext().messages.length > 0,
			modelRuntime,
			settingsManager,
		);
		diagnostics.push(...sessionOptionDiagnostics);

		if (parsed.apiKey) {
			if (!sessionOptions.model) {
				diagnostics.push({
					type: "error",
					message: "--api-key requires a model to be specified via --model, --provider/--model, or --models",
				});
			} else {
				await modelRuntime.setRuntimeApiKey(sessionOptions.model.provider, parsed.apiKey);
			}
		}

		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			remoteHost,
			sessionStartEvent,
			model: sessionOptions.model,
			thinkingLevel: sessionOptions.thinkingLevel,
			scopedModels: sessionOptions.scopedModels,
			tools: sessionOptions.tools,
			excludeTools: sessionOptions.excludeTools,
			noTools: sessionOptions.noTools,
			customTools: sessionOptions.customTools,
		});
		const cliThinkingOverride = parsed.thinking !== undefined || cliThinkingFromModel;
		if (created.session.model && cliThinkingOverride) {
			created.session.setThinkingLevel(created.session.thinkingLevel);
		}

		return {
			...created,
			services,
			diagnostics,
		};
	};
	time("createRuntime");
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: sessionManager.getCwd(),
		agentDir,
		sessionManager,
	});
	time("createAgentSessionRuntime");
	const { services, session, modelFallbackMessage } = runtime;
	const { settingsManager, modelRuntime, resourceLoader } = services;
	setCapabilityOverrides(settingsManager.getTerminalCapabilityOverrides());
	applyHttpProxySettings(settingsManager.getGlobalSettings().httpProxy);
	configureHttpDispatcher(settingsManager.getHttpIdleTimeoutMs());

	if (parsed.help) {
		reportDiagnostics(startupSettingsDiagnostics);
		const moduleFlags = resourceLoader.getModules().modules.flatMap((module) => Array.from(module.flags.values()));
		printHelp(moduleFlags);
		process.exit(0);
	}

	if (parsed.listModels !== undefined) {
		reportDiagnostics([...startupSettingsDiagnostics, ...runtime.diagnostics]);
		const searchPattern = typeof parsed.listModels === "string" ? parsed.listModels : undefined;
		await listModels(modelRuntime, searchPattern, {
			refresh: parsed.listModelsRefresh,
			signal: AbortSignal.timeout(15_000),
		});
		process.exit(0);
	}

	// Read piped stdin content (if any) - skip for RPC mode which uses stdin for JSON-RPC
	let stdinContent: string | undefined;
	if (appMode !== "rpc" && appMode !== "webui") {
		stdinContent = await readPipedStdin();
		if (stdinContent !== undefined && appMode === "interactive") {
			appMode = "print";
		}
	}
	time("readPipedStdin");

	const { initialMessage, initialImages } = await prepareInitialMessage(parsed, stdinContent);
	time("prepareInitialMessage");
	initTheme();
	time("initTheme");

	// Show deprecation warnings in interactive mode
	if (appMode === "interactive" && deprecationWarnings.length > 0) {
		await showDeprecationWarnings(deprecationWarnings);
	}

	time("resolveModelScope");
	const startupDiagnostics = deduplicateDiagnostics([...startupSettingsDiagnostics, ...runtime.diagnostics]);
	const hasRuntimeErrors = runtime.diagnostics.some((diagnostic) => diagnostic.type === "error");
	if (appMode !== "interactive" || hasRuntimeErrors) {
		reportDiagnostics(startupDiagnostics);
	}
	if (hasRuntimeErrors) {
		if (runtime.diagnostics.some((diagnostic) => diagnostic.message.includes("Failed to load extension"))) {
			console.error(chalk.yellow(MODULE_LOAD_FAILURE_HINT));
		}
		process.exit(1);
	}
	time("createAgentSession");

	if (appMode !== "interactive" && !session.model) {
		console.error(chalk.red(formatNoModelsAvailableMessage()));
		process.exit(1);
	}

	const startupBenchmark = isTruthyEnvFlag(process.env.NANOPI_STARTUP_BENCHMARK);
	if (startupBenchmark && appMode !== "interactive") {
		console.error(chalk.red("Error: NANOPI_STARTUP_BENCHMARK only supports interactive mode"));
		process.exit(1);
	}

	// RPC refreshes catalogs here in the background; interactive mode starts its refresh after TUI initialization.
	if (!offlineMode && appMode === "rpc") {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 15_000);
		void modelRuntime
			.refresh({ signal: controller.signal })
			.catch(() => {})
			.finally(() => clearTimeout(timeout));
	}

	if (appMode === "rpc") {
		printTimings();
		await runRpcMode(runtime);
	} else if (appMode === "webui") {
		printTimings();
		await runWebuiMode(runtime, {
			port: webuiPort,
			projectTrustOverride: parsed.projectTrustOverride,
			...(webuiTokenTtlMs !== undefined ? { tokenTtlMs: webuiTokenTtlMs } : {}),
		});
	} else if (appMode === "interactive") {
		const interactiveMode = new InteractiveMode(runtime, {
			migratedProviders,
			startupDiagnostics,
			modelFallbackMessage,
			autoTrustOnReloadCwd,
			initialMessage,
			initialImages,
			initialMessages: parsed.messages,
			verbose: parsed.verbose,
		});
		if (startupBenchmark) {
			await interactiveMode.init();
			time("interactiveMode.init");
			// stderr is the benchmark's result channel (it holds the startup timings), so the
			// cost line that pairs startup time with startup memory goes there too.
			const startupRss = formatMemorySample(sampleMemory(), "startup").split(" heap ")[0];
			console.error(`memory to first usable state: ${startupRss}`);
			// Give the TUI's stdin handler a brief chance to consume terminal query replies
			// (Kitty keyboard protocol, device attributes, cell size) before restoring the terminal.
			await new Promise((resolve) => setTimeout(resolve, 150));
			interactiveMode.stop();
			printTimings();
			if (process.stdout.writableLength > 0) {
				await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
			}
			if (process.stderr.writableLength > 0) {
				await new Promise<void>((resolve) => process.stderr.once("drain", resolve));
			}
			return;
		}

		printTimings();
		await interactiveMode.run();
	} else {
		printTimings();
		const exitCode = await runPrintMode(runtime, {
			mode: toPrintOutputMode(appMode),
			messages: parsed.messages,
			initialMessage,
			initialImages,
		});
		restoreStdout();
		if (exitCode !== 0) {
			process.exitCode = exitCode;
		}
		return;
	}
}

// Package-internal: `main` builds its own session manager from the parsed CLI arguments; the option
// bag is only for an embedding caller and `createSessionManager` is what the resume tests call.
export { createSessionManager, type MainOptions };
