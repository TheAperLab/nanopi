import { type ComponentProps, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatPane } from "@/components/chat-pane";
import type { ModelInfo, SessionStats } from "@/lib/api";

const model: ModelInfo = {
	provider: "faux/alpha",
	model: "alpha",
	provider_type: "faux",
	is_default: true,
	effort_applicable: false,
	reasoning_effort: null,
	effort_levels: [],
	supports_image: false,
	available: true,
	is_custom: false,
	context_window: 128_000,
};

const stats: SessionStats = {
	input: 2_500_000,
	output: 300_000,
	cache_read: 3_000_000,
	cache_write: 100_000,
	cost: 1.25,
	context_usage: {
		tokens: 25_000,
		context_window: 128_000,
		percent: 19.53125,
		message_count: 17,
		compact_threshold: 112_000,
		provider_input: 24_000,
		breakdown: [
			{ key: "rules", label: "工作区规则", tokens: 1_000, color: "#a78bfa" },
			{ key: "conversation", label: "对话", tokens: 8_000, color: "#22d3ee" },
			{ key: "reserve", label: "输出预留", tokens: 16_000, color: "#6b7280" },
			{ key: "free", label: "剩余空间", tokens: 103_000, color: "#6b7280" },
		],
	},
};

const noop = () => {};

function renderChat(overrides: Partial<ComponentProps<typeof ChatPane>> = {}): string {
	return renderToStaticMarkup(createElement(ChatPane, {
		messages: [],
		loading: true,
		streaming: false,
		error: null,
		notice: null,
		permission: null,
		userInput: null,
		plan: [],
		subagents: [],
		stats,
		lastCost: null,
		models: [model],
		provider: model.provider,
		onProvider: noop,
		approvalMode: "standard",
		onApprovalMode: noop,
		onConfigure: noop,
		onDismissError: noop,
		onDismissNotice: noop,
		onSend: noop,
		onStop: noop,
		onAnswerPermission: noop,
		onAnswerUserInput: noop,
		composer: "",
		onComposer: noop,
		images: [],
		onImages: noop,
		files: [],
		onFiles: noop,
		onPickAttachments: noop,
		sessionName: "Usage fixture",
		modelSheetOpen: false,
		onModelSheet: noop,
		...overrides,
	}));
}

function summaryOf(html: string): string {
	const match = /<summary\b[^>]*>([\s\S]*?)<\/summary>/.exec(html);
	if (!match) throw new Error("the context disclosure has no summary");
	return match[1].replace(/<[^>]*>/g, "");
}

