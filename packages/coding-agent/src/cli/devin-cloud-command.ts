import { randomUUID } from "node:crypto";
import {
	CombinedAutocompleteProvider,
	type Keybinding,
	type OverlayHandle,
	type SelectItem,
	setKeybindings,
	stripTerminalSequences,
} from "@nanopi/pi-tui";
import type { CloudTurn } from "../cloud/chat.ts";
import { connectDevinCloud, type DevinCloud, DevinCloudError, type DevinCloudOptions } from "../cloud/devin.ts";
import { cloudId } from "../cloud/github.ts";
import { APP_NAME, getAgentDir } from "../config.ts";
import { KeybindingsManager } from "../core/keybindings.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import type { BuiltinSlashCommand } from "../core/slash-commands.ts";
import { CloudTranscript } from "../modes/interactive/components/cloud-transcript.ts";
import { createInteractiveComposer } from "../modes/interactive/components/custom-editor.ts";
import { keyDisplayText } from "../modes/interactive/components/keybinding-hints.ts";
import { SelectSubmenu } from "../modes/interactive/components/settings-submenu.ts";
import { ThemedText } from "../modes/interactive/components/themed-text.ts";
import { getMarkdownTheme, theme } from "../modes/interactive/theme/theme.ts";
import { InteractiveThemeController } from "../modes/interactive/theme/theme-controller.ts";
import { createInteractiveTui } from "../modes/interactive/tui-renderer.ts";
import { showUsageDialog } from "../modules/builtin-commands/usage-dialog.ts";
import { copyToClipboard } from "../utils/clipboard.ts";
import { openBrowser } from "../utils/open-browser.ts";

