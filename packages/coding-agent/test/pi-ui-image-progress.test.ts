import { tmpdir } from "node:os";
import { TuiMainScreen } from "@nanopi/pi-tui";
import { describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { loadModules } from "../src/core/modules/registry.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { installExternalToolRenderers } from "../src/modules/pi-ui/src/tools.ts";

const toolName = "generate_image";
const summary = "Generated an image (image/webp) with (auto model).";

describe("pi-ui image generation progress", () => {
	it.each([false, true])("replaces Running in place when the result arrives (error: %s)", async (isError) => {
		initTheme();
		const { modules } = await loadModules(
			[{ name: "image-progress-test", factory: installExternalToolRenderers }],
			tmpdir(),
		);
		const rowRenderers = modules[0]!.toolRowRenderers![0]!(toolName, () => undefined);
		const terminal = new VirtualTerminal(95, 8);
		const tui = new TuiMainScreen(terminal);
		const component = new ToolExecutionComponent(
			toolName,
			"call-1",
			{ prompt: "雨后的橘猫看着水洼倒影。".repeat(10) },
			{ rowRenderers },
			undefined,
			tui,
			process.cwd(),
		);
		tui.addChild(component);
		component.markExecutionStarted();
		tui.renderNow();
		await terminal.flush();

		const before = terminal.getScrollBuffer();
		const runningRow = before.findIndex((line) => line.includes("Running generate image"));
		expect(runningRow).toBeGreaterThanOrEqual(0);
		expect(before.join("\n")).not.toContain("Ran generate image");

		const text = isError ? "Image generation failed." : summary;
		component.updateResult({ content: [{ type: "text", text }], isError });
		tui.renderNow();
		await terminal.flush();

		const after = terminal.getScrollBuffer();
		expect(after[runningRow]).toContain("Ran generate image");
		expect(after.filter((line) => line.includes("Ran generate image"))).toHaveLength(1);
		const transcript = after.join("\n");
		expect(transcript).not.toContain("Running generate image");
		expect(transcript).toContain(text);
	});
});
