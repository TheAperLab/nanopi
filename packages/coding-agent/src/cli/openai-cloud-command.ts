import { setTimeout as delay } from "node:timers/promises";
import {
	CombinedAutocompleteProvider,
	setCapabilityOverrides,
	setKeybindings,
	stripTerminalSequences,
} from "@nanopi/pi-tui";
import type { CloudTurn } from "../cloud/chat.ts";
import { applyCloudItem, connectOpenAICloud, OpenAICloudError, openAICloudError } from "../cloud/openai.ts";
import { CloudRpcError } from "../cloud/openai-grpc.ts";
import { detectGitHubRepository } from "../cloud/repository.ts";
import { APP_NAME, getAgentDir } from "../config.ts";
import { KeybindingsManager } from "../core/keybindings.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { CloudTranscript } from "../modes/interactive/components/cloud-transcript.ts";
import { createInteractiveComposer } from "../modes/interactive/components/custom-editor.ts";
import { ThemedText } from "../modes/interactive/components/themed-text.ts";
import { getMarkdownTheme, theme } from "../modes/interactive/theme/theme.ts";
import { InteractiveThemeController } from "../modes/interactive/theme/theme-controller.ts";
import { createInteractiveTui } from "../modes/interactive/tui-renderer.ts";

export async function runOpenAICloud(options: { env?: string; resume?: string }, signal: AbortSignal): Promise<void> {
	const client = await connectOpenAICloud(signal);
	try {
		if (!process.stdin.isTTY || !process.stdout.isTTY)
			throw new OpenAICloudError("Cloud chat requires an interactive terminal.");
		process.stderr.write("Connecting to OpenAI Cloud…\n");
		const cwd = process.cwd();
		const repo = options.env || options.resume ? undefined : await detectGitHubRepository(cwd, signal);
		const { id, model } = await client.open({ ...options, repo }, signal);
		const settings = SettingsManager.create(cwd, undefined, { projectTrusted: false });
		const bindings = KeybindingsManager.create();
		setKeybindings(bindings);
		setCapabilityOverrides(settings.getTerminalCapabilityOverrides());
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
			stripTerminalSequences(text)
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
		const resumeCommand = `${APP_NAME} cloud --provider openai --resume ${id}`;
		const heading = new ThemedText(
			() => theme.fg("dim", `OpenAI Cloud${model ? ` · ${safeText(model)}` : ""}\nResume with ${resumeCommand}`),
			outputPad,
			1,
		);
		const status = new ThemedText(() => "", outputPad, 0);
		ui.addChild(heading);
		ui.addChild(transcript);
		ui.addChild(status);
		ui.addChild(editor);
		ui.setFocus(editor);
		// `/init` and `/review` are the cloud agent's own commands; they pass
		// through as prompts, so they are advertised here and not handled locally.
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
		let hasHistory = Boolean(options.resume);
		const turns = new Map<string, CloudTurn>();
		let active = "";
		let sending = false;
		let connected = false;
		const completed = new Set<string>();
		const hydrated = new Map<string, Set<string>>();
		const liveItems = new Map<string, Set<string>>();
		const stop = () => controller.abort();
		const statusText = (text: string, error = false) => {
			status.setBuild(() => theme.fg(error ? "error" : "muted", safeText(text)));
			ui.requestRender();
		};
		const render = () => {
			transcript.update(new Map([...turns].filter(([, turn]) => turn.prompt)), active, false);
			ui.requestRender();
		};
		const synchronize = async () => {
			const snapshot = await client.readHistory(id, chatSignal);
			for (const [turnId, turn] of snapshot.turns) {
				const previous = turns.get(turnId);
				turns.set(turnId, { ...turn, prompt: turn.prompt || previous?.prompt || "" });
				hydrated.set(turnId, new Set(turn.parts.keys()));
				if (turnId !== snapshot.active) completed.add(turnId);
			}
			if (snapshot.active && !completed.has(snapshot.active)) active = snapshot.active;
			else if (completed.has(active)) active = "";
			render();
		};
		const getTurn = (turnId: string): CloudTurn => turns.get(turnId) ?? { id: turnId, prompt: "", parts: new Map() };
		const monitor = async () => {
			while (!chatSignal.aborted) {
				try {
					if (hasHistory) await synchronize();
					for await (const event of client.events(id, chatSignal, () => {
						connected = true;
						statusText(active ? "Working in OpenAI Cloud…" : "");
					})) {
						if (event.kind === "input-request") {
							statusText("Open this session at chatgpt.com/codex to respond to the pending request.");
						} else if (event.kind === "turn") {
							const info = event.turn;
							if (info.status === 4 && !completed.has(info.id)) {
								hasHistory = true;
								active = info.id;
								statusText("Working in OpenAI Cloud…");
							} else if (info.status !== 4) {
								completed.add(info.id);
								if (active === info.id) active = "";
								turns.set(info.id, {
									...getTurn(info.id),
									stopReason: info.status === 2 ? "aborted" : info.status === 3 ? "error" : undefined,
									errorMessage: info.error || undefined,
								});
								statusText("");
								await synchronize();
							}
						} else if (event.turnId && !completed.has(event.turnId)) {
							const turn = getTurn(event.turnId);
							if (event.kind === "item") {
								turns.set(turn.id, applyCloudItem(turn, event.item));
								if ("id" in event.item) {
									let items = liveItems.get(turn.id);
									if (!items) {
										items = new Set();
										liveItems.set(turn.id, items);
									}
									items.add(event.item.id);
								}
							} else if (
								event.itemId &&
								!hydrated.get(turn.id)?.has(event.itemId) &&
								!liveItems.get(turn.id)?.has(event.itemId)
							) {
								const previous = turn.parts.get(event.itemId);
								turns.set(
									turn.id,
									applyCloudItem(turn, {
										id: event.itemId,
										part: {
											kind: "markdown",
											text: (previous?.kind === "markdown" ? previous.text : "") + event.delta,
										},
									}),
								);
							}
						}
						render();
					}
				} catch (error) {
					if (chatSignal.aborted) return;
					if (
						error instanceof CloudRpcError &&
						(error.status === "16" || error.status === "7" || error.status === "12")
					) {
						connected = false;
						statusText(`${openAICloudError(error)} ${resumeCommand}`, true);
						return;
					}
				}
				connected = false;
				if (!chatSignal.aborted) {
					statusText("Reconnecting to OpenAI Cloud…");
					await delay(1500, undefined, { signal: chatSignal });
				}
			}
		};
		const send = async (text: string) => {
			sending = true;
			statusText("Submitting to OpenAI Cloud…");
			try {
				const turn = await client.send(id, text, chatSignal);
				hasHistory = true;
				turns.set(turn.id, { ...getTurn(turn.id), prompt: text });
				if (!completed.has(turn.id)) {
					active = turn.id;
					statusText("Working in OpenAI Cloud…");
				}
				render();
			} catch (error) {
				if (chatSignal.aborted) return;
				statusText(
					`${openAICloudError(error)} The prompt may have reached the server. Check the session before resending.`,
					true,
				);
				if (!editor.getText()) editor.setText(text);
			} finally {
				sending = false;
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
			if (!connected || sending || active) {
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
		editor.onEscape = () => {
			if (active)
				void client.interrupt(id, active, chatSignal).catch((error: unknown) => {
					if (!chatSignal.aborted) statusText(openAICloudError(error), true);
				});
		};

		ui.start();
		try {
			themes.apply();
			const stopped = new Promise<void>((resolve) => {
				if (chatSignal.aborted) resolve();
				else chatSignal.addEventListener("abort", () => resolve(), { once: true });
			});
			const watching = monitor().catch((error: unknown) => {
				if (!chatSignal.aborted) statusText(openAICloudError(error), true);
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
