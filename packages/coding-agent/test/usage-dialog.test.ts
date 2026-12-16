import { setImmediate } from "node:timers/promises";
import { Text, TuiMainScreen } from "@nanopi/pi-tui";
import { expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { ModuleApi, ModuleCommandContext, ModuleUIContext } from "../src/core/modules/types.ts";
import { createDialogQueue } from "../src/modes/interactive/extension-dialog-queue.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { registerUsage } from "../src/modules/builtin-commands/usage.ts";
import { showUsageDialog } from "../src/modules/builtin-commands/usage-dialog.ts";

initTheme();

function terminalContext(columns: number, rows: number, keybindings = new KeybindingsManager()) {
	const terminal = new VirtualTerminal(columns, rows);
	const tui = new TuiMainScreen(terminal);
	const enqueueDialog = createDialogQueue();
	const { showExtensionCustom } = InteractiveMode.prototype as unknown as {
		showExtensionCustom: ModuleUIContext["custom"];
	};
	const showCustom = showExtensionCustom.bind({
		editor: { getText: () => "" },
		keybindings,
		ui: tui,
	});
	const custom: ModuleUIContext["custom"] = (factory, options) => enqueueDialog(() => showCustom(factory, options));
	const ui = { custom, notify: vi.fn<ModuleUIContext["notify"]>() };
	tui.start();
	return { terminal, tui, ui };
}

it("opens /usage as an overlay with distinct ChatGPT and Codex rows and scrolls on a narrow terminal", async () => {
	vi.stubEnv("OPENCODE_GO_WORKSPACE_ID", undefined);
	vi.stubEnv("OPENCODE_GO_AUTH_COOKIE", undefined);
	const { terminal, tui, ui } = terminalContext(100, 24);
	const registerCommand = vi.fn<ModuleApi["registerCommand"]>();
	registerUsage({ registerCommand } as unknown as ModuleApi);
	const [name, { handler }] = registerCommand.mock.calls[0];
	expect(name).toBe("usage");
	const getProviderAuth = vi.fn(async () => undefined);
	const ctx = {
		mode: "tui",
		hasUI: true,
		ui,
		getAgentDir: () => "/nonexistent",
		modelRegistry: { getProviderAuth, listCredentials: async () => [{ providerId: "openai", type: "oauth" }] },
	} as unknown as ModuleCommandContext;
	try {
		const command = handler("", ctx);
		await terminal.waitForRender();
		const screen = terminal.getViewport().join("\n");
		expect(screen).toContain("Subscription Usage");
		expect(screen).toContain("Sign in with ChatGPT: login stored; view usage at https://chatgpt.com/settings/usage");
		expect(screen).toContain("OpenAI Codex: not signed in");
		expect(getProviderAuth).not.toHaveBeenCalledWith("openai");
		expect(ui.notify).not.toHaveBeenCalled();

		terminal.resize(42, 10);
		await terminal.waitForRender();
		expect(terminal.getViewport().join("\n")).not.toContain("Devin CLI");
		terminal.sendInput("\x1b[6~");
		await terminal.waitForRender();
		terminal.sendInput("\x1b[6~");
		await terminal.waitForRender();
		expect(terminal.getViewport().join("\n")).toContain("Devin CLI");

		terminal.sendInput("\x1b");
		await command;
		expect(tui.hasOverlay()).toBe(false);
	} finally {
		tui.stop();
	}
});

it("shows loading immediately and aborts the report when the dialog is closed", async () => {
	const keybindings = new KeybindingsManager({ "tui.select.cancel": "q" });
	const { terminal, tui, ui } = terminalContext(44, 10, keybindings);
	const report = Promise.withResolvers<string>();
	let requestSignal: AbortSignal | undefined;
	try {
		const command = showUsageDialog({ ui, signal: undefined }, (signal) => {
			requestSignal = signal;
			return report.promise;
		});
		await terminal.waitForRender();
		expect(terminal.getViewport().join("\n")).toContain("Checking subscription quotas");
		expect(terminal.getViewport().join("\n")).toContain("Q to close");
		terminal.sendInput("q");
		await command;
		expect(requestSignal?.aborted).toBe(true);
		expect(tui.hasOverlay()).toBe(false);
		report.resolve("a result after closing");
	} finally {
		tui.stop();
	}
});

// PR #73: a host abort must settle the dialog without user input or a quota response.
it("closes only the usage overlay when the host aborts while loading", async () => {
	const { terminal, tui, ui } = terminalContext(80, 24);
	const host = new AbortController();
	const report = Promise.withResolvers<string>();
	const load = vi.fn((_signal: AbortSignal) => report.promise);
	try {
		const command = showUsageDialog({ ui, signal: host.signal }, load);
		await terminal.waitForRender();
		expect(terminal.getViewport().join("\n")).toContain("Checking subscription quotas");
		const other = tui.showOverlay(new Text("Other overlay", 0, 0));

		host.abort();

		await expect(Promise.race([command, setImmediate("still open")])).resolves.toBeUndefined();
		expect(load.mock.calls[0]?.[0].aborted).toBe(true);
		expect(other.isFocused()).toBe(true);
		other.hide();
		expect(tui.hasOverlay()).toBe(false);
	} finally {
		tui.stop();
	}
});

it("skips the usage overlay if the host aborts before its queued factory runs", async () => {
	const { tui, ui } = terminalContext(80, 24);
	const host = new AbortController();
	const load = vi.fn(async () => "unused report");
	try {
		const other = tui.showOverlay(new Text("Other overlay", 0, 0));
		const command = showUsageDialog({ ui, signal: host.signal }, load);
		host.abort();

		await expect(Promise.race([command, setImmediate("still open")])).resolves.toBeUndefined();
		expect(load).not.toHaveBeenCalled();
		expect(other.isFocused()).toBe(true);
		other.hide();
		expect(tui.hasOverlay()).toBe(false);
	} finally {
		tui.stop();
	}
});

it("does not queue a usage overlay for an already aborted host signal", async () => {
	const custom = vi.fn(() => {
		throw new Error("the host should not be called");
	});
	const load = vi.fn(async () => "unused report");

	await showUsageDialog({ ui: { custom }, signal: AbortSignal.abort() }, load);

	expect(custom).not.toHaveBeenCalled();
	expect(load).not.toHaveBeenCalled();
});
