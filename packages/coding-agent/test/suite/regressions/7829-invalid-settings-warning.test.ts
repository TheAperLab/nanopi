import { Container } from "@nanopi/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentSessionRuntimeDiagnostic } from "../../../src/core/agent-session-services.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createHarness } from "../harness.ts";

function render(container: Container): string {
	return container.children.flatMap((child) => child.render(120)).join("\n");
}

describe("issue #7829 invalid settings warning", () => {
	beforeAll(() => initTheme());

	it("renders startup diagnostics inside the transcript", async () => {
		const harness = await createHarness();
		const previousOffline = process.env.NANOPI_OFFLINE;
		process.env.NANOPI_OFFLINE = "1";
		try {
			const chatContainer = new Container();
			const startupDiagnostics: AgentSessionRuntimeDiagnostic[] = [
				{
					type: "warning",
					message: "Invalid settings file /tmp/settings.json: malformed JSON",
				},
			];
			const context = {
				init: vi.fn(async () => {}),
				options: { startupDiagnostics },
				chatContainer,
				outputPad: 1,
				ui: { requestRender: vi.fn() },
				version: "test",
				showWarning: (InteractiveMode.prototype as unknown as { showWarning(message: string): void }).showWarning,
				session: harness.session,
				keybindings: { getLoadError: () => undefined },
				checkForPackageUpdates: vi.fn().mockResolvedValue([]),
				checkTmuxKeyboardSetup: vi.fn().mockResolvedValue(undefined),
				// Offline startup re-checks provider auth; keep it off the network for this render-only test.
				refreshAvailability: vi.fn(async () => {}),
				maybeWarnAboutAnthropicSubscriptionAuth: vi.fn(),
				getUserInput: vi.fn(() => new Promise<string>(() => {})),
			};
			const run = (InteractiveMode.prototype as unknown as { run(this: typeof context): Promise<void> }).run;

			void run.call(context);

			await vi.waitFor(() => {
				expect(render(chatContainer)).toContain(
					"Warning: Invalid settings file /tmp/settings.json: malformed JSON",
				);
			});
		} finally {
			if (previousOffline === undefined) delete process.env.NANOPI_OFFLINE;
			else process.env.NANOPI_OFFLINE = previousOffline;
			harness.cleanup();
		}
	});
});

describe("invalid keybindings.json warning", () => {
	beforeAll(() => initTheme());

	it("renders the keybindings load error inside the transcript", async () => {
		const harness = await createHarness();
		const previousOffline = process.env.NANOPI_OFFLINE;
		process.env.NANOPI_OFFLINE = "1";
		try {
			const chatContainer = new Container();
			const keybindingsError = "Invalid keybindings file /tmp/keybindings.json: expected a JSON object";
			const context = {
				init: vi.fn(async () => {}),
				options: {},
				chatContainer,
				outputPad: 1,
				ui: { requestRender: vi.fn() },
				version: "test",
				showWarning: (InteractiveMode.prototype as unknown as { showWarning(message: string): void }).showWarning,
				session: harness.session,
				keybindings: { getLoadError: () => keybindingsError },
				checkForPackageUpdates: vi.fn().mockResolvedValue([]),
				checkTmuxKeyboardSetup: vi.fn().mockResolvedValue(undefined),
				refreshAvailability: vi.fn(async () => {}),
				maybeWarnAboutAnthropicSubscriptionAuth: vi.fn(),
				getUserInput: vi.fn(() => new Promise<string>(() => {})),
			};
			const run = (InteractiveMode.prototype as unknown as { run(this: typeof context): Promise<void> }).run;

			void run.call(context);

			await vi.waitFor(() => {
				expect(render(chatContainer)).toContain(`Warning: ${keybindingsError}`);
			});
		} finally {
			if (previousOffline === undefined) delete process.env.NANOPI_OFFLINE;
			else process.env.NANOPI_OFFLINE = previousOffline;
			harness.cleanup();
		}
	});
});
