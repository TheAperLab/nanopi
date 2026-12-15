import { describe, expect, test } from "vitest";
import { ExtraBridge, extraBridge } from "../src/bridge.ts";
import { createExtraExtension } from "../src/extension.ts";
import type { ExtraExtensionAPI, ExtraExtensionContext } from "../src/extension-api.ts";
import {
	formatIdeContext,
	IDE_CONTEXT_SECTION,
	MAX_IDE_CONTEXT_FILES,
	normalizeIdeContext,
} from "../src/ide-context.ts";

// The editor's open-file snapshot arrives over `/ide/context` as arbitrary JSON
// and is rendered into the prompt as its own section.

describe("ide context snapshot", () => {
	test("keeps the posted order, drops blanks and duplicates, caps the list", () => {
		const snapshot = normalizeIdeContext({
			files: ["src/a.ts", " ", "src/a.ts", "src/b.ts"],
			active: "src/b.ts",
		});
		expect(snapshot).toEqual({ files: ["src/a.ts", "src/b.ts"], active: "src/b.ts" });
		const many = Array.from({ length: MAX_IDE_CONTEXT_FILES + 3 }, (_, index) => `f${index}.ts`);
		expect(normalizeIdeContext({ files: many })?.files).toHaveLength(MAX_IDE_CONTEXT_FILES);
	});

	test("an active name the list does not carry is dropped", () => {
		expect(normalizeIdeContext({ files: ["src/a.ts"], active: "src/gone.ts" })).toEqual({ files: ["src/a.ts"] });
	});

	test("a body with no usable file clears the snapshot", () => {
		expect(normalizeIdeContext(undefined)).toBeUndefined();
		expect(normalizeIdeContext({ files: [] })).toBeUndefined();
		expect(normalizeIdeContext({ files: "src/a.ts" })).toBeUndefined();
		expect(normalizeIdeContext({ files: [1, null] })).toBeUndefined();
	});

	test("renders the list with the active file marked", () => {
		const text = formatIdeContext({ files: ["src/a.ts", "src/b.ts"], active: "src/b.ts" });
		expect(text.split("\n")).toEqual([
			"Files the user has open in their editor, active file first, then editor tab order:",
			"- src/a.ts",
			"- src/b.ts (active)",
		]);
	});

	test("the bridge holds one snapshot and a clearing post empties it", () => {
		const bridge = new ExtraBridge();
		expect(bridge.ideContext()).toBeUndefined();
		expect(bridge.setIdeContext({ files: ["src/a.ts"] })).toEqual({ files: ["src/a.ts"] });
		expect(bridge.ideContext()).toEqual({ files: ["src/a.ts"] });
		expect(bridge.setIdeContext({ files: [] })).toBeUndefined();
		expect(bridge.ideContext()).toBeUndefined();
		expect(IDE_CONTEXT_SECTION).toBe("ide_context");
	});
});

describe("ide context in the prompt", () => {
	/** The handler map the factory registers into, plus a before_agent_start call. */
	function mount(): {
		run: () => { sections?: Record<string, string> };
	} {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const api = {
			registerFlag: () => undefined,
			registerCommand: () => undefined,
			on: (event: string, handler: (payload: unknown, ctx: unknown) => unknown) => {
				handlers.set(event, handler);
			},
			registerProvider: () => undefined,
			getAllTools: () => [],
			getActiveTools: () => [],
			setActiveTools: () => undefined,
			getFlag: () => undefined,
		} as unknown as ExtraExtensionAPI;
		createExtraExtension(api);
		return {
			run: () => {
				const options: { sections?: Record<string, string> } = {};
				const ctx = { mode: "webui", hasUI: false, cwd: "/w" } as unknown as ExtraExtensionContext;
				handlers.get("before_agent_start")?.({ type: "before_agent_start", systemPromptOptions: options }, ctx);
				return options;
			},
		};
	}

	test("a posted snapshot becomes its own prompt section, and clearing it removes the section", () => {
		const mount1 = mount();
		extraBridge.setIdeContext({ files: ["src/a.ts", "src/b.ts"], active: "src/b.ts" });
		const withContext = mount1.run();
		expect(withContext.sections?.[IDE_CONTEXT_SECTION]).toContain("- src/b.ts (active)");
		expect(withContext.sections?.[IDE_CONTEXT_SECTION]).toContain("- src/a.ts");

		extraBridge.setIdeContext({ files: [] });
		expect(mount1.run().sections?.[IDE_CONTEXT_SECTION]).toBeUndefined();
	});
});
