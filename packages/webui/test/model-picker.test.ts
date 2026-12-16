import { describe, expect, it } from "vitest";
import { groupModels } from "../src/components/model-picker";
import type { ModelInfo } from "../src/lib/api";

function row(provider: string, isCustom: boolean): ModelInfo {
	return {
		provider,
		model: "m",
		provider_type: provider.split("/")[0] ?? "",
		is_default: false,
		effort_applicable: false,
		reasoning_effort: null,
		effort_levels: [],
		supports_image: false,
		available: true,
		is_custom: isCustom,
	};
}

describe("groupModels", () => {
	it("separates subscription and custom rows", () => {
		const grouped = groupModels([
			row("codex/gpt", false),
			row("test/provider1", true),
			row("anthropic/claude", false),
		]);
		expect(grouped.subscription.map((model) => model.provider)).toEqual(["codex/gpt", "anthropic/claude"]);
		expect(grouped.custom.map((model) => model.provider)).toEqual(["test/provider1"]);
	});
});