// Issue #939: context and billed totals answer different questions. Keep them
// together below the composer without putting the totals inside the disclosure
// or moving the todo card to a different seat in the dock.
describe("composer usage summary", () => {
	it("puts pending approvals and questions ahead of status cards in the scrollable dock", () => {
		const html = renderChat({
			permission: {
				sessionId: "session",
				requestId: 1,
				toolName: "bash",
				reason: "Approval needed",
				arguments: { command: "pwd" },
			},
			userInput: {
				type: "user_input_request",
				session_id: "session",
				request_id: 2,
				header: "Question",
				question: "Which option?",
				mode: "single",
				options: [{ label: "Option A" }],
			},
			notice: "Status notice",
			plan: [{ id: 1, text: "Pending status step", status: "pending" }],
		});
		const dock = html.indexOf('class="chat-cards overflow-y-auto');
		const firstStatus = html.indexOf("Status notice");
		expect(dock).toBeGreaterThan(-1);
		expect(firstStatus).toBeGreaterThan(dock);
		expect(html.indexOf("Pending status step")).toBeGreaterThan(firstStatus);
		for (const prompt of ["Approval needed", "Which option?"]) {
			const position = html.indexOf(prompt);
			expect(position).toBeGreaterThan(dock);
			expect(position).toBeLessThan(firstStatus);
		}
	});

	it("puts clickable context before billed tokens below the composer and leaves todo above the composer", () => {
		const html = renderChat({ plan: [{ id: 1, text: "Keep todo placement", status: "pending" }] });
		const composer = html.indexOf('class="composer-shell');
		const context = html.indexOf("<details");
		const totals = html.indexOf("5.9M tokens");
		const todo = html.indexOf("Keep todo placement");

		expect(todo).toBeGreaterThan(-1);
		expect(composer).toBeGreaterThan(todo);
		expect(context).toBeGreaterThan(composer);
		expect(totals).toBeGreaterThan(context);
		expect(summaryOf(html)).toBe("25k / 128k (19.5%)");
	});

	it("uses a closed native click/keyboard disclosure with an upward, bounded panel", () => {
		const html = renderChat();
		// <summary> toggles its parent <details> on each activation without a
		// second React open flag that could disagree with the browser's state.
		expect(html).toMatch(/<details\b[^>]*><summary\b/);
		expect(html.match(/<details\b[^>]*>/)?.[0]).not.toMatch(/\sopen(?:[\s=>])/);
		expect(html).toContain('aria-label="上下文使用率 25k / 128k (19.5%)"');
		expect(html).toContain("absolute bottom-full");
		expect(html).toContain("max-h-[calc(var(--app-height,100dvh)/2)]");
		expect(html).toContain("max-md:min-h-11");
	});

	it("keeps cache, price and cumulative tokens visible outside the disclosure", () => {
		const html = renderChat();
		const afterDetails = html.slice(html.indexOf("</details>") + "</details>".length);
		expect(afterDetails).toContain("5.9M tokens");
		expect(afterDetails).toContain("· 缓存 54%");
		expect(afterDetails).toContain("· $1.25");
	});

	it("preserves the colored bar and every supplied detail row", () => {
		const html = renderChat();
		const details = html.slice(html.indexOf("<details"), html.indexOf("</details>"));
		for (const label of ["消息数", "工作区规则", "对话", "输出预留", "剩余空间", "自动压缩阈值", "供应商输入", "Cache 命中率", "Cache 读取"]) {
			expect(details).toContain(label);
		}
		expect(details).toContain('role="img"');
		expect(details).toContain("background:#a78bfa");
		expect(details).toContain(">17<");
		expect(details).toContain("112k");
		expect(details).toContain("24k");
	});

	it("does not reuse the previous model's estimate after a window change", () => {
		const html = renderChat({ models: [{ ...model, context_window: 200_000 }] });
		expect(summaryOf(html)).toBe("? / 200k");
		expect(html).not.toContain("25k / 128k");
		expect(html).toContain("5.9M tokens");
	});

	it("labels a missing context estimate without claiming the session compacted", () => {
		const html = renderChat({ stats: { ...stats, context_usage: undefined } });
		expect(summaryOf(html)).toBe("? / 128k");
		expect(html).toContain("上下文估算暂不可用");
		expect(html).not.toContain("上下文压缩过");
	});

	it("keeps the compacted-transcript explanation visible without opening details", () => {
		const html = renderChat({ stats: undefined, statsUnavailable: "compacted" });
		const afterDetails = html.slice(html.indexOf("</details>") + "</details>".length);
		expect(afterDetails).toContain("上下文压缩过，会话累计无法从记录重建");
		expect(afterDetails).not.toContain("tokens");
	});

	it("omits the entire readout when no session or settled turn has usage", () => {
		const html = renderChat({ stats: undefined });
		expect(html).not.toContain("<details");
		expect(html).not.toContain("上下文使用率");
	});

	it("does not invent a cache rate or price for zero billed usage", () => {
		const html = renderChat({ stats: { input: 0, output: 0, cache_read: 0, cache_write: 0, cost: 0 } });
		expect(html).toContain("0 tokens");
		expect(html).not.toContain("· 缓存");
		expect(html).not.toContain("$");
	});

	it("keeps settled turn accounting and hides it while streaming", () => {
		const lastCost = {
			durationMs: 5000,
			rounds: 1,
			toolCalls: 0,
			usage: { input: 1000, output: 200, cache_read: 400, cache_write: 0, context: 1400, cost: 0 },
		};
		expect(renderChat({ lastCost })).toContain("本轮 5.0s · 1.6k tokens");
		expect(renderChat({ lastCost, streaming: true })).not.toContain("本轮");
	});
});
