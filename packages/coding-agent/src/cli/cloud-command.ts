import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
	type AutocompleteProvider,
	CombinedAutocompleteProvider,
	type OverlayHandle,
	ProcessTerminal,
	setKeybindings,
	stripTerminalSequences,
	Text,
	TuiMainScreen,
} from "@nanopi/pi-tui";
import { CloudChat } from "../cloud/chat.ts";
import { CloudError, cloudId } from "../cloud/github.ts";
import { authenticateCloud } from "../cloud/github-auth.ts";
import { detectGitHubRepository, isGitHubRepository } from "../cloud/repository.ts";
import { cloudUsageReport } from "../cloud/usage.ts";
import { APP_NAME } from "../config.ts";
import { KeybindingsManager } from "../core/keybindings.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { CustomEditor } from "../modes/interactive/components/custom-editor.ts";
import { SelectSubmenu } from "../modes/interactive/components/settings-submenu.ts";
import { getEditorTheme, initTheme, theme } from "../modes/interactive/theme/theme.ts";
import { showUsageDialog } from "../modules/builtin-commands/usage-dialog.ts";

function showHelp(): void {
	console.log(`Open an experimental GitHub Copilot cloud chat.

Usage: ${APP_NAME} cloud [--provider github-copilot] [--repo owner/name | --no-repo | --resume task-id]

  --repo owner/name   Check out this repository instead of the current GitHub remote
  --no-repo           Open a sandbox without a repository
  --resume task-id    Reopen a GitHub-hosted session by task ID
  --help, -h          Show this help`);
}

