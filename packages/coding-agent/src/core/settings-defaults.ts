import { DEFAULT_MAX_AGENT_RETRY_DELAY_MS } from "@nanopi/pi-ai/utils/retry";

/** Runtime defaults shared by settings accessors and the published JSON Schema. */
export const SETTINGS_DEFAULTS = {
	transport: "auto",
	steeringMode: "one-at-a-time",
	followUpMode: "one-at-a-time",
	compaction: {
		enabled: true,
		reserveTokens: 16384,
		keepRecentTokens: 20000,
		// Require the post-compaction tail to grow before auto-compaction can fire again.
		// 0 restores the old threshold-only behavior.
		growthGateTokens: 22_500,
	},
	branchSummary: {
		reserveTokens: 16384,
		skipPrompt: false,
	},
	retry: {
		enabled: true,
		maxRetries: 3,
		baseDelayMs: 15000,
		maxAgentDelayMs: DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
		provider: {
			maxRetryDelayMs: 60000,
		},
	},
	hideThinkingBlock: false,
	showCacheMissNotices: false,
	nextPromptSuggestions: true,
	quietStartup: false,
	defaultProjectTrust: "ask",
	collapseChangelog: false,
	enableProviderAttribution: true,
	enableSkillCommands: true,
	terminal: {
		showImages: true,
		imageWidthCells: 60,
		clearOnShrink: false,
		showTerminalProgress: false,
	},
	images: {
		autoResize: true,
		blockImages: false,
	},
	completion: {
		model: "auto",
		maxTokens: 256,
		temperature: 0,
	},
	doubleEscapeAction: "tree",
	treeFilterMode: "default",
	editorPaddingX: 0,
	outputPad: 1,
	autocompleteMaxVisible: 5,
	markdown: {
		codeBlockIndent: "  ",
		mermaid: "streaming",
	},
	warnings: {
		anthropicExtraUsage: true,
	},
	cacheWarming: "streaming",
	toolOutput: {
		maxBytes: 50 * 1024,
		maxLines: 2000,
	},
	modules: {
		hotReload: false,
		disabled: [],
	},
} as const;
