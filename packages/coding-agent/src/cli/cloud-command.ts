import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
	type AutocompleteProvider,
	CombinedAutocompleteProvider,
	type Component,
	type Keybinding,
	type OverlayHandle,
	setCapabilityOverrides,
	setKeybindings,
	stripTerminalSequences,
} from "@nanopi/pi-tui";
import { isBuildComponentEnabled } from "../build-components.ts";
import { CLOUD_AUTO_MODEL, CloudChat } from "../cloud/chat.ts";
import { countCloudContext, pickModelLimits, showCloudContextDialog } from "../cloud/context.ts";
import { CloudError, type CloudSession, cloudId } from "../cloud/github.ts";
import { authenticateCloud } from "../cloud/github-auth.ts";
import { openAICloudError } from "../cloud/openai.ts";
import { RemoteHost } from "../cloud/remote-host/host.ts";
import { detectGitHubRepository, isGitHubRepository } from "../cloud/repository.ts";
import { cloudTokenStatsReport, cloudUsageReport } from "../cloud/usage.ts";
import { APP_NAME, getAgentDir } from "../config.ts";
import { KeybindingsManager } from "../core/keybindings.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { type BuiltinSlashCommand, builtinSlashCommands } from "../core/slash-commands.ts";
import { CloudTranscript } from "../modes/interactive/components/cloud-transcript.ts";
import { createInteractiveComposer, updateComposerPrompt } from "../modes/interactive/components/custom-editor.ts";
import { renderFooterLine } from "../modes/interactive/components/footer.ts";
import { keyDisplayText } from "../modes/interactive/components/keybinding-hints.ts";
import { SelectSubmenu } from "../modes/interactive/components/settings-submenu.ts";
import { WorkingStatusIndicator } from "../modes/interactive/components/status-indicator.ts";
import { ThemedText } from "../modes/interactive/components/themed-text.ts";
import { getMarkdownTheme, theme } from "../modes/interactive/theme/theme.ts";
import { InteractiveThemeController } from "../modes/interactive/theme/theme-controller.ts";
import { createInteractiveTui } from "../modes/interactive/tui-renderer.ts";
import { showUsageDialog } from "../modules/builtin-commands/usage-dialog.ts";
import { workingRowRenderer } from "../modules/pi-ui/src/working.ts";
import { copyToClipboard } from "../utils/clipboard.ts";
import { AuthCommandError } from "./auth-command.ts";
import { runDevinCloud } from "./devin-cloud-command.ts";
import { runOpenAICloud } from "./openai-cloud-command.ts";

function showHelp(): void {
	console.log(`Open an experimental cloud chat.

Usage: ${APP_NAME} cloud --provider github-copilot [--repo owner/name | --no-repo | --resume task-id]
       ${APP_NAME} cloud --provider openai [--env environment-id | --resume session-id]
       ${APP_NAME} cloud --provider devin [--org org-id | --resume session-id]
       ${APP_NAME} cloud --provider remote-host --host user@host [--cwd remote-directory] [--password] [--resume session-id]

  --repo owner/name       Select a GitHub Copilot repository
  --no-repo               Open a GitHub Copilot sandbox without a repository
  --env environment-id    Select a saved Codex Cloud environment
  --org org-id            Target a Devin organization
  --host user@host        Connect to an SSH workspace (provider remote-host or local)
  --cwd remote-directory  Select the remote directory (defaults to the SSH login directory)
  --password             Skip SSH keys and prompt for a password
  --resume id             Reopen a cloud session by ID
  --help, -h              Show this help

OpenAI sign-in: ${APP_NAME} auth login --provider openai --cloud
Devin sign-in: ${APP_NAME} auth login --provider devin --cloud`);
}

type RunLocalCloudSession = (host: RemoteHost, resume: string | undefined) => Promise<void>;

