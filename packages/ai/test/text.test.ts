import { describe, expect, it } from "vitest";
import { type AssistantMessage, contentText, type ToolResultMessage } from "../src/index.ts";
import { countTextTokens } from "../src/utils/text.ts";

const content: AssistantMessage["content"] = [
	{ type: "thinking", thinking: "reasoning" },
	{ type: "text", text: "first" },
	{ type: "toolCall", id: "1", name: "read", arguments: {} },
	{ type: "text", text: "second" },
];

describe("contentText", () => {
	it("extracts assistant text blocks", () => {
		expect(contentText(content)).toBe("first\nsecond");
	});

	it("supports custom separators", () => {
		expect(contentText(content, "")).toBe("firstsecond");
	});

	it("passes string content through", () => {
		expect(contentText("hello")).toBe("hello");
	});

	it("extracts text from tool-result content", () => {
		const toolResultContent: ToolResultMessage["content"] = [
			{ type: "text", text: "first" },
			{ type: "image", data: "...", mimeType: "image/png" },
			{ type: "text", text: "second" },
		];

		expect(contentText(toolResultContent, "")).toBe("firstsecond");
	});
});

describe("countTextTokens", () => {
	// Regression for #992: a resumed session with a tool result quoting
	// `<|endoftext|>` crashed getContextUsage when gpt-tokenizer rejected it.
	it("counts special-token strings in transcript text as ordinary characters", () => {
		expect(countTextTokens("foo <|endoftext|> bar")).toBe(9);
		expect(countTextTokens("<|im_start|>x<|im_end|>")).toBe(13);
	});
});