async function openCloud(args: string[], offline: boolean, signal: AbortSignal): Promise<void> {
	let options: { provider?: string; repo?: string; "no-repo"?: boolean; resume?: string; help?: boolean };
	try {
		options = parseArgs({
			args,
			options: {
				provider: { type: "string" },
				repo: { type: "string" },
				"no-repo": { type: "boolean" },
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
	if (options.provider !== undefined && options.provider !== "github-copilot") {
		throw new CloudError("The available cloud provider is github-copilot.");
	}
	if (options.repo !== undefined && !isGitHubRepository(options.repo)) {
		throw new CloudError("--repo requires a GitHub repository in owner/name form.");
	}
	if (options.resume !== undefined && !cloudId(options.resume))
		throw new CloudError("--resume requires a cloud task ID.");
	if ([options.resume, options.repo, options["no-repo"]].filter(Boolean).length > 1)
		throw new CloudError("Choose only one of --repo, --no-repo, and --resume.");
	if (!process.stdin.isTTY || !process.stdout.isTTY)
		throw new CloudError("Cloud chat requires an interactive terminal.");
	if (offline) throw new CloudError("Cloud chat requires network access.");

	const cwd = process.cwd();
	const repo =
		options.repo ?? (options.resume || options["no-repo"] ? undefined : await detectGitHubRepository(cwd, signal));
	process.stderr.write(`Connecting to GitHub Copilot${repo ? ` for ${repo}` : ""}…\n`);
	const { github, session, credentials } = await authenticateCloud({ repo, resume: options.resume }, signal);
	const header = `GitHub Copilot · ${repo ?? "Cloud"}\nhttps://github.com/copilot/tasks/${session.taskId}\nResume with ${APP_NAME} cloud --resume ${session.taskId}`;
	process.stderr.write(`Cloud task: ${session.taskId}\n`);
	const controller = new AbortController();
	const chatSignal = AbortSignal.any([signal, controller.signal]);
	const stopped = Promise.withResolvers<void>();
	chatSignal.addEventListener("abort", () => stopped.resolve(), { once: true });
	if (chatSignal.aborted) return;

	initTheme();
	const settings = SettingsManager.create(cwd, undefined, { projectTrusted: false });
	const bindings = KeybindingsManager.create();
	setKeybindings(bindings);
	const ui = new TuiMainScreen(new ProcessTerminal(), settings.getShowHardwareCursor());
	const transcript = new Text("", 1, 0);
	const status = new Text("Connecting to cloud chat…", 1, 1);
	const editor = new CustomEditor(ui, getEditorTheme(), bindings, {
		paddingX: settings.getEditorPaddingX(),
		autocompleteMaxVisible: settings.getAutocompleteMaxVisible(),
		autocompleteDirection: "above",
		style: "composer",
		placeholder: "Type anything...",
	});
	const slashCommands = new CombinedAutocompleteProvider(
		[
			{ name: "usage", description: "Show account and session AI credit usage" },
			{ name: "exit", description: "Disconnect from the cloud session" },
			{ name: "approve", description: "Approve the pending cloud tool", argumentHint: "[number]" },
			{ name: "deny", description: "Deny the pending cloud tool" },
			{ name: "model", description: "Select a GitHub Copilot model", argumentHint: "[model-id]" },
			{ name: "permissions", description: "Show or set the cloud tool approval mode", argumentHint: "[mode]" },
			{ name: "plan", description: "Toggle the cloud session's Plan mode", argumentHint: "[on|off]" },
			{ name: "yolo", description: "Allow all tools in the cloud sandbox", argumentHint: "[on|off]" },
		],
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
	const safeText = (text: string) =>
		github.redact(stripTerminalSequences(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, ""));
	ui.addChild(new Text(header));
	ui.addChild(transcript);
	ui.addChild(status);
	const sessionSettings = new Text("", 1, 0);

	let chat: CloudChat | undefined;
	let usageDialog: AbortController | undefined;
	let modelOverlay: OverlayHandle | undefined;
	let modelLoad: AbortController | undefined;
	let selectedModel: string | undefined;
	let approvalBeforeYolo: string | undefined;
	const report = (message: string) => {
		status.setText(safeText(message));
		ui.requestRender();
	};
	const renderSettings = (active: CloudChat) => {
		sessionSettings.setText(
			safeText(
				[
					`Model: ${selectedModel ?? "GitHub default"}`,
					active.mode && `Mode: ${active.mode === "plan" ? "Plan" : active.mode}`,
					active.approvalMode &&
						`Permissions: ${active.approvalMode === "allow-all" ? "YOLO" : active.approvalMode}`,
					active.supportsShell && "Shell: !",
				]
					.filter(Boolean)
					.join(" · "),
			),
		);
	};
	const render = (active: CloudChat) => {
		transcript.setText(safeText(active.transcript()));
		renderSettings(active);
		report(active.status());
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
			selectedModel = value || undefined;
			renderSettings(active);
			report(`Model for the next message: ${selectedModel ?? "GitHub default"}`);
		};
		try {
			if (id === "default") {
				select("");
				return;
			}
			report("Loading GitHub Copilot models…");
			const models = await github.listModels(modelSignal);
			if (modelSignal.aborted) return;
			if (id) {
				const choice = models.find((model) => model.id === id);
				if (!choice) throw new CloudError("That model is unavailable. Use /model to see GitHub's model list.");
				select(choice.id);
				return;
			}
			if (!models.length) {
				report("GitHub did not return selectable models for this account.");
				return;
			}
			const menu = new SelectSubmenu(
				"Cloud model",
				"",
				[
					{ value: "", label: "GitHub default" },
					...models.map(({ id, name }) => ({ value: id, label: safeText(name), description: safeText(id) })),
				],
				selectedModel ?? "",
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
				report(error instanceof CloudError ? error.message : "Could not load GitHub models.");
		} finally {
			if (modelLoad === load) modelLoad = undefined;
		}
	};

	editor.onChange = (text) => {
		const shell = chat?.supportsShell === true && text.trimStart().startsWith("!");
		editor.setShellMode(shell);
		editor.setPrompt(shell ? "$ " : "› ");
	};
	editor.onAction("app.model.select", () => void chooseModel());
	editor.onSubmit = (text) => {
		const prompt = text.trim();
		if (prompt === "/exit") {
			controller.abort();
			return;
		}
		if (!prompt) return;
		try {
			if (!chat) throw new CloudError("Wait for the cloud session to connect.");
			if (prompt === "/usage") {
				if (!usageDialog) {
					const dialog = new AbortController();
					usageDialog = dialog;
					const signal = AbortSignal.any([chatSignal, dialog.signal]);
					void showUsageDialog(
						{ tui: ui, theme, keybindings: bindings, signal },
						(requestSignal) => cloudUsageReport(github, session, requestSignal),
						{ title: "GitHub Copilot AI Credits", loading: "Checking GitHub AI credit usage…" },
					)
						.catch(() => {
							if (!signal.aborted) report("Could not open the cloud usage report.");
						})
						.finally(() => {
							usageDialog = undefined;
						});
				}
				return;
			}
			const command = /^\/(model|permissions|plan|yolo)(?:\s+(\S+))?$/u.exec(prompt);
			if (command) {
				const [, name, value] = command;
				switch (name) {
					case "model":
						void chooseModel(value);
						return;
					case "permissions":
						if (value) chat.setApprovalMode(value);
						else
							report(
								chat.approvalModes.length
									? `Cloud permissions: ${chat.approvalMode}. Choose /permissions ${chat.approvalModes.join("|")}.`
									: "GitHub does not offer permission changes for this cloud session.",
							);
						return;
					case "plan":
						if (value && value !== "on" && value !== "off") throw new CloudError("Use /plan [on|off].");
						chat.setPlanMode(value ? value === "on" : chat.mode !== "plan");
						return;
					case "yolo": {
						if (value && value !== "on" && value !== "off") throw new CloudError("Use /yolo [on|off].");
						const enabled = value ? value === "on" : chat.requestedApprovalMode !== "allow-all";
						if (enabled) {
							if (chat.requestedApprovalMode !== "allow-all") approvalBeforeYolo = chat.requestedApprovalMode;
							chat.setApprovalMode("allow-all");
						} else if (chat.requestedApprovalMode === "allow-all") {
							const previous = chat.approvalModes.find(
								(mode) => mode === approvalBeforeYolo && mode !== "allow-all",
							);
							chat.setApprovalMode(previous ?? (chat.approvalModes.includes("manual") ? "manual" : "assisted"));
						}
						return;
					}
				}
			}
			if (/^\/(?:model|permissions|plan|yolo)(?:\s|$)/u.test(prompt))
				throw new CloudError("Enter one value after the cloud command.");
			const approval = /^\/approve(?:\s+(\d+))?$/u.exec(prompt);
			if (approval) chat.confirm(true, approval[1] ? Number(approval[1]) : undefined);
			else if (prompt === "/deny") chat.confirm(false);
			else if (chat.waitingForApproval) throw new CloudError("Respond to the pending tool approval first.");
			else {
				if (selectedModel) chat.send(prompt, selectedModel);
				else chat.send(prompt);
				editor.addToHistory(prompt);
			}
		} catch (error) {
			editor.setText(text);
			report(error instanceof CloudError ? error.message : "Could not send to the cloud session.");
		}
	};
	editor.onAction("app.clear", () => {
		if (editor.getText()) editor.setText("");
		else controller.abort();
	});
	editor.onCtrlD = () => controller.abort();
	editor.onEscape = () => {
		try {
			chat?.cancel();
		} catch {
			report("Could not cancel the cloud turn.");
		}
	};
	ui.addInputListener((data) => {
		if (!chat && (bindings.matches(data, "app.clear") || bindings.matches(data, "app.exit"))) {
			controller.abort();
			return { consume: true };
		}
	});

	ui.start();
	try {
		let first = true;
		let failures = 0;
		while (!chatSignal.aborted) {
			try {
				const active = await CloudChat.open(
					github,
					session,
					{
						create: first && !options.resume,
						repo,
						credentials: first ? credentials : undefined,
						progress: report,
					},
					chatSignal,
				);
				chat = active;
				first = false;
				failures = 0;
				ui.addChild(sessionSettings);
				ui.addChild(editor);
				ui.setFocus(editor);
				editor.onChange?.(editor.getText());
				active.onChange = () => render(active);
				render(active);
				await Promise.race([active.closed, stopped.promise]);
				usageDialog?.abort();
				modelLoad?.abort();
				modelOverlay?.hide();
				modelOverlay = undefined;
				active.close();
				chat = undefined;
				ui.setFocus(null);
				ui.removeChild(editor);
				ui.removeChild(sessionSettings);
				editor.setAutocompleteProvider(autocomplete);
			} catch (error) {
				if (chatSignal.aborted) return;
				if (first || ++failures >= 3) throw error;
			}
			if (!chatSignal.aborted) {
				report("Disconnected. Reopening the cloud session…");
				await delay(1000 * (failures + 1), undefined, { signal: chatSignal });
			}
		}
	} catch (error) {
		if (!chatSignal.aborted) throw error;
	} finally {
		controller.abort();
		chat?.close();
		ui.stop();
	}
}

export async function runCloudCommand(args: string[], offline: boolean): Promise<void> {
	const controller = new AbortController();
	const cancel = () => controller.abort();
	process.on("SIGINT", cancel);
	process.on("SIGTERM", cancel);
	try {
		await openCloud(args, offline, controller.signal);
	} catch (error) {
		if (controller.signal.aborted) return;
		console.error(error instanceof CloudError ? error.message : "GitHub Copilot cloud chat failed.");
		process.exitCode = 1;
	} finally {
		process.off("SIGINT", cancel);
		process.off("SIGTERM", cancel);
	}
}
