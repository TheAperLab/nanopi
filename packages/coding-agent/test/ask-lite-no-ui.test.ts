// Regression for issue #1026: a headless ask_user_question used to enqueue on
// the webui bridge even when no server was listening, so print-mode turns never
// settled even after abort. The tool now fails fast and honours its signal.
import { extraBridge } from "@nanopi/pi-extra";
import { describe, expect, test } from "vitest";
import type { ModuleToolsSurface } from "../src/core/modules/types.ts";
import { registerAskUserQuestionTool } from "../src/modules/ask-lite/ask-user-question.ts";
import type { QuestionParams } from "../src/modules/ask-lite/tool/types.ts";

type ToolResult = { content: Array<{ text: string }>; details: Record<string, unknown> };
type ToolDef = {
	execute(
		id: string,
		params: QuestionParams,
		signal: AbortSignal,
		onUpdate: undefined,
		ctx: unknown,
	): Promise<ToolResult>;
};

const PARAMS: QuestionParams = {
	questions: [
		{
			question: "Which target?",
			header: "Target",
			options: [
				{ label: "web", description: "" },
				{ label: "node", description: "" },
			],
		},
	],
};

function harness(): { tool: ToolDef; controller: AbortController } {
	let registered: ToolDef | undefined;
	const pi = {
		events: { emit: () => undefined },
		registerTool: (definition: ToolDef) => {
			registered = definition;
		},
	} as unknown as ModuleToolsSurface;
	registerAskUserQuestionTool(pi);
	if (!registered) throw new Error("tool was not registered");
	const controller = new AbortController();
	return {
		tool: {
			execute: (...args) => registered!.execute(...args),
		},
		controller,
	};
}

describe("ask_user_question without a UI", () => {
	test("fails immediately in print mode with no server listening", async () => {
		const previous = extraBridge.webuiServerActive;
		extraBridge.webuiServerActive = false;
		try {
			const { tool, controller } = harness();
			const result = await tool.execute("call-1", PARAMS, controller.signal, undefined, {});
			expect(result.details).toMatchObject({ cancelled: true, error: "no_ui" });
			expect(result.content[0]?.text).toContain("UI not available");
		} finally {
			extraBridge.webuiServerActive = previous;
		}
	});

	test("an abort settles a bridge wait that has no answer", async () => {
		const previous = extraBridge.webuiServerActive;
		extraBridge.webuiServerActive = true;
		try {
			const { tool, controller } = harness();
			const ctx = {
				mode: "webui",
				hasUI: false,
				ui: {},
				signal: controller.signal,
				sessionManager: { getSessionId: () => "test" },
			};
			const pending = tool.execute("call-2", PARAMS, controller.signal, undefined, ctx);
			await new Promise((resolve) => setTimeout(resolve, 0));
			const settled = pending.then(() => true);
			controller.abort();
			const resolved = await Promise.race([
				settled,
				new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300)),
			]);
			expect(resolved).toBe(true);
			const result = await pending;
			expect(result.details).toMatchObject({ cancelled: true, error: "no_ui" });
			expect(result.content[0]?.text).toContain("question cancelled");
		} finally {
			extraBridge.webuiServerActive = previous;
			extraBridge.clearSessionPrompts("test");
		}
	});
});