export async function runDevinCloud(options: DevinCloudOptions, signal: AbortSignal): Promise<void> {
	if (!process.stdin.isTTY || !process.stdout.isTTY)
		throw new DevinCloudError("Cloud chat requires an interactive terminal.");
	let client = await connectDevinCloud(signal);
	let next: DevinCloud | undefined;
	try {
		process.stderr.write(`Connecting to Devin Cloud…\n`);
		await client.open(options, signal);
		const cwd = process.cwd();
		const settings = SettingsManager.create(cwd, undefined, { projectTrusted: false });
		const bindings = KeybindingsManager.create();
		setKeybindings(bindings);
		const ui = createInteractiveTui({
			showHardwareCursor: settings.getShowHardwareCursor(),
			logDirectory: getAgentDir(),
		});
		ui.setClearOnShrink(settings.getClearOnShrink());
		const editor = createInteractiveComposer(ui, bindings, settings);
		const themes = new InteractiveThemeController(ui, {
			onChanged: () => {
				editor.borderColor = theme.getThinkingBorderColor("off");
			},
		});
		const outputPad = settings.getOutputPad();
		const safeText = (text: string) =>
			stripTerminalSequences(client.redact(text))
				.replace(/\r\n?/gu, "\n")
				.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "");
		const transcript = new CloudTranscript(
			ui,
			{
				markdownTheme: { ...getMarkdownTheme(), codeBlockIndent: settings.getCodeBlockIndent() },
				outputPad,
				hideThinking: settings.getHideThinkingBlock(),
			},
			safeText,
		);
		const resumeCommand = () => `${APP_NAME} cloud --provider devin --resume ${client.sessionId}`;
		const sessionUrl = () => `https://app.devin.ai/sessions/${encodeURIComponent(client.sessionId)}`;
		const heading = new ThemedText(
			() =>
				theme.fg(
					"dim",
					`Devin Cloud${client.plan ? ` · ${safeText(client.plan)}` : ""}\nResume with ${resumeCommand()}`,
				),
			outputPad,
			1,
		);
		const status = new ThemedText(() => "", outputPad, 0);
		ui.addChild(heading);
		ui.addChild(transcript);
		ui.addChild(status);
		ui.addChild(editor);
		ui.setFocus(editor);
		const controller = new AbortController();
		const chatSignal = AbortSignal.any([signal, controller.signal]);
		const turns = new Map<string, CloudTurn>();
		const completed = new Set<string>();
		let active = "";
		let sending = "";
		let lastPrompt: { turnId: string; text: string } | undefined;
		let operation: AbortController | undefined;
		let picker: OverlayHandle | undefined;
		const stop = () => controller.abort();
		const statusText = (text: string, error = false) => {
			status.setBuild(() => theme.fg(error ? "error" : "muted", safeText(text)));
			ui.requestRender();
		};
		const render = () => {
			const visibleTurns = new Map(
				[...turns].filter(([id, turn]) => turn.prompt || (id !== sending && (turn.parts.size || turn.stopReason))),
			);
			transcript.update(visibleTurns, active, false);
			ui.requestRender();
		};
		const getTurn = (turnId: string): CloudTurn => turns.get(turnId) ?? { id: turnId, prompt: "", parts: new Map() };
		const monitor = async () => {
			for await (const event of client.events(chatSignal)) {
				if (chatSignal.aborted) return;
				if (event.kind === "notice") {
					statusText(event.message, true);
					ui.renderNow();
					continue;
				}
				if (event.kind === "state") {
					if (event.state === "running" || event.state === "requires_action") {
						if (!completed.has(event.turnId)) {
							active = event.turnId;
							statusText("Working in Devin Cloud…");
						}
					} else if (event.state === "idle") {
						completed.add(event.turnId);
						if (active === event.turnId) active = "";
						const turn = getTurn(event.turnId);
						turns.set(event.turnId, {
							...turn,
							stopReason:
								event.stopReason === "error"
									? "error"
									: event.stopReason === "cancelled"
										? "aborted"
										: undefined,
							errorMessage:
								event.stopReason === "error"
									? event.errorMessage || "Devin Cloud failed without reporting details."
									: undefined,
						});
						statusText("");
					}
					render();
					continue;
				}
				const turn = getTurn(event.turnId);
				turns.set(event.turnId, { ...turn, parts: new Map(turn.parts).set(event.partId, event.part) });
				// A reply can arrive before the prompt acknowledgement or before a
				// request times out; it still means the remote turn is running.
				if (!completed.has(event.turnId)) active = event.turnId;
				render();
			}
		};
		const send = async (text: string) => {
			const turnId = randomUUID();
			lastPrompt = { turnId, text };
			sending = turnId;
			statusText("Submitting to Devin Cloud…");
			try {
				await client.send(text, turnId, chatSignal);
				turns.set(turnId, { ...getTurn(turnId), prompt: text });
				// An idle update can arrive before the prompt acknowledgement.
				if (!completed.has(turnId)) {
					active = turnId;
					statusText("Working in Devin Cloud…");
				}
			} catch (error) {
				if (chatSignal.aborted) return;
				statusText(
					`${error instanceof Error ? error.message : "Devin Cloud request failed."} Check the session before resending.`,
					true,
				);
				if (!editor.getText()) editor.setText(text);
			} finally {
				sending = "";
				if (!chatSignal.aborted) render();
			}
		};
		const runOperation = async (run: (signal: AbortSignal) => Promise<void>) => {
			if (operation || next) throw new DevinCloudError("Wait for the current cloud command to finish.");
			const controller = new AbortController();
			operation = controller;
			const signal = AbortSignal.any([chatSignal, controller.signal]);
			try {
				await run(signal);
			} finally {
				operation = undefined;
			}
		};
		const showError = (error: unknown) => {
			if (!chatSignal.aborted) statusText(error instanceof Error ? error.message : "Devin Cloud error.", true);
		};
		const choose = (
			title: string,
			items: SelectItem[],
			current: string,
			select: (value: string) => Promise<void>,
		) => {
			const close = () => {
				picker?.hide();
				picker = undefined;
			};
			const menu = new SelectSubmenu(
				title,
				"",
				items.map(({ value, label, description }) => ({
					value,
					label: safeText(label.replace(/\s+/gu, " ").trim()),
					description: description && safeText(description.replace(/\s+/gu, " ").trim()),
				})),
				current,
				(value) => {
					close();
					void select(value).catch(showError);
				},
				close,
				undefined,
				{ searchable: true, getTerminalRows: () => ui.terminal.rows },
			);
			picker = ui.showOverlay(menu, { anchor: "bottom-center", width: "100%", maxHeight: "100%" });
		};
		const chooseConfig = async (id: string, title: string, value: string) => {
			const config = client.configOption(id);
			if (!config?.choices.length) throw new DevinCloudError(`Devin did not offer a selection for ${title}.`);
			const select = (value: string) =>
				runOperation(async (signal) => {
					if (sending || active) throw new DevinCloudError("Wait for the cloud session to be ready.");
					await client.setConfigOption(id, value, signal);
					const selected = client.configOption(id);
					if (selected?.value !== value)
						throw new DevinCloudError(`Devin did not confirm the ${title} selection.`);
					statusText(`${title}: ${selected.choices.find((choice) => choice.value === value)?.label ?? value}`);
				});
			if (value) await select(value);
			else choose(title, config.choices, config.value, select);
		};
		const modelOption = () => client.configOption("model") ?? client.configOption("devin_version");
		const chooseModel = (value = "") => chooseConfig(modelOption()?.id ?? "devin_version", "Model", value);
		const resume = (value: string): Promise<void> =>
			runOperation(async (signal) => {
				if (sending) throw new DevinCloudError("Wait for the current prompt to be submitted.");
				if (!value) {
					statusText("Loading Devin Cloud sessions…");
					const sessions = await client.listSessions(signal);
					signal.throwIfAborted();
					if (!sessions.length) throw new DevinCloudError("No other Devin Cloud sessions found.");
					statusText("");
					choose(
						"Resume Cloud Session",
						sessions.map(({ id, title }) => ({ value: id, label: title.trim() || id, description: id })),
						"",
						resume,
					);
					return;
				}
				const link = /^https:\/\/app\.devin\.ai\/sessions\/([\w-]+)\/?$/u.exec(value);
				const id = cloudId(link?.[1] ?? value);
				if (!id) throw new DevinCloudError("Use /resume <session-id> or paste a Devin session link.");
				if (id === client.sessionId) throw new DevinCloudError("This cloud session is already open.");
				statusText("Connecting to the selected cloud session…");
				const target = await client.resume(id, signal);
				if (signal.aborted) {
					target.close();
					return;
				}
				next = target;
				client.close();
			});
		const report = (title: string, load: (signal: AbortSignal) => string | Promise<string>) =>
			showUsageDialog(
				{ tui: ui, theme, keybindings: bindings, signal: chatSignal },
				async (signal) => safeText(await load(signal)),
				{ title, loading: "Loading…" },
			);
		const copyReply = async () => {
			for (const turn of [...turns.values()].reverse()) {
				const reply = safeText(
					[...turn.parts.values()].flatMap((part) => (part.kind === "markdown" ? [part.text] : [])).join("\n\n"),
				).trim();
				if (!reply) continue;
				await copyToClipboard(reply);
				if (!chatSignal.aborted) statusText("Copied last agent message to clipboard.");
				return;
			}
			throw new DevinCloudError("No agent messages to copy.");
		};
		const cancel = () => {
			if (!active && !sending) {
				statusText("No active cloud turn to cancel.");
				return;
			}
			client.cancel();
		};
		const commands: (BuiltinSlashCommand & { run?: (value: string) => void | Promise<void> })[] = [
			{
				name: "usage",
				description: "Show Devin quota and reported session cost",
				run: () =>
					report("Devin Usage", async (signal) => {
						const quota = await client.usageReport(signal);
						const cost = client.usage.cost;
						return `${quota}\n\nSession cost: ${cost ? `${cost.amount.toLocaleString()} ${cost.currency}` : "Not reported by Devin"}`;
					}),
			},
			{ name: "exit", description: "Disconnect from the cloud session", run: stop },
			{
				name: "model",
				description: "Select a Devin model",
				argumentHint: "[model-id]",
				run: chooseModel,
			},
			{
				name: "org",
				description: "Select a Devin organization",
				argumentHint: "[org-id]",
				run: (value) => chooseConfig("org_id", "Organization", value),
			},
			{
				name: "repo",
				description: "Select a repository for the Devin sandbox",
				argumentHint: "[repo-id]",
				run: (value) => chooseConfig("repos", "Repository", value),
			},
			{
				name: "platform",
				description: "Select the Devin sandbox platform",
				argumentHint: "[platform-id]",
				run: (value) => chooseConfig("platform", "Platform", value),
			},
			{
				name: "open",
				description: "Open the Devin session in a browser",
				run: () => {
					openBrowser(sessionUrl());
					statusText(sessionUrl());
				},
			},
			{ name: "cancel", description: "Cancel the active cloud turn", run: cancel },
			{ name: "copy", description: "Copy the last agent message", run: copyReply },
			{
				name: "hotkeys",
				description: "Show cloud keyboard shortcuts",
				run: () =>
					report("Cloud Keyboard Shortcuts", () => {
						const keys: [Keybinding, string][] = [
							["tui.input.submit", "Send a message"],
							["tui.input.newLine", "Insert a newline"],
							["tui.input.tab", "Complete a slash command"],
							["app.interrupt", "Cancel the active cloud turn"],
							["app.clear", "Clear the editor or disconnect when empty"],
							["app.exit", "Disconnect when the editor is empty"],
							["app.model.select", "Open the model selector"],
							["app.message.copy", "Copy the last agent message"],
							["app.tools.expand", "Toggle tool output"],
						];
						return keys
							.map(([key, description]) => [keyDisplayText(key), description])
							.filter(([keys]) => keys)
							.map((row) => row.join("  "))
							.join("\n");
					}),
			},
			{
				name: "name",
				description: "Set the cloud session title",
				argumentHint: "<title>",
				run: (value) =>
					runOperation(async (signal) => {
						if (!value || /[\r\n]/u.test(value)) throw new DevinCloudError("Use /name <title> on a single line.");
						await client.setTitle(value, signal);
						statusText(`Session name: ${client.title}`);
					}),
			},
			{
				name: "retry",
				description: "Resend the last prompt if Devin reported a failed turn",
				run: () => {
					if (operation || sending || active || next)
						throw new DevinCloudError("Wait for the cloud session to be ready.");
					if (!lastPrompt || turns.get(lastPrompt.turnId)?.stopReason !== "error") {
						throw new DevinCloudError("No failed cloud turn to retry.");
					}
					return send(lastPrompt.text);
				},
			},
			{
				name: "resume",
				description: "Resume another Devin Cloud session",
				argumentHint: "[session-id]",
				run: resume,
			},
			{
				name: "session",
				description: "Show the cloud session ID and resume command",
				run: () =>
					report("Cloud Session", () =>
						[
							client.title && `Name: ${client.title}`,
							`Session: ${client.sessionId}`,
							client.plan && `Account plan: ${client.plan}`,
							sessionUrl(),
							`Resume with ${resumeCommand()}`,
						]
							.filter(Boolean)
							.join("\n"),
					),
			},
			{
				name: "status",
				description: "Show cloud session settings and activity",
				run: () =>
					report("Cloud Status", () => {
						const settings = [
							["Model", modelOption()],
							["Organization", client.configOption("org_id")],
							["Repository", client.configOption("repos")],
							["Platform", client.configOption("platform")],
						] as const;
						return [
							`Session: ${client.title || client.sessionId}`,
							`Activity: ${sending ? "Submitting" : active ? "Working" : "Idle"}`,
							...settings.flatMap(([label, option]) =>
								option?.value
									? [
											`${label}: ${option.choices.find(({ value }) => value === option.value)?.label ?? option.value}`,
										]
									: [],
							),
						].join("\n");
					}),
			},
			{
				name: "context",
				description: "Show Devin's reported context window usage",
				run: () =>
					report("Cloud Context", () => {
						const { used, size } = client.usage;
						if (used !== undefined && size)
							return `${used.toLocaleString()} / ${size.toLocaleString()} tokens (${((used / size) * 100).toFixed(1)}%)`;
						if (used !== undefined) return `${used.toLocaleString()} tokens in context`;
						if (size) return `Context window: ${size.toLocaleString()} tokens`;
						return "Devin has not reported context window usage.";
					}),
			},
			{
				name: "init",
				description: "Generate an AGENTS.md guide in the cloud sandbox",
				argumentHint: "[instructions]",
			},
			{
				name: "review",
				description: "Ask the cloud agent to review the workspace changes",
				argumentHint: "[instructions]",
			},
		];
		const autocomplete = new CombinedAutocompleteProvider(commands, cwd);
		editor.setAutocompleteProvider({
			getSuggestions: (lines, line, column, context) =>
				/^\s*\/[\w-]*$/u.test((lines[line] ?? "").slice(0, column))
					? autocomplete.getSuggestions(lines, line, column, context)
					: Promise.resolve(null),
			applyCompletion: autocomplete.applyCompletion.bind(autocomplete),
			shouldTriggerFileCompletion: () => false,
		});
		editor.onSubmit = (text) => {
			const prompt = text.trim();
			if (!prompt) return;
			const match = /^\/([\w-]+)(?:\s+([\s\S]*))?$/u.exec(prompt);
			const command = match && commands.find(({ name }) => name === match[1]);
			if (command?.run) {
				const value = match?.[2] ?? "";
				if (value && !command.argumentHint) statusText(`Use /${command.name} without arguments.`, true);
				else {
					try {
						void Promise.resolve(command.run(value)).catch(showError);
					} catch (error) {
						showError(error);
					}
				}
				return;
			}
			if (sending || active || operation || next) {
				editor.setText(text);
				statusText("Wait for the cloud session to be ready.");
				return;
			}
			editor.addToHistory(prompt);
			void send(prompt);
		};
		editor.onAction("app.clear", () => {
			if (editor.getText()) editor.setText("");
			else stop();
		});
		editor.onAction("app.tools.expand", () => transcript.toggleExpanded());
		editor.onAction("app.model.select", () => void chooseModel().catch(showError));
		editor.onAction("app.message.copy", () => void copyReply().catch(showError));
		editor.onCtrlD = stop;
		editor.onEscape = () => {
			if (operation) operation.abort(new DevinCloudError("Cloud command cancelled."));
			else if (active || sending) {
				try {
					cancel();
				} catch (error) {
					showError(error);
				}
			}
		};

		ui.start();
		try {
			themes.apply();
			const stopped = new Promise<void>((resolve) => {
				if (chatSignal.aborted) resolve();
				else chatSignal.addEventListener("abort", () => resolve(), { once: true });
			});
			while (!chatSignal.aborted) {
				const watching = monitor().catch(showError);
				await Promise.race([client.closed, stopped]);
				await watching;
				if (chatSignal.aborted || !next) break;
				client = next;
				next = undefined;
				turns.clear();
				completed.clear();
				active = "";
				lastPrompt = undefined;
				transcript.clear();
				editor.setText("");
				heading.invalidate();
				statusText("");
			}
		} finally {
			stop();
			picker?.hide();
			themes.dispose();
			ui.stop();
		}
	} finally {
		next?.close();
		client.close();
	}
}
