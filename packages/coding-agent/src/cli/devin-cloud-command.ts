import { randomUUID } from "node:crypto";
import { CombinedAutocompleteProvider, setKeybindings, stripTerminalSequences } from "@nanopi/pi-tui";
import type { CloudTurn } from "../cloud/chat.ts";
import { connectDevinCloud, DevinCloudError, type DevinCloudOptions } from "../cloud/devin.ts";
import { APP_NAME, getAgentDir } from "../config.ts";
import { KeybindingsManager } from "../core/keybindings.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { CloudTranscript } from "../modes/interactive/components/cloud-transcript.ts";
import { createInteractiveComposer } from "../modes/interactive/components/custom-editor.ts";
import { ThemedText } from "../modes/interactive/components/themed-text.ts";
import { getMarkdownTheme, theme } from "../modes/interactive/theme/theme.ts";
import { InteractiveThemeController } from "../modes/interactive/theme/theme-controller.ts";
import { createInteractiveTui } from "../modes/interactive/tui-renderer.ts";

export async function runDevinCloud(options: DevinCloudOptions, signal: AbortSignal): Promise<void> {
	if (!process.stdin.isTTY || !process.stdout.isTTY)
		throw new DevinCloudError("Cloud chat requires an interactive terminal.");
	const client = await connectDevinCloud(signal);
	try {
		process.stderr.write(`Connecting to Devin Cloud…\n`);
		const { id } = await client.open(options, signal);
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
		const resumeCommand = `${APP_NAME} cloud --provider devin --resume ${id}`;
		const heading = new ThemedText(
			() =>
				theme.fg(
					"dim",
					`Devin Cloud${client.plan ? ` · ${safeText(client.plan)}` : ""}\nResume with ${resumeCommand}`,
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
		const autocomplete = new CombinedAutocompleteProvider(
			[
				{ name: "session", description: "Show the cloud session ID and resume command" },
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
				{ name: "exit", description: "Disconnect from the cloud session" },
			],
			cwd,
		);
		editor.setAutocompleteProvider({
			getSuggestions: (lines, line, column, context) =>
				/^\s*\/[\w-]*$/u.test((lines[line] ?? "").slice(0, column))
					? autocomplete.getSuggestions(lines, line, column, context)
					: Promise.resolve(null),
			applyCompletion: autocomplete.applyCompletion.bind(autocomplete),
			shouldTriggerFileCompletion: () => false,
		});

		const controller = new AbortController();
		const chatSignal = AbortSignal.any([signal, controller.signal]);
		const turns = new Map<string, CloudTurn>();
		const completed = new Set<string>();
		let active = "";
		let sending = "";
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
		editor.onSubmit = (text) => {
			const prompt = text.trim();
			if (!prompt) return;
			if (prompt === "/exit") {
				stop();
				return;
			}
			if (prompt === "/session") {
				statusText(resumeCommand);
				return;
			}
			if (sending || active) {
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
		editor.onCtrlD = stop;
		editor.onEscape = () => statusText("Devin Cloud cannot be cancelled from here yet.");

		ui.start();
		try {
			themes.apply();
			const stopped = Promise.race([
				client.closed,
				new Promise<void>((resolve) => {
					if (chatSignal.aborted) resolve();
					else chatSignal.addEventListener("abort", () => resolve(), { once: true });
				}),
			]);
			const watching = monitor().catch((error: unknown) => {
				if (!chatSignal.aborted) statusText(error instanceof Error ? error.message : "Devin Cloud error.", true);
			});
			await stopped;
			await watching;
		} finally {
			stop();
			themes.dispose();
			ui.stop();
		}
	} finally {
		client.close();
	}
}
