import { setKeybindings, type TUI } from "@nanopi/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { ModelSelectorComponent } from "../src/modes/interactive/components/model-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

function createFakeTui(): TUI {
	return { requestRender: () => {} } as unknown as TUI;
}

/** PageUp/PageDown as the terminal sends them (xterm CSI 5~/6~). */
const PAGE_UP = "\u001b[5~";
const PAGE_DOWN = "\u001b[6~";

describe("model selector", () => {
	let harness: Harness | undefined;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it("keeps the current model marked while browsing", async () => {
		harness = await createHarness({
			models: [
				{ id: "current-model", name: "Current Model", reasoning: true },
				{ id: "browsed-model", name: "Browsed Model", reasoning: true },
			],
		});
		const currentModel = harness.getModel("current-model")!;
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			currentModel,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
		);

		const getModelRow = (id: string): string | undefined =>
			stripAnsi(selector.render(120).join("\n"))
				.split("\n")
				.find((line) => line.includes(`${id} [`))
				?.trimEnd();

		expect(getModelRow("current-model")).toBe(`→ ✓ current-model [${currentModel.provider}]`);
		selector.handleInput("\x1b[B");
		expect(getModelRow("current-model")).toBe(`  ✓ current-model [${currentModel.provider}]`);
		expect(getModelRow("browsed-model")).toBe(`→   browsed-model [${currentModel.provider}]`);
		selector.dispose();
	});

	// #12676
	it("continues the search term from /model <term> when typing", async () => {
		harness = await createHarness({
			models: [{ id: "alpha-1" }, { id: "alpha-2" }, { id: "beta-1" }],
		});
		const onSelect = vi.fn();
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			undefined,
			harness.session.modelRuntime,
			[],
			onSelect,
			() => {},
			"alpha",
		);

		selector.handleInput("-");
		selector.handleInput("2");
		expect(selector.getSearchInput().getValue()).toBe("alpha-2");

		selector.handleInput("\r");
		expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "alpha-2" }));
		selector.dispose();
	});

	it("uses the configured save binding", async () => {
		setKeybindings(new KeybindingsManager({ "app.models.save": "ctrl+r" }));
		harness = await createHarness();
		const currentModel = harness.getModel()!;
		const saveDefault = vi.fn();
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			currentModel,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
			undefined,
			saveDefault,
		);

		expect(stripAnsi(selector.render(120).join("\n"))).toContain("Ctrl+R to set as default");
		selector.handleInput("\x13");
		expect(saveDefault).not.toHaveBeenCalled();
		selector.handleInput("\x12");
		expect(saveDefault).toHaveBeenCalledWith(currentModel);
	});

	it("re-checks credentials when an empty list is told to", async () => {
		setKeybindings(new KeybindingsManager({ "app.models.refreshCredentials": "ctrl+r" }));
		harness = await createHarness();
		const runtime = harness.session.modelRuntime;
		// The picker opens before the catalog refresh lands, so the list starts empty.
		runtime.getAvailableSnapshot = () => [];
		vi.spyOn(runtime, "refresh").mockResolvedValue({ aborted: false, errors: new Map() });
		const refreshAvailability = vi.fn(async () => {
			await runtime.refresh({ allowNetwork: false });
		});

		const selector = new ModelSelectorComponent(
			createFakeTui(),
			undefined,
			runtime,
			[],
			() => {},
			() => {},
			undefined,
			undefined,
			undefined,
			refreshAvailability,
		);

		expect(stripAnsi(selector.render(120).join("\n"))).toContain("No models from a configured provider");
		expect(stripAnsi(selector.render(120).join("\n"))).toContain("ctrl+r re-check credentials");

		selector.handleInput("\x12");
		await vi.waitFor(() => expect(refreshAvailability).toHaveBeenCalledOnce());
		selector.dispose();
	});

	it("lists every catalog that failed to refresh", async () => {
		harness = await createHarness();
		vi.spyOn(harness.session.modelRuntime, "refresh").mockResolvedValue({
			aborted: false,
			errors: new Map([
				["openai", new Error("unavailable")],
				["anthropic", new Error("unavailable")],
			]),
		});

		const selector = new ModelSelectorComponent(
			createFakeTui(),
			harness.getModel(),
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
		);

		await vi.waitFor(() => {
			const rendered = stripAnsi(selector.render(120).join("\n"));
			expect(rendered).toContain("Could not refresh 2 model catalogs (openai, anthropic); showing cached models.");
		});
	});

	it("keeps the selected row while arrowing inside an unchanged search query", async () => {
		harness = await createHarness({
			models: [
				{ id: "model-openai", name: "OpenAI", reasoning: true },
				{ id: "model-anthropic", name: "Anthropic", reasoning: true },
				{ id: "model-google", name: "Google", reasoning: true },
			],
		});
		const selected = vi.fn();
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			harness.getModel("model-openai")!,
			harness.session.modelRuntime,
			[],
			selected,
			() => {},
		);

		for (const character of "o") selector.handleInput(character);
		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[D");
		selector.handleInput("\r");

		expect(selected).toHaveBeenCalledWith(harness.getModel("model-anthropic"));
		selector.dispose();
	});

	it("moves the selection by a window on PageUp/PageDown", async () => {
		harness = await createHarness({
			models: Array.from({ length: 20 }, (_, index) => ({
				id: `model-${String(index).padStart(2, "0")}`,
				name: `Model ${index}`,
				reasoning: true,
			})),
		});
		const currentModel = harness.getModel("model-00")!;
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			currentModel,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
		);

		const selectedRow = (): string | undefined =>
			stripAnsi(selector.render(120).join("\n"))
				.split("\n")
				.find((line) => line.startsWith("→"));

		// A detached TUI has no terminal height, so one page is the fixed 10-row budget.
		selector.handleInput(PAGE_DOWN);
		expect(selectedRow()).toContain("model-10");

		selector.handleInput(PAGE_UP);
		expect(selectedRow()).toContain("model-00");
		selector.dispose();
	});
});