async function openCloud(
	args: string[],
	offline: boolean,
	signal: AbortSignal,
	runLocal?: RunLocalCloudSession,
): Promise<void> {
	let options: {
		provider?: string;
		repo?: string;
		"no-repo"?: boolean;
		env?: string;
		org?: string;
		host?: string;
		cwd?: string;
		password?: boolean;
		resume?: string;
		help?: boolean;
	};
	try {
		options = parseArgs({
			args,
			options: {
				provider: { type: "string" },
				repo: { type: "string" },
				"no-repo": { type: "boolean" },
				env: { type: "string" },
				org: { type: "string" },
				host: { type: "string" },
				cwd: { type: "string" },
				password: { type: "boolean" },
				resume: { type: "string" },
				help: { type: "boolean", short: "h" },
			},
		}).values;
	} catch {
		throw new CloudError(`Invalid cloud options. Use ${APP_NAME} cloud --help.`);
	}
	if (options.help) {
		showHelp();
		return;
	}
	if (!options.provider)
		throw new CloudError("--provider is required. Choose github-copilot, openai, devin, remote-host, or local.");
	if (options.provider === "remote-host" || options.provider === "local") {
		if (offline) throw new CloudError("SSH requires network access.");
		if (!options.host) throw new CloudError(`--provider ${options.provider} requires --host user@host.`);
		if (options.cwd === "") throw new CloudError("--cwd requires a remote directory.");
		if (options.repo !== undefined || options["no-repo"] || options.env !== undefined || options.org !== undefined) {
			throw new CloudError("Use --host and --cwd to select an SSH workspace.");
		}
		if (options.resume !== undefined && !cloudId(options.resume))
			throw new CloudError("--resume requires a session ID.");
		if (!process.stdin.isTTY || !process.stdout.isTTY)
			throw new CloudError("SSH workspace mode requires an interactive terminal.");
		if (!runLocal) throw new CloudError("The local session runtime is unavailable.");
		try {
			signal.throwIfAborted();
			const target = await RemoteHost.connect(
				{ host: options.host, cwd: options.cwd, passwordOnly: options.password },
				signal,
			);
			try {
				signal.throwIfAborted();
				process.stderr.write(`Connected to ${target.destination}\n`);
				await runLocal(target, options.resume);
			} finally {
				target.close();
			}
		} catch (error) {
			throw new CloudError(error instanceof Error ? error.message : "SSH workspace session failed.");
		}
		return;
	}
	if (options.host !== undefined || options.cwd !== undefined)
		throw new CloudError("--host and --cwd require --provider remote-host or local.");
	if (options.password) throw new CloudError("--password requires --provider remote-host or local.");
	if (options.provider !== "openai" && options.provider !== "github-copilot" && options.provider !== "devin")
		throw new CloudError("Unknown cloud provider. Choose github-copilot, openai, devin, remote-host, or local.");
	if (offline) throw new CloudError("Cloud chat requires network access.");
	if (options.resume !== undefined && !cloudId(options.resume))
		throw new CloudError("--resume requires a cloud session ID.");
	if (options.org !== undefined && options.provider !== "devin")
		throw new CloudError("--org requires --provider devin.");
	if (options.provider === "openai") {
		if (options.repo !== undefined || options["no-repo"])
			throw new CloudError("Use --env to select a Codex Cloud environment.");
		if (options.env !== undefined && !options.env.trim())
			throw new CloudError("--env requires a cloud environment ID.");
		if (options.env !== undefined && options.resume) throw new CloudError("Choose only one of --env and --resume.");
		await runOpenAICloud(options, signal);
		return;
	}
	if (options.provider === "devin") {
		if (options.env !== undefined || options.repo !== undefined || options["no-repo"])
			throw new CloudError("Devin Cloud uses --org and --resume only.");
		if (options.org !== undefined && !options.org.trim()) throw new CloudError("--org requires an organization ID.");
		if (options.org !== undefined && options.resume) throw new CloudError("Choose only one of --org and --resume.");
		await runDevinCloud({ org: options.org, resume: options.resume }, signal);
		return;
	}
	if (options.env !== undefined) throw new CloudError("--env requires --provider openai.");
	if (options.repo !== undefined && !isGitHubRepository(options.repo)) {
		throw new CloudError("--repo requires a GitHub repository in owner/name form.");
	}
	if ([options.resume, options.repo, options["no-repo"]].filter(Boolean).length > 1)
		throw new CloudError("Choose only one of --repo, --no-repo, and --resume.");
	if (!process.stdin.isTTY || !process.stdout.isTTY)
		throw new CloudError("Cloud chat requires an interactive terminal.");

	const cwd = process.cwd();
	const repo =
		options.repo ?? (options.resume || options["no-repo"] ? undefined : await detectGitHubRepository(cwd, signal));
	process.stderr.write(`Connecting to GitHub Copilot${repo ? ` for ${repo}` : ""}…\n`);
	const {
		github,
		session: initialSession,
		credentials,
	} = await authenticateCloud({ repo, resume: options.resume }, signal);
	let session = initialSession;
	let sessionRepo = repo ?? session.repository;
	const taskUrl = () => `https://github.com/copilot/tasks/${session.taskId}`;
	const resumeCommand = () => `${APP_NAME} cloud --provider github-copilot --resume ${session.taskId}`;
	process.stderr.write(`Cloud task: ${session.taskId}\n`);
	const controller = new AbortController();
	const chatSignal = AbortSignal.any([signal, controller.signal]);
	const stopped = Promise.withResolvers<void>();
	chatSignal.addEventListener("abort", () => stopped.resolve(), { once: true });
	if (chatSignal.aborted) return;

	const settings = SettingsManager.create(cwd, undefined, { projectTrusted: false });
	const bindings = KeybindingsManager.create();
	setKeybindings(bindings);
	setCapabilityOverrides(settings.getTerminalCapabilityOverrides());
	const ui = createInteractiveTui({
		showHardwareCursor: settings.getShowHardwareCursor(),
		logDirectory: getAgentDir(),
	});
	ui.setClearOnShrink(settings.getClearOnShrink());
	const themeController = new InteractiveThemeController(ui, {
		onChanged: () => {
			editor.borderColor = theme.getThinkingBorderColor("off");
		},
	});
	const editor = createInteractiveComposer(ui, bindings, settings);
	editor.borderColor = theme.getThinkingBorderColor("off");
	const safeText = (text: string) =>
		github.redact(
			stripTerminalSequences(text)
				.replace(/\r\n?/gu, "\n")
				.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, ""),
		);
	const outputPad = settings.getOutputPad();
	const transcript = new CloudTranscript(
		ui,
		{
			markdownTheme: { ...getMarkdownTheme(), codeBlockIndent: settings.getCodeBlockIndent() },
			outputPad,
			hideThinking: settings.getHideThinkingBlock(),
		},
		safeText,
	);
	const status = new ThemedText(() => theme.fg("muted", "Connecting to cloud chat…"), outputPad, 0);
	const heading = new ThemedText(
		() => theme.fg("dim", `GitHub Copilot · ${sessionRepo ?? "Cloud"}\n${taskUrl()}\nResume with ${resumeCommand()}`),
		outputPad,
		1,
	);
	ui.addChild(heading);
	ui.addChild(transcript);
	ui.addChild(status);

	let chat: CloudChat | undefined;
	let working: WorkingStatusIndicator | undefined;
	let reportDialog: AbortController | undefined;
	let modelOverlay: OverlayHandle | undefined;
	let modelLoad: AbortController | undefined;
	let resumeLoad: AbortController | undefined;
	let resumeOverlay: OverlayHandle | undefined;
	let next: { session: CloudSession; chat: CloudChat } | undefined;
	let selectedModel = CLOUD_AUTO_MODEL;
	let approvalBeforeYolo: string | undefined;
	let shellMode = false;
	let statusRevision = 0;
	const modelLabel = () => (selectedModel === CLOUD_AUTO_MODEL ? "Auto" : selectedModel);
	const footer: Component = {
		invalidate() {},
		render(width) {
			const line = [
				`Model: ${modelLabel()}`,
				chat?.mode === "plan" && "Plan",
				chat?.approvalMode && `Permissions: ${chat.approvalMode === "allow-all" ? "YOLO" : chat.approvalMode}`,
				"/ for more details",
			]
				.filter(Boolean)
				.join(" · ");
			return width > 0 ? [renderFooterLine(safeText(line), width, shellMode)] : [];
		},
	};
	const report = (message: string, kind: "muted" | "error" = "muted") => {
		statusRevision++;
		const safe = safeText(message);
		status.setBuild(() => theme.fg(kind, safe));
		ui.requestRender();
	};
	const stopWorking = () => {
		working?.dispose();
		working = undefined;
		editor.setWorkingStatusIndicator(undefined);
	};
	const render = (active: CloudChat) => {
		updateComposerPrompt(editor, shellMode, active.mode === "plan");
		transcript.update(active.turns, active.activeTurnId, active.supportsShell);
		const message = active.status();
		if (active.busy && !active.waitingForApproval) {
			const label = safeText(message || "Working…");
			if (!working) {
				working = new WorkingStatusIndicator(ui, label, undefined, (text) => editor.borderColor(text));
				if (isBuildComponentEnabled("module/pi-ui")) working.setRowRenderer(workingRowRenderer());
				editor.setWorkingStatusIndicator(working);
			} else if (working.getMessage() !== label) working.setMessage(label);
			report("");
		} else {
			stopWorking();
			report(message);
		}
	};
	const chooseModel = async (id?: string) => {
		const active = chat;
		if (!active || modelLoad || modelOverlay) return;
		const load = new AbortController();
		modelLoad = load;
		const modelSignal = AbortSignal.any([load.signal, chatSignal]);
		const select = (value: string) => {
			modelOverlay?.hide();
			modelOverlay = undefined;
			selectedModel = value;
			report(`Model for the next message: ${modelLabel()}`);
		};
		try {
			if (id === "default" || id === CLOUD_AUTO_MODEL) {
				select(CLOUD_AUTO_MODEL);
				return;
			}
			report("Loading GitHub Copilot models…");
			const models = (await active.listModels(github, modelSignal)).filter((model) => model.id !== CLOUD_AUTO_MODEL);
			if (modelSignal.aborted) return;
			if (id) {
				const choice = models.find((model) => model.id === id);
				if (!choice) throw new CloudError("That model is unavailable. Use /model to see GitHub's model list.");
				select(choice.id);
				return;
			}
			const menu = new SelectSubmenu(
				"Cloud model",
				models.length ? "" : "GitHub offers Auto for this cloud session.",
				[
					{ value: CLOUD_AUTO_MODEL, label: "Auto" },
					...models.map(({ id, name }) => ({ value: id, label: safeText(name), description: safeText(id) })),
				],
				selectedModel,
				select,
				() => {
					modelOverlay?.hide();
					modelOverlay = undefined;
					report(active.status());
				},
				undefined,
				{ searchable: true, getTerminalRows: () => ui.terminal.rows },
			);
			modelOverlay = ui.showOverlay(menu, { anchor: "bottom-center", width: "100%", maxHeight: "100%" });
			report(active.status());
		} catch (error) {
			if (!modelSignal.aborted)
				report(
					error instanceof CloudError || error instanceof AuthCommandError
						? error.message
						: "Could not load GitHub models.",
					"error",
				);
		} finally {
			if (modelLoad === load) modelLoad = undefined;
		}
	};

	const resumeSession = async (active: CloudChat, value: string) => {
		if (resumeLoad || resumeOverlay) return;
		const load = new AbortController();
		resumeLoad = load;
		const signal = AbortSignal.any([load.signal, chatSignal]);
		try {
			if (!value) {
				report("Loading GitHub cloud sessions…");
				const sessions = (await github.listSessions(signal)).filter(({ id }) => id !== session.taskId);
				signal.throwIfAborted();
				if (sessions.length === 0)
					throw new CloudError("No other cloud sessions found. Use /resume <task-id> to open one directly.");
				const close = () => {
					resumeOverlay?.hide();
					resumeOverlay = undefined;
				};
				const menu = new SelectSubmenu(
					"Resume Cloud Session",
					"",
					sessions.map(({ id, title, repository }) => ({
						value: id,
						label: safeText(title.replace(/\s+/gu, " ").trim()) || id,
						description: repository ? `${repository} · ${id}` : id,
					})),
					"",
					(id) => {
						close();
						void resumeSession(active, id);
					},
					() => {
						close();
						report(active.status());
					},
					undefined,
					{ searchable: true, getTerminalRows: () => ui.terminal.rows },
				);
				resumeOverlay = ui.showOverlay(menu, { anchor: "bottom-center", width: "100%", maxHeight: "100%" });
				report(active.status());
				return;
			}
			const link = /^https:\/\/github\.com\/copilot\/tasks\/([\w-]+)\/?$/u.exec(value);
			const taskId = cloudId(link?.[1] ?? value);
			if (!taskId) throw new CloudError("Use /resume <task-id> or paste a GitHub Copilot task link.");
			if (taskId === session.taskId) throw new CloudError("This cloud session is already open.");
			report("Connecting to the selected cloud session…");
			const target = await github.resume(taskId, signal);
			const targetChat = await CloudChat.open(github, target, { create: false, progress: report }, signal);
			if (signal.aborted || chat !== active) {
				targetChat.close();
				return;
			}
			next = { session: target, chat: targetChat };
			active.close();
		} catch (error) {
			if (!signal.aborted)
				report(error instanceof CloudError ? error.message : "Could not resume the cloud session.", "error");
		} finally {
			if (resumeLoad === load) resumeLoad = undefined;
		}
	};

	const openReport = (
		title: string,
		load: (signal: AbortSignal) => string | Promise<string>,
		loading = "Loading…",
	) => {
		if (reportDialog) return;
		const dialog = new AbortController();
		reportDialog = dialog;
		const signal = AbortSignal.any([chatSignal, dialog.signal]);
		void showUsageDialog(
			{ tui: ui, theme, keybindings: bindings, signal },
			async (requestSignal) => {
				try {
					return safeText(await load(requestSignal));
				} catch {
					return `Could not load ${title}.`;
				}
			},
			{ title, loading },
		)
			.catch(() => {
				if (!signal.aborted) report(`Could not open ${title}.`, "error");
			})
			.finally(() => {
				if (reportDialog === dialog) reportDialog = undefined;
			});
	};
	const copyReply = async (active: CloudChat) => {
		for (const turn of [...active.turns.values()].reverse()) {
			const text = safeText(
				[...turn.parts.values()].flatMap((part) => (part.kind === "markdown" ? [part.text] : [])).join("\n\n"),
			).trim();
			if (!text) continue;
			const revision = statusRevision;
			try {
				await copyToClipboard(text);
				if (revision === statusRevision && !chatSignal.aborted) report("Copied last agent message to clipboard.");
			} catch {
				if (revision === statusRevision && !chatSignal.aborted) report("Could not copy to clipboard.", "error");
			}
			return;
		}
		report("No agent messages to copy.", "error");
	};
	const showHotkeys = () => {
		const hotkeys: [Keybinding, string][] = [
			["tui.input.submit", "Send a message"],
			["tui.input.newLine", "Insert a newline"],
			["tui.input.tab", "Complete a slash command"],
			["app.interrupt", "Cancel the active turn"],
			["app.clear", "Clear editor or disconnect when empty"],
			["app.exit", "Disconnect when editor is empty"],
			["app.model.select", "Open model selector"],
			["app.message.copy", "Copy the last agent message"],
			["app.tools.expand", "Toggle tool output"],
		];
		openReport("Cloud Keyboard Shortcuts", () =>
			hotkeys
				.map(([key, description]) => [keyDisplayText(key), description])
				.filter(([keys]) => keys)
				.map((row) => row.join("  "))
				.join("\n"),
		);
	};
	const loadUsage = (signal: AbortSignal) => cloudUsageReport(github, session, signal);
	const localCommands = new Map(builtinSlashCommands().map((command) => [command.name, command]));
	const commands: (Omit<BuiltinSlashCommand, "description"> & {
		description?: string;
		/** Send the whole input to the cloud agent instead of handling it locally. */
		passthrough?: true;
		run?: (active: CloudChat, value: string) => void;
	})[] = [
		{
			name: "usage",
			description: "Show account and session AI credit usage",
			run: () => openReport("GitHub Copilot AI Credits", loadUsage, "Checking GitHub AI credit usage…"),
		},
		{ name: "exit", description: "Disconnect from the cloud session", run: () => controller.abort() },
		{
			name: "approve",
			description: "Approve the pending cloud tool",
			argumentHint: "[number]",
			run: (active, value) => {
				if (value && !/^\d+$/u.test(value)) throw new CloudError("Use /approve [number].");
				active.confirm(true, value ? Number(value) : undefined);
			},
		},
		{ name: "deny", description: "Deny the pending cloud tool", run: (active) => active.confirm(false) },
		{
			name: "model",
			description: "Select a GitHub Copilot model",
			argumentHint: "[model-id]",
			run: (_active, value) => {
				if (/\s/u.test(value)) throw new CloudError("Use /model [model-id].");
				void chooseModel(value || undefined);
			},
		},
		{
			name: "permissions",
			description: "Show or set the cloud tool approval mode",
			argumentHint: "[mode]",
			run: (active, value) => {
				if (value) active.setApprovalMode(value);
				else
					report(
						active.approvalModes.length
							? `Cloud permissions: ${active.approvalMode}. Choose /permissions ${active.approvalModes.join("|")}.`
							: "GitHub does not offer permission changes for this cloud session.",
					);
			},
		},
		{
			name: "plan",
			description: "Toggle the cloud session's Plan mode",
			argumentHint: "[on|off]",
			run: (active, value) => {
				if (value && value !== "on" && value !== "off") throw new CloudError("Use /plan [on|off].");
				active.setPlanMode(value ? value === "on" : active.mode !== "plan");
			},
		},
		{
			name: "yolo",
			description: "Allow all tools in the cloud sandbox",
			argumentHint: "[on|off]",
			run: (active, value) => {
				if (value && value !== "on" && value !== "off") throw new CloudError("Use /yolo [on|off].");
				const enabled = value ? value === "on" : active.requestedApprovalMode !== "allow-all";
				if (enabled) {
					if (active.requestedApprovalMode !== "allow-all") approvalBeforeYolo = active.requestedApprovalMode;
					active.setApprovalMode("allow-all");
				} else if (active.requestedApprovalMode === "allow-all") {
					const previous = active.approvalModes.find(
						(mode) => mode === approvalBeforeYolo && mode !== "allow-all",
					);
					active.setApprovalMode(previous ?? (active.approvalModes.includes("manual") ? "manual" : "assisted"));
				}
			},
		},
		{ name: "copy", run: (active) => void copyReply(active) },
		{ name: "hotkeys", description: "Show cloud keyboard shortcuts", run: showHotkeys },
		{
			name: "name",
			argumentHint: "<title>",
			run: (active, value) => {
				if (!value || /[\r\n]/u.test(value)) throw new CloudError("Use /name <title> on a single line.");
				active.setTitle(value);
			},
		},
		{ name: "retry", description: "Retry the last failed cloud turn", run: (active) => active.retry(selectedModel) },
		{ name: "resume", argumentHint: "[task-id]", run: (active, value) => void resumeSession(active, value) },
		{
			name: "session",
			run: (active) =>
				openReport("Cloud Session", () =>
					[
						`Name: ${active.title || "Untitled"}`,
						sessionRepo && `Repository: ${sessionRepo}`,
						`Task: ${session.taskId}`,
						taskUrl(),
						`Loaded turns: ${active.turns.size}`,
						`Resume with ${resumeCommand()}`,
					]
						.filter(Boolean)
						.join("\n"),
				),
		},
		{
			name: "status",
			run: (active) =>
				openReport(
					"Cloud Status",
					async (signal) =>
						[
							`Session: ${active.title || session.taskId}`,
							`Model for the next message: ${modelLabel()}`,
							`Mode: ${active.mode || "Unknown"}`,
							`Permissions: ${active.approvalMode || "Unknown"}`,
							"",
							"Token usage",
							cloudTokenStatsReport(countCloudContext(active.turns)),
							"",
							await loadUsage(signal),
						].join("\n"),
					"Checking GitHub AI credit usage…",
				),
		},
		{
			name: "context",
			description: "Show cloud context usage and token totals",
			run: (active) => {
				if (reportDialog) return;
				const dialog = new AbortController();
				reportDialog = dialog;
				const signal = AbortSignal.any([chatSignal, dialog.signal]);
				report("Reading cloud context usage…");
				void (async () => {
					try {
						const counted = countCloudContext(active.turns);
						const limits = await active.modelLimits(signal);
						signal.throwIfAborted();
						await showCloudContextDialog(
							ui,
							theme,
							bindings,
							signal,
							counted,
							pickModelLimits(limits, counted.model),
						);
					} catch {
						if (!signal.aborted) report("Could not read cloud context usage.", "error");
					} finally {
						if (reportDialog === dialog) reportDialog = undefined;
						if (!signal.aborted) report(active.status());
					}
				})();
			},
		},
		{
			name: "init",
			description: "Generate an AGENTS.md guide in the cloud sandbox",
			passthrough: true,
			argumentHint: "[instructions]",
		},
		{
			name: "review",
			description: "Ask the cloud agent to review the workspace changes",
			passthrough: true,
			argumentHint: "[instructions]",
		},
	];
	const slashCommands = new CombinedAutocompleteProvider(
		commands.map(({ name, description, argumentHint }) => ({
			name,
			description: description ?? localCommands.get(name)?.description,
			argumentHint,
		})),
		cwd,
	);
	const autocomplete: AutocompleteProvider = {
		async getSuggestions(lines, cursorLine, cursorCol, { signal }) {
			const prefix = (lines[cursorLine] ?? "").slice(0, cursorCol);
			// Cloud prompts address the remote workspace. Only complete slash commands locally.
			return /^\s*\/[\w-]*$/u.test(prefix)
				? slashCommands.getSuggestions(lines, cursorLine, cursorCol, { signal })
				: null;
		},
		applyCompletion: slashCommands.applyCompletion.bind(slashCommands),
		shouldTriggerFileCompletion: () => false,
	};
	editor.setAutocompleteProvider(autocomplete);
	editor.onChange = (text) => {
		shellMode = chat?.supportsShell === true && text.trimStart().startsWith("!");
		updateComposerPrompt(editor, shellMode, chat?.mode === "plan");
	};
	editor.onAction("app.model.select", () => void chooseModel());
	editor.onAction("app.tools.expand", () => transcript.toggleExpanded());
	editor.onAction("app.message.copy", () => {
		if (chat) void copyReply(chat);
	});
	editor.onSubmit = (text) => {
		const prompt = text.trim();
		if (!prompt) return;
		try {
			if (!chat) throw new CloudError("Wait for the cloud session to connect.");
			if ((resumeLoad || next) && prompt !== "/exit")
				throw new CloudError("Wait for the cloud session or use Escape to cancel.");
			const match = /^\/([\w-]+)(?:\s+([\s\S]*))?$/u.exec(prompt);
			if (match) {
				const [, name, value = ""] = match;
				const command = commands.find((entry) => entry.name === name);
				// `/init` and `/review` are slash commands on the cloud agent too, so
				// pass them through as the prompt instead of handling them locally.
				if (!command?.passthrough) {
					if (command) {
						if (value && !command.argumentHint) throw new CloudError(`Use /${name} without arguments.`);
						command.run?.(chat, value);
						return;
					}
					if (localCommands.has(name)) throw new CloudError(`/${name} is only available in local sessions.`);
				}
			}
			if (chat.waitingForApproval) throw new CloudError("Respond to the pending tool approval first.");
			chat.send(prompt, selectedModel);
			editor.addToHistory(prompt);
		} catch (error) {
			editor.setText(text);
			report(error instanceof CloudError ? error.message : "Could not send to the cloud session.", "error");
		}
	};
	editor.onAction("app.clear", () => {
		if (editor.getText()) editor.setText("");
		else controller.abort();
	});
	editor.onCtrlD = () => controller.abort();
	editor.onEscape = () => {
		if (resumeLoad) {
			resumeLoad.abort();
			report(chat?.status() ?? "");
			return;
		}
		try {
			chat?.cancel();
		} catch {
			report("Could not cancel the cloud turn.");
		}
	};
	ui.addInputListener((data) => {
		if (chat) return;
		if (bindings.matches(data, "app.clear") || bindings.matches(data, "app.exit")) {
			controller.abort();
		}
		return { consume: true };
	});

	ui.start();
	try {
		let first = true;
		let failures = 0;
		while (!chatSignal.aborted) {
			try {
				if (next) {
					session = next.session;
					sessionRepo = session.repository;
					selectedModel = CLOUD_AUTO_MODEL;
					approvalBeforeYolo = undefined;
					editor.setText("");
					heading.invalidate();
				}
				const active =
					next?.chat ??
					(await CloudChat.open(
						github,
						session,
						{
							create: first && !options.resume,
							repo: sessionRepo,
							credentials: first ? credentials : undefined,
							progress: report,
						},
						chatSignal,
					));
				next = undefined;
				chat = active;
				if (first) themeController.apply();
				first = false;
				failures = 0;
				transcript.clear();
				ui.addChild(editor);
				ui.addChild(footer);
				ui.setFocus(editor);
				editor.onChange?.(editor.getText());
				active.onChange = () => render(active);
				active.onModelUnavailable = (model) => {
					if (selectedModel === model) selectedModel = CLOUD_AUTO_MODEL;
				};
				render(active);
				await Promise.race([active.closed, stopped.promise]);
				reportDialog?.abort();
				resumeLoad?.abort();
				resumeOverlay?.hide();
				resumeOverlay = undefined;
				modelLoad?.abort();
				modelOverlay?.hide();
				modelOverlay = undefined;
				stopWorking();
				transcript.update(active.turns, "", active.supportsShell);
				active.close();
				chat = undefined;
				ui.setFocus(null);
				ui.removeChild(editor);
				ui.removeChild(footer);
				editor.setAutocompleteProvider(autocomplete);
			} catch (error) {
				if (chatSignal.aborted) return;
				if (first || ++failures >= 3) throw error;
			}
			if (!chatSignal.aborted && !next) {
				report("Disconnected. Reopening the cloud session…");
				await delay(1000 * (failures + 1), undefined, { signal: chatSignal });
			}
		}
	} catch (error) {
		if (!chatSignal.aborted) throw error;
	} finally {
		controller.abort();
		next?.chat.close();
		chat?.close();
		stopWorking();
		transcript.clear();
		themeController.dispose();
		ui.stop();
	}
}

export async function runCloudCommand(
	args: string[],
	offline: boolean,
	signal?: AbortSignal,
	runLocal?: RunLocalCloudSession,
): Promise<void> {
	const controller = new AbortController();
	const chatSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
	const cancel = () => controller.abort();
	process.on("SIGINT", cancel);
	process.on("SIGTERM", cancel);
	try {
		await openCloud(args, offline, chatSignal, runLocal);
	} catch (error) {
		if (chatSignal.aborted) return;
		console.error(error instanceof CloudError ? error.message : openAICloudError(error));
		process.exitCode = 1;
	} finally {
		process.off("SIGINT", cancel);
		process.off("SIGTERM", cancel);
	}
}
