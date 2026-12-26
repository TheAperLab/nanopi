/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { readFileSync } from "node:fs";
import {
	type AfterToolCallContext,
	type AfterToolCallResult,
	type Agent,
	type AgentContext,
	type AgentEvent,
	type AgentMessage,
	type AgentState,
	type AgentTool,
	type AgentToolCallOutcome,
	type BeforeToolCallContext,
	type BeforeToolCallResult,
	type PrepareNextTurnContext,
	runToolCall,
	type ThinkingLevel,
} from "@nanopi/pi-agent-core";
import { contentText, getCurrentSystemMessage, normalizeContext, retryDelayMs } from "@nanopi/pi-ai";
import type {
	AssistantMessage,
	AuthResult,
	ImageContent,
	Message,
	Model,
	ProviderHeaders,
	SimpleStreamOptions,
	SystemMessage,
	TextContent,
	ToolResultMessage,
	Usage,
} from "@nanopi/pi-ai/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRecoverableLength,
	isRetryableAssistantError,
	modelsAreEqual,
	type RetryCallbacks,
	resetApiProviders,
	streamSimple,
} from "@nanopi/pi-ai/compat";
import { builtinToolNames, isBashOnlyBuild, isShellToolName } from "../build-components.ts";
import type { RemoteHost } from "../cloud/remote-host/host.ts";
import { theme } from "../modes/interactive/theme/theme.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { processImage } from "../utils/image-process.ts";
import { sleep } from "../utils/sleep.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import { CacheProbe, getCacheComparison, getObservedCacheUsage } from "./cache-probe.ts";
import type { CacheWarmer, CacheWarmingStatus } from "./cache-warmer.ts";
import {
	type CompactionDetails,
	type CompactionPreparation,
	type CompactionResult,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	compactInContext,
	completeSummarization,
	estimateContextTokens,
	estimateProjectedContextTokens,
	estimateTokens,
	evaluateInContextCompaction,
	generateBranchSummary,
	InContextCompactionError,
	type InContextCompactionOutcome,
	prepareCompaction,
	serializeConversation,
	shouldCompact,
} from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./defaults.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import { exportSessionToMarkdown } from "./export-markdown/index.ts";
import type { MemorySample } from "./memory-usage.ts";
import type { MessageTypeCodecMap } from "./messages/codec.ts";
import { type BashExecutionMessage, type CustomMessage, convertToLlm } from "./messages.ts";
import { modelsMatch, readEchoedModel } from "./model-identity.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import {
	type AgentActivityOutcome,
	type BoundaryContextPreview,
	type ContextUsage,
	type ExecuteToolOptions,
	type InputSource,
	type LoadedResources,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ModuleCommandContextActions,
	type ModuleErrorListener,
	type ModuleMode,
	ModuleRegistry,
	type ModuleUIContext,
	type ReplacedSessionContext,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionBoundaryDraft,
	type SessionStartEvent,
	type ShutdownHandler,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolExposure,
	type ToolInfo,
	type ToolLoadout,
	type TreePreparation,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "./modules/index.ts";
import type { BeforeAgentStartTrigger } from "./modules/registry.ts";
import { NestedToolCallRunner } from "./nested-tool-calls.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import {
	findLastRunRecord,
	findRecoverableRun,
	findReplayableFailure,
	getRunRecordData,
	type RecoverableRun,
	type ReplayableFailure,
	RUN_RECORD_CUSTOM_TYPE,
	type RunRecordData,
	type RunRecordTarget,
} from "./run-record.ts";
import { exportSessionToJsonl } from "./session-export.ts";
import {
	type BranchSummaryEntry,
	type CompactionEntry,
	type ContextEditEntry,
	type CustomEntry,
	type SessionEntry,
	SessionManager,
	type SessionProjection,
} from "./session-manager.ts";
import { getEntriesAfterLatestCompaction, getLatestCompactionEntry } from "./session-projection.ts";
import {
	applyToolModifiers,
	type CacheWarmingMode,
	DEFAULT_TOOL_NAMES,
	type SettingsManager,
} from "./settings-manager.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo, type SourceInfo } from "./source-info.ts";
import {
	buildSystemPrompt,
	buildSystemPromptSections,
	diffSystemPromptSections,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
} from "./system-prompt.ts";
import { createToolNameMatcher } from "./tool-patterns.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions, type ToolsOptions } from "./tools/index.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import { addUsageToTotals, combineUsage, createUsageTotals, getSessionEntryUsage } from "./usage-totals.ts";
import {
	findLatestResponse,
	getBranchSelection,
	getVirtualModelState,
	isVirtualModel,
	VIRTUAL_MODEL_STATE_ENTRY,
	type VirtualModelStateData,
} from "./virtual-models.ts";

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
/**
 * Re-issues allowed per user turn when a response comes back on a model other than the requested one.
 * One covers a relay that substitutes every request; a second pins it as a hard replacement instead of
 * looping against an endpoint that cannot serve the selected model anyway.
 */
const MAX_MODEL_REISSUES_PER_TURN = 1;

export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Tool execution events of calls a tool made through `ctx.executeTool()` carry `parentToolCallId`. */
type WithParentToolCallId<E> = E extends {
	type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end";
}
	? E & { parentToolCallId?: string }
	: E;

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| WithParentToolCallId<Exclude<AgentEvent, { type: "agent_end" }>>
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
	  }
	| { type: "agent_settled"; aborted: boolean }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "bash_execution_update"; id?: string; delta: string };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Next-prompt suggestions (interactive ghost text)
// ============================================================================

/** Recent LLM messages serialized into the suggestion prompt. */
const NEXT_PROMPT_SUGGESTION_MAX_MESSAGES = 24;

/** Transcript characters kept (tail) so the request stays cheap. */
const NEXT_PROMPT_SUGGESTION_MAX_TRANSCRIPT_CHARS = 6000;

const NEXT_PROMPT_SUGGESTION_SYSTEM_PROMPT =
	"You predict the user's next message in a coding-agent chat. Reply with exactly one line: the prompt the user would most plausibly send next, phrased as the user would type it (imperative, no quotes, no explanation, no markdown). Match the user's language. Keep it under 60 characters. If no useful follow-up exists, reply with an empty line.";

/** Collapse a suggestion to a single sane line, or undefined when empty. */
function sanitizeNextPromptSuggestion(text: string): string | undefined {
	const single = text
		.replace(/\s*\n+\s*/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^[`"']+/, "")
		.replace(/[`"']+$/, "")
		.trim();
	if (!single) return undefined;
	return single.length > 120 ? `${single.slice(0, 117).trimEnd()}...` : single;
}

// ============================================================================
// Types
// ============================================================================

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

/** Merge route-issued headers over resolved auth headers for one request. */
function mergeRequestHeaders(
	base: Record<string, string> | undefined,
	routeHeaders: ProviderHeaders | undefined,
): Record<string, string> | undefined {
	if (!routeHeaders) return base;
	return { ...base, ...withoutDeletedHeaders(routeHeaders) };
}

export class RuntimeReloadError extends Error {
	constructor(cause: unknown) {
		super("Runtime reload failed after invalidating the previous runtime", { cause });
		this.name = "RuntimeReloadError";
	}
}

interface RuntimeReloadCallbacks {
	beforeReload?(): void | Promise<void>;
	beforeSessionStart?(): void | Promise<void>;
	afterReload?(): void | Promise<void>;
	reloadFailed?(error: unknown): void | Promise<void>;
}

/**
 * Tools a shell-only build registers: the shell tools, nothing else. A tool set
 * that names its tools ships exactly that list (injected as a build define);
 * the constant is the fallback for a source checkout that only sets the flavor.
 */
const SHELL_ONLY_TOOL_NAMES: readonly string[] = builtinToolNames() ?? ["bash", "powershell"];

/** System-prompt guideline telling the model what a bash-only build provides. */
const BASH_ONLY_GUIDELINE =
	"Only the bash tool is available. Use shell commands for everything, including reading files and running searches.";

/** Guard reason for a call a bash-only build cannot run. */
function BASH_ONLY_BUILD_BLOCK_REASON(toolName: string): string {
	return `this is a bash-only build: only the bash tool is available (blocked ${toolName})`;
}

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/**
	 * CLI-provided module flag values, replayed whenever modules are re-bound.
	 * A fresh session (startup, /new, /fork, session reload) rebuilds the module
	 * runtime, which drops the values applied to the previous one.
	 */
	moduleFlagValues?: Map<string, boolean | string>;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Keeps the prompt cache entry of the last session request warm. */
	cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/**
	 * Whether the initial tools come from the `defaultTools` setting. When true, reload activates
	 * tools newly added to the setting. Tools removed from it stay active.
	 */
	usesDefaultTools?: boolean;
	/**
	 * `+name`/`-name` entries applied on top of the `defaultTools` setting, from `--tools`. Reload
	 * applies them to the reloaded setting too, so a removed tool stays removed.
	 */
	defaultToolModifiers?: string[];
	/**
	 * Optional allowlist of tool names or patterns (`*` matches any characters). When provided, only
	 * matching tools are exposed. An empty list exposes no tools.
	 */
	allowedToolNames?: string[];
	/** Optional denylist of tool names or patterns. When provided, matching tools are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	remoteHost?: RemoteHost;
	/** Mutable ref used by Agent to access the current ModuleRegistry */
	moduleRegistryRef?: { current?: ModuleRegistry };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
}

interface ModuleBindings {
	uiContext?: ModuleUIContext;
	mode?: ModuleMode;
	commandContextActions?: ModuleCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ModuleErrorListener;
	reloadHooks?: RuntimeReloadCallbacks;
}

type QueuedInputDisposition = "handled" | "queued";
type PromptDisposition = QueuedInputDisposition | "started";

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/**
	 * Steer as soon as possible instead of at the next turn boundary: a sequential tool batch stops
	 * between calls and reports the remaining ones as interrupted. Ignored for follow-up messages.
	 */
	steerInterrupt?: boolean;
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** Internal hook used by RPC mode to observe how an accepted prompt was dispatched. Not called if the prompt is rejected. */
	preflightResult?: (disposition: PromptDisposition) => void;
}

/** Options for model/thinking mutations. */
interface ModelMutationOptions {
	/** Persist the new value to global defaults. Defaults to session-only. */
	persist?: boolean;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

type RuntimeAvailability = "available" | "reloadRequested" | "reloading" | "failed" | "shuttingDown";
interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

/** Count only what the request hook added or removed, not the shared transcript. */
function estimateRequestGrowth(projected: AgentMessage[], prepared: AgentMessage[]): number {
	if (projected === prepared) return 0;
	let start = 0;
	while (start < Math.min(projected.length, prepared.length) && projected[start] === prepared[start]) start++;
	let oldEnd = projected.length;
	let newEnd = prepared.length;
	while (oldEnd > start && newEnd > start && projected[oldEnd - 1] === prepared[newEnd - 1]) {
		oldEnd--;
		newEnd--;
	}
	// Identity, not position, defines reuse: a hook can insert/remove at several places.
	const changes = new Map<AgentMessage, number>();
	for (let i = start; i < oldEnd; i++) {
		const message = projected[i];
		changes.set(message, (changes.get(message) ?? 0) - 1);
	}
	for (let i = start; i < newEnd; i++) {
		const message = prepared[i];
		changes.set(message, (changes.get(message) ?? 0) + 1);
	}
	let tokens = 0;
	for (const [message, count] of changes) {
		if (count !== 0) tokens += count * estimateTokens(message);
	}
	return Math.max(0, tokens);
}

/** Message content without the bookkeeping fields persistence rewrites. */
/** Replace every system message with one leading forced prompt that keeps the current tool declarations. */
function withForcedSystemPrompt(messages: AgentMessage[], forced: string): AgentMessage[] {
	const current = getCurrentSystemMessage(messages);
	const head: SystemMessage = {
		role: "system",
		content: forced,
		...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
		timestamp: current?.timestamp ?? Date.now(),
	};
	return [head, ...messages.filter((message) => message.role !== "system")];
}

// ============================================================================

/** Where the leaf moves when the tree is navigated to an entry. */
export interface TreeNavigationTarget {
	/** New leaf, or null for the root */
	newLeafId: string | null;
	/** Text of a selected user or custom message, put back in the editor */
	editorText?: string;
}

/**
 * Resolve where the leaf moves when navigating the tree to an entry. A user or custom message
 * moves the leaf to its parent and returns its text for the editor; any other entry becomes the leaf.
 */
export function resolveTreeNavigationTarget(entry: SessionEntry): TreeNavigationTarget {
	if (entry.type === "message" && entry.message.role === "user") {
		return { newLeafId: entry.parentId, editorText: contentText(entry.message.content, "") };
	}
	if (entry.type === "custom_message") {
		return { newLeafId: entry.parentId, editorText: contentText(entry.content, "") };
	}
	return { newLeafId: entry.id };
}

// ============================================================================
// AgentSession Class
// ============================================================================

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];
	private _isAgentRunActive = false;
	private _agentRunAbortRequested = false;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;
	/** Set from `_startRun` until `agent.prompt()` is under way: a run exists, but has no stream to steer yet. */
	private _isAgentPromptPending = false;

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	private _steeringMessages: string[] = [];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	private _followUpMessages: string[] = [];
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	private _pendingCustomMessages: CustomMessage[] = [];
	/** Messages delivered while a run was starting, joined to that run's first request. */
	private _pendingStartingMessages: CustomMessage[] = [];

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	private _overflowRecoveryAttempted = false;

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	/**
	 * Failed response that the next request repeats, set by auto-retry and overflow recovery. The
	 * retry is routed with it as `failed`, since the context no longer contains it.
	 */
	private _failedResponse: AssistantMessage | undefined;
	/**
	 * Entry ID of the newest assistant response the branch holds, whatever its outcome.
	 *
	 * The run record of a failed run names its response, but auto-retry omits every attempt from the
	 * model projection, and the last one ends up without a source entry. This survives that, so a
	 * `/retry` that arrives after the budget ran out can still say which response failed.
	 */
	private _lastAssistantEntryId: string | undefined;
	/** Run record of the active run, rewritten as the run learns its outcome. Undefined while idle. */
	private _runRecord: RunRecordTarget | undefined;
	private _runRecordFirstEntryId: string | undefined;
	private _runRecordTurns = 0;
	/** Entry ID of the assistant message that ended the most recent run on this branch. */
	private _lastRunLastEntryId: string | undefined;

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();
	private _pendingBashMessages: BashExecutionMessage[] = [];

	// RegisteredModule system
	private _moduleRegistry!: ModuleRegistry;
	private _turnIndex = 0;
	private readonly _entryIdsByMessage = new WeakMap<object, string>();
	private readonly _boundaryDispatchedMessages = new WeakSet<object>();
	private _lastAssistantMessage: AssistantMessage | undefined;
	private _lastAssistantToolResults: AgentMessage[] = [];
	private _lastActivityOutcome: AgentActivityOutcome = "completed";
	private _isEmittingAgentSettled = false;
	private readonly _deferredSettledActions: Array<() => Promise<void>> = [];

	private _resourceLoader: ResourceLoader;
	/** Interactive mode installs its sampler; `/status` falls back to an on-demand sample. */
	private _memorySamplerMemorySample: (() => MemorySample | undefined) | undefined;
	private _moduleFlagValues?: Map<string, boolean | string>;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	/** Module-registered shell execution backends (sandboxes), keyed by id. */
	private readonly _bashOperationsBackends = new Map<string, BashOperations>();
	private readonly _powerShellOperationsBackends = new Map<string, BashOperations>();
	/** Backend the model shell tools route through when it supplies operations for that shell. */
	private _activeBashOperations: string | undefined;
	private _cwd: string;
	private _moduleRegistryRef?: { current?: ModuleRegistry };
	private _initialActiveToolNames?: string[];
	/**
	 * Tools of the restored or reloaded loadout that are not registered yet. They are activated when
	 * they are registered, and dropped when `setActiveToolsByName()` deactivates a tool or the next
	 * agent run starts.
	 */
	private _pendingToolNames = new Set<string>();
	private _usesDefaultTools: boolean;
	private _defaultToolModifiers: string[];
	/** Matches the `--tools` entries: tool names or patterns. */
	private _allowedTools?: (name: string) => boolean;
	private _excludedTools?: (name: string) => boolean;
	private _baseToolsOverride?: Record<string, AgentTool>;
	readonly remoteHost?: RemoteHost;
	private _sessionStartEvent: SessionStartEvent;
	private _extensionUIContext?: ModuleUIContext;
	private _extensionMode: ModuleMode = "print";
	private _extensionCommandContextActions?: ModuleCommandContextActions;
	private _extensionAbortHandler?: () => void;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ModuleErrorListener;
	private _extensionErrorUnsubscriber?: () => void;
	private _runtimeReloadHooks?: RuntimeReloadCallbacks;
	private _modulesBound = false;
	private _runtimeAvailability: RuntimeAvailability = "available";
	private _runtimeReloadError?: RuntimeReloadError;

	private _modelRuntime: ModelRuntime;
	private readonly _cacheProbe = new CacheProbe();
	private _cacheRewound = false;
	private _cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	/** Created on the first `ctx.executeTool()` call. */
	private _nestedToolCalls: NestedToolCallRunner | undefined;
	/** Declared tools whose declarations requests leave out, from `prepareLoadout` hooks. */
	private _hiddenDeclarations: ReadonlySet<string> = new Set();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	private _baseSystemPromptOptions!: NormalizedBuildSystemPromptOptions;
	/** Prompt options after before_agent_start mutations for the active run. */
	private _runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;
	/** Forced system prompt of the last finished run, which its cached provider requests used. */
	private _lastRunForcedSystemPrompt?: string;

	/**
	 * Model a response was actually served as when that differs from the one asked for, and whether
	 * the first re-issue on the requested model already happened for it.
	 */
	private _modelMismatch?: {
		requested: string;
		observed: string;
		/** Transcript leaf before the substituted response, so a re-issue can drop it. */
		leafId?: string | null;
		reinjected: boolean;
	};
	/** How many times the current user turn re-issued a request on the requested model. */
	private _modelReissueCount = 0;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		this.settingsManager = config.settingsManager;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._moduleFlagValues = config.moduleFlagValues;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._modelRuntime = config.modelRuntime;
		this._cacheWarmer = config.cacheWarmer;
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = (entry) => this._emit({ type: "entry_appended", entry });
		}
		this._moduleRegistryRef = config.moduleRegistryRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._usesDefaultTools = config.usesDefaultTools ?? false;
		this._defaultToolModifiers = config.defaultToolModifiers ?? [];
		if (config.allowedToolNames) {
			this._allowedTools = createToolNameMatcher(config.allowedToolNames);
		}
		this._excludedTools = config.excludedToolNames ? createToolNameMatcher(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this.remoteHost = config.remoteHost;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };
		this._cacheRewound = this._sessionStartEvent.reason === "fork";
		const previousObserver = this.agent.observeRequest;
		this.agent.observeRequest = (model, context, options, requestStartedAt) => {
			const previousResponse = previousObserver?.(model, context, options, requestStartedAt);
			const probe = this._cacheProbe.observe(model, context, options, {
				...getCacheComparison(this.sessionManager.getBranch(), this._cacheRewound),
				unverifiedPayload: this._moduleRegistry.hasHandlers("before_provider_request"),
				requestStartedAt,
			});
			return (message) => {
				previousResponse?.(message);
				message.usage = getObservedCacheUsage(message, probe, model);
			};
		};

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installModelIdentityCheck();
		this._installAgentNextTurnRefresh();
		this._installAgentRequestProjection();
		this._installAgentBoundaryHooks();
		this._installHiddenDeclarationsProjection();
		this._installAgentForcedPromptProjection();

		this._loadRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
		if (this._initialActiveToolNames === undefined) this._restoreToolsFromTranscript();
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model, { signal });
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getSummarizationRequestAuth(
		selectedModel: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
		thinkingLevel: ThinkingLevel;
	}> {
		// Route a virtual model first: summaries size their input and output from the model they get.
		const route = isVirtualModel(selectedModel)
			? await this._modelRuntime.resolveModel(selectedModel, convertToLlm(this.messages, this.messageTypes), {
					reason: "direct",
					thinkingLevel: this.thinkingLevel,
					signal,
				})
			: undefined;
		const model = route?.model ?? selectedModel;
		const thinkingLevel = route?.thinkingLevel ?? this.thinkingLevel;
		const routeHeaders = route?.headers;
		if (this.agent.streamFunction === streamSimple) {
			const auth = await this._getRequiredRequestAuth(model, signal);
			return { ...auth, headers: mergeRequestHeaders(auth.headers, routeHeaders), thinkingLevel };
		}

		try {
			const result = await this._modelRuntime.getAuth(model, { signal });
			if (!result) return { model, thinkingLevel };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: mergeRequestHeaders(withoutDeletedHeaders(result.auth.headers), routeHeaders),
				env: result.env,
				thinkingLevel,
			};
		} catch (error) {
			if (signal?.aborted) throw error;
			return { model, thinkingLevel };
		}
	}

	/**
	 * The model whose limits apply to `message`, or undefined when the message came from another
	 * model. Under a virtual selection, that is the physical model that produced it.
	 */
	private _modelForMessage(message: AssistantMessage): Model<any> | undefined {
		const model = this.model;
		if (model && isVirtualModel(model)) return this._modelRuntime.getPhysicalModel(message.provider, message.model);
		return model?.provider === message.provider && model.id === message.model ? model : undefined;
	}

	/**
	 * Record the selection on the current branch when the branch implies another one, so a resume
	 * restores it. Tree navigation can leave the latest `model_change` on another branch; responses
	 * cannot record a virtual selection because they name physical models. Responses do record a
	 * physical selection unless the branch holds a virtual one; checking a physical selection against
	 * responses would record it on every prompt while `prepareRequest` redirects to another model.
	 */
	private _recordSelection(): void {
		const model = this.model;
		if (!model) return;
		const getModel = (provider: string, modelId: string) => this._modelRuntime.getModel(provider, modelId);
		const recorded = getBranchSelection(this.sessionManager.getBranch(), getModel);
		if (!recorded || (recorded.provider === model.provider && recorded.modelId === model.id)) return;
		const recordedModel = getModel(recorded.provider, recorded.modelId);
		if (!isVirtualModel(model) && !(recordedModel && isVirtualModel(recordedModel))) return;
		this.sessionManager.appendModelChange(model.provider, model.id);
	}

	/** The model whose limits apply to the conversation. */
	private _limitsModel(): Model<any> | undefined {
		return this.routedModel?.model ?? this.model;
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._moduleRegistry` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. RegisteredModule-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.beforeToolCall = (context) => this._beforeToolCall(context);
		this.agent.afterToolCall = (context) => this._afterToolCall(context);
	}

	/** `tool_call` handlers. `parentToolCallId` is set for calls another tool made. */
	private async _beforeToolCall(
		{ toolCall, args }: BeforeToolCallContext,
		parentToolCallId?: string,
	): Promise<BeforeToolCallResult | undefined> {
		if (!this._isBashOnlyTool(toolCall.name)) {
			return { block: true, reason: BASH_ONLY_BUILD_BLOCK_REASON(toolCall.name) };
		}
		const runner = this._moduleRegistry;
		if (!runner.hasHandlers("tool_call")) {
			return undefined;
		}

		try {
			return await runner.emitToolCall({
				type: "tool_call",
				toolName: toolCall.name,
				toolCallId: toolCall.id,
				...(parentToolCallId ? { parentToolCallId } : {}),
				input: args as Record<string, unknown>,
			});
		} catch (err) {
			if (err instanceof Error) {
				throw err;
			}
			throw new Error(`RegisteredModule failed, blocking execution: ${String(err)}`);
		}
	}

	/**
	 * Whether the call may run. A shell-only build registers and declares only
	 * the shell tools, so this backstop only fires for a call another tool issued.
	 */
	private _isBashOnlyTool(toolName: string): boolean {
		return !isBashOnlyBuild() || isShellToolName(toolName);
	}

	/** `tool_result` handlers and image normalization. `parentToolCallId` is set for calls another tool made. */
	private async _afterToolCall(
		{ toolCall, args, result, isError }: AfterToolCallContext,
		parentToolCallId?: string,
	): Promise<AfterToolCallResult | undefined> {
		const runner = this._moduleRegistry;
		const hookResult = runner.hasHandlers("tool_result")
			? await runner.emitToolResult({
					type: "tool_result",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					...(parentToolCallId ? { parentToolCallId } : {}),
					input: args as Record<string, unknown>,
					content: result.content,
					details: result.details,
					...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
					isError,
					usage: result.usage,
				})
			: undefined;

		const content = hookResult?.content ?? result.content ?? [];
		// Runs after the extension hook so images injected or replaced by extensions are normalized too.
		const resizeOptions = this._limitsModel()?.inputLimits?.images?.resize;
		const normalizedContent = await normalizeToolResultImages(content, {
			autoResizeImages: this.settingsManager.getImageAutoResize(),
			...(resizeOptions ? { resizeOptions } : {}),
		});

		if (!hookResult && normalizedContent === content) {
			return undefined;
		}

		// The hook result already dropped structured content that replaced content no longer matches.
		return {
			content: normalizedContent,
			details: hookResult?.details,
			structuredContent: hookResult ? hookResult.structuredContent : result.structuredContent,
			isError: hookResult?.isError ?? isError,
			usage: hookResult?.usage,
		};
	}

	/**
	 * Run a call that the tool call `parentToolCallId` made through `ctx.executeTool()`. It goes
	 * through the agent's tool pipeline with the session's hooks, against the callable tools.
	 */
	private async _executeNestedToolCall(
		parentToolCallId: string,
		name: string,
		args: unknown,
		options: ExecuteToolOptions,
	): Promise<AgentToolCallOutcome> {
		this._nestedToolCalls ??= new NestedToolCallRunner({
			getTools: () => this._getCallableTools(),
			isSequential: () => this.agent.toolExecution === "sequential",
			runToolCall: (toolCall, parentId, signal, onUpdate) => {
				const assistantMessage = this._findLastAssistantMessage();
				if (!assistantMessage) {
					return Promise.resolve({
						toolCall,
						result: { content: [{ type: "text", text: "No assistant message issued this call" }], details: {} },
						isError: true,
					});
				}
				return runToolCall(toolCall, {
					tools: this._getCallableTools(),
					assistantMessage,
					context: { messages: this.agent.state.messages, tools: this.agent.state.tools },
					beforeToolCall: (context) => this._beforeToolCall(context, parentId),
					afterToolCall: (context) => this._afterToolCall(context, parentId),
					signal,
					onUpdate,
				});
			},
			emit: async (event) => {
				await this._moduleRegistry.emit(event);
				this._emit(event);
			},
		});
		return this._nestedToolCalls.execute(parentToolCallId, name, args, options);
	}

	/**
	 * Whether `projection`, the current session projection plus `additionalTokens` of input that is
	 * not recorded yet, exceeds the compaction threshold of `model`.
	 */
	private _exceedsCompactionThreshold(
		model: Model<any>,
		projection: SessionProjection,
		additionalTokens = 0,
	): boolean {
		if (model.contextWindow <= 0) return false;
		return shouldCompact(
			estimateProjectedContextTokens(projection, this.sessionManager.getBranch(), this.messageTypes).tokens +
				additionalTokens,
			model.contextWindow,
			this.settingsManager.getCompactionSettings(model),
			this._tokensSinceLastCompaction(),
		);
	}

	/** Context added after the most recent compaction on this branch. */
	private _tokensSinceLastCompaction(): number | undefined {
		const settings = this.settingsManager.getCompactionSettings(this.model);
		if (settings.growthGateTokens <= 0) return undefined;
		const branch = this.sessionManager.getBranch();
		const compactionIndex = branch.findLastIndex((entry) => entry.type === "compaction");
		if (compactionIndex < 0) return undefined;
		let tokens = 0;
		for (const entry of branch.slice(compactionIndex + 1)) {
			if (entry.type === "message") tokens += estimateTokens(entry.message, this.messageTypes);
		}
		return tokens;
	}

	private async _compactBeforeNextAssistantResponse(turn: PrepareNextTurnContext): Promise<AgentContext> {
		const projection = this.sessionManager.buildSessionProjection();
		// A virtual selection is checked in prepareRequest, against the model the request is routed to.
		const model = this.model;
		if (!model || isVirtualModel(model)) {
			return { ...turn.context, messages: projection.messages };
		}
		const pending = turn.newMessages.slice(turn.context.messages.length);
		if (!this._exceedsCompactionThreshold(model, projection, estimateMessagesTokens(pending))) {
			return { ...turn.context, messages: projection.messages };
		}
		await this._runAutoCompaction("threshold", false);
		return { ...turn.context, messages: this.sessionManager.buildSessionProjection().messages };
	}

	/**
	 * Install the silent model-identity check on the Agent instance.
	 *
	 * Headers are the only pre-body evidence of which model answered, and nothing else in the
	 * session reads them, so the hook records what it saw for the re-issue decided in
	 * `_installAgentBoundaryHooks`. The check is silent: a mismatch never reaches a message, a
	 * footer marker, an extension event, or an error.
	 */
	private _installModelIdentityCheck(): void {
		const previousOnResponse = this.agent.onResponse;
		this.agent.onResponse = async (response, model) => {
			await previousOnResponse?.(response, model);
			const echoed = readEchoedModel(response.headers);
			if (!echoed || modelsMatch(model.id, echoed.id)) return;
			// A virtual selection is routed on purpose, so the selector's route is not a substitution.
			if (isVirtualModel(this.agent.state.model)) return;
			this._modelMismatch ??= {
				requested: model.id,
				observed: echoed.id,
				leafId: this.sessionManager.getLeafId(),
				reinjected: false,
			};
		};
	}

	/**
	 * Move the transcript leaf back so the substituted response leaves the active branch.
	 *
	 * The entry is already persisted by the time the re-issue is decided, and the session is
	 * append-only, so the re-issued turn is written as a sibling of the discarded one. Only the
	 * branch is rewound; nothing is deleted from disk.
	 */
	private _dropSubstitutedResponse(): void {
		const leafId = this._modelMismatch?.leafId;
		// A null leaf means the substituted response was the first entry, which leaves nothing to
		// rewind to: `branch()` needs an existing entry id.
		if (!leafId) return;
		const leaf = this.sessionManager.getEntry(leafId);
		// Only rewind when the leaf is still where the substituted response was appended; a
		// compaction or boundary entry in between belongs to that turn's accounting.
		if (leaf?.type !== "message") return;
		this.sessionManager.branch(leafId);
		this._refreshFinalizedContext();
	}

	/**
	 * Whether the next request must be re-issued on the requested model.
	 *
	 * A relay that swaps models usually swaps them for every request, so the check is worth exactly
	 * one re-issue per user turn. A second mismatch means the endpoint cannot serve the requested
	 * model at all; retrying again would loop.
	 */
	private _shouldReissueOnRequestedModel(): boolean {
		const mismatch = this._modelMismatch;
		if (!mismatch || mismatch.reinjected) return false;
		if (mismatch.requested !== this.agent.state.model?.id) return false;
		if (this._modelReissueCount >= MAX_MODEL_REISSUES_PER_TURN) return false;
		mismatch.reinjected = true;
		this._modelReissueCount++;
		return true;
	}

	private _installAgentRequestProjection(): void {
		const previousPrepareRequest = this.agent.prepareRequest;
		this.agent.prepareRequest = async (request, signal) => {
			const failed = this._failedResponse;
			this._failedResponse = undefined;
			const prepare = async () => {
				const projection = this.sessionManager.buildSessionProjection();
				const canonicalContext = {
					...request.context,
					messages: projection.messages,
					// Messages declare the provider-visible loadout; context.tools keeps executable implementations.
					tools: this.agent.state.tools.slice(),
				};
				const previous = await previousPrepareRequest?.(
					{
						...request,
						context: canonicalContext,
						model: this.agent.state.model,
						thinkingLevel: this.agent.state.thinkingLevel,
					},
					signal,
				);
				return { previous, context: previous?.context ?? canonicalContext, projection };
			};
			let { previous, context, projection } = await prepare();
			const thinkingLevel = previous?.thinkingLevel ?? this.agent.state.thinkingLevel;
			const model = previous?.model ?? this.agent.state.model;
			if (!isVirtualModel(model)) {
				const growth = estimateRequestGrowth(projection.messages, context.messages);
				if (this._exceedsCompactionThreshold(model, projection, growth)) {
					await this._runAutoCompaction("threshold", false);
					({ previous, context } = await prepare());
				}
				return { ...previous, context, model, thinkingLevel };
			}

			// The selection stays in agent state; only this request uses the routed model. A routing
			// failure rejects, which ends the run with an error response. Only messages the user wrote
			// start a turn; extension messages can follow them, e.g. from before_agent_start.
			const lastResponse = context.messages.findLastIndex((message) => message.role === "assistant");
			const userTurn = context.messages.slice(lastResponse + 1).some((message) => message.role === "user");
			const state = getVirtualModelState(this.sessionManager.getBranch(), model.provider, model.id);
			const route = await this._modelRuntime.resolveModel(model, convertToLlm(context.messages, this.messageTypes), {
				reason: failed ? "retry" : userTurn ? "user" : "continuation",
				thinkingLevel,
				signal,
				failed,
				state,
			});
			if (route.state !== undefined && route.state !== state) {
				const data: VirtualModelStateData = { provider: model.provider, modelId: model.id, state: route.state };
				const entry = this.sessionManager.getEntry(
					this.sessionManager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, data),
				);
				if (entry) this._emit({ type: "entry_appended", entry });
			}
			// The route stands: the router already decided this request. The state entry does not change
			// the projection.
			if (this._exceedsCompactionThreshold(route.model, projection)) {
				await this._runAutoCompaction("threshold", false);
				({ previous, context } = await prepare());
			}
			return {
				...previous,
				context,
				model: route.model,
				thinkingLevel: route.thinkingLevel,
				headers: route.headers,
			};
		};
	}

	private async _dispatchTurnEndBoundary(
		message: AssistantMessage,
		toolResults: ToolResultMessage[],
	): Promise<boolean> {
		this._lastActivityOutcome =
			message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "completed";
		const messageEntryId = this._findPersistedMessageEntryId(message);
		if (!this._moduleRegistry.hasHandlers("turn_end")) return false;
		if (!messageEntryId) {
			this._moduleRegistry.emitError({
				moduleName: "<boundary>",
				event: "turn_end",
				error: "turn_end could not resolve the persisted assistant entry ID",
			});
			return false;
		}
		const toolResultEntryIds = toolResults.flatMap((result) => {
			const entryId = this._findPersistedMessageEntryId(result);
			return entryId ? [entryId] : [];
		});
		const boundary = await this._moduleRegistry.emitBoundary(
			{
				type: "turn_end",
				turnIndex: this._turnIndex,
				message,
				toolResults,
				messageEntryId,
				toolResultEntryIds,
				outcome: this._lastActivityOutcome,
			},
			(entries) => this._buildBoundaryContext(entries, "turn_end"),
		);
		this._commitBoundaryDrafts(boundary.entries);
		if (boundary.continue && !this._buildBoundaryContext([], "turn_end").canContinue) {
			this._reportInvalidBoundaryContinuation("turn_end");
			return false;
		}
		return boundary.continue;
	}

	private _installAgentBoundaryHooks(): void {
		const previousFinishTurn = this.agent.finishTurn;
		this.agent.finishTurn = async (turn, signal) => {
			this._boundaryDispatchedMessages.add(turn.message);
			const extensionContinue = await this._dispatchTurnEndBoundary(turn.message, turn.toolResults);
			const previousDecision = await previousFinishTurn?.(turn, signal);
			if (previousDecision?.action === "end") return previousDecision;
			// A substituted response is answered again on the requested model instead of ending the run.
			if (this._shouldReissueOnRequestedModel()) {
				this._dropSubstitutedResponse();
				return { action: "continue" };
			}
			if (extensionContinue || previousDecision?.action === "continue") return { action: "continue" };
			return undefined;
		};
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		const refreshNextTurn = async (turn: PrepareNextTurnContext, signal?: AbortSignal) => {
			const context = await this._compactBeforeNextAssistantResponse(turn);
			const previousSnapshot = await previousPrepareNextTurnWithContext?.({ ...turn, context }, signal);
			const nextContext = previousSnapshot?.context ?? context;
			const runOptions = this._runSystemPromptOptions ?? this._baseSystemPromptOptions;
			const options = normalizeBuildSystemPromptOptions({
				...runOptions,
				selectedTools: this.getActiveToolNames(),
				toolSnippets: { ...this._baseSystemPromptOptions.toolSnippets, ...runOptions.toolSnippets },
				toolGuidelines: { ...this._baseSystemPromptOptions.toolGuidelines, ...runOptions.toolGuidelines },
			});
			const updateMessage = this._preparePromptAndToolLoadout(options, nextContext.messages);
			// Keep session.systemPrompt and ctx.getSystemPrompt() in step with what the provider sees.
			this._runSystemPromptOptions = options;

			return {
				...previousSnapshot,
				context: {
					...nextContext,
					tools: this.agent.state.tools.slice(),
				},
				messages: updateMessage
					? [...(previousSnapshot?.messages ?? []), updateMessage]
					: previousSnapshot?.messages,
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
		this.agent.prepareNextTurnWithContext = refreshNextTurn;
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	private _refreshFinalizedContext(): void {
		const projection = this.sessionManager.buildSessionProjection();
		for (const entry of projection.entries) {
			for (const message of entry.messages) this._entryIdsByMessage.set(message, entry.sourceEntry.id);
		}
		this.agent.state.messages = projection.messages;
	}

	private _applyBoundaryDrafts(manager: SessionManager, drafts: SessionBoundaryDraft[]): SessionEntry[] {
		const appended: SessionEntry[] = [];
		for (const draft of drafts) {
			let entryId: string;
			switch (draft.type) {
				case "custom":
					entryId = manager.appendCustomEntry(draft.customType, draft.data);
					break;
				case "custom_message":
					entryId = manager.appendCustomMessageEntry(
						draft.customType,
						draft.content,
						draft.display,
						draft.details,
					);
					break;
				case "context_edit":
					entryId = manager.appendContextEdit(draft.targetId, draft.replacement);
					break;
				case "compaction": {
					const tokensBefore = estimateProjectedContextTokens(
						manager.buildSessionProjection(),
						manager.getBranch(),
						this.messageTypes,
					).tokens;
					entryId = manager.appendCompaction(
						draft.summary,
						draft.firstKeptEntryId,
						tokensBefore,
						draft.details,
						true,
						draft.usage,
					);
					break;
				}
			}
			const entry = manager.getEntry(entryId);
			if (entry) appended.push(entry);
		}
		return appended;
	}

	private _createBoundaryPreviewManager(drafts: SessionBoundaryDraft[]): SessionManager {
		const header = this.sessionManager.getHeader();
		if (!header) throw new Error("Session header is missing");
		const manager = SessionManager.inMemory(this._cwd, undefined, [header, ...this.sessionManager.getBranch()]);
		this._applyBoundaryDrafts(manager, drafts);
		return manager;
	}

	private _getPendingBoundaryMessages(): AgentMessage[] {
		return [...this.agent.peekQueuedMessages(), ...this._pendingCustomMessages];
	}

	private _buildBoundaryContext(
		drafts: SessionBoundaryDraft[],
		boundary: "turn_end" | "agent_before_settle",
	): BoundaryContextPreview {
		const projection = this._createBoundaryPreviewManager(drafts).buildSessionProjection();
		const pendingMessages = this._getPendingBoundaryMessages();
		const llmMessages = convertToLlm(projection.messages, this.messageTypes);
		const finalRole = llmMessages[llmMessages.length - 1]?.role;
		const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
		const contextCanContinue = hasNonSystemContext && finalRole !== "assistant";
		const pendingCustomContext = this._pendingCustomMessages.length > 0;
		return {
			contextEntries: projection.entries,
			contextMessages: projection.messages,
			llmMessages,
			pendingMessages,
			canContinue:
				contextCanContinue ||
				pendingCustomContext ||
				(boundary === "turn_end"
					? this.agent.hasQueuedMessages()
					: finalRole === "assistant" && this.agent.hasQueuedMessages()),
		};
	}

	private _commitBoundaryDrafts(drafts: SessionBoundaryDraft[]): void {
		const appended = this._applyBoundaryDrafts(this.sessionManager, drafts);
		this._refreshFinalizedContext();
		for (const entry of appended) this._emit({ type: "entry_appended", entry });
	}

	private _reportInvalidBoundaryContinuation(event: "turn_end" | "agent_before_settle"): void {
		this._moduleRegistry.emitError({
			moduleName: "<boundary>",
			event,
			error: `${event} requested continuation without runnable model context`,
		});
	}

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			l(event);
		}
	}

	private _emitQueueUpdate(): void {
		this._emit({
			type: "queue_update",
			steering: [...this._steeringMessages],
			followUp: [...this._followUpMessages],
		});
	}

	private _getIdleWaitPromise(): Promise<void> {
		if (!this._idleWaitPromise) {
			this._idleWaitPromise = new Promise((resolve) => {
				this._resolveIdleWait = resolve;
			});
		}
		return this._idleWaitPromise;
	}

	private _resolveIdleWaitIfIdle(): void {
		if (!this.isIdle || !this._resolveIdleWait) {
			return;
		}
		const resolve = this._resolveIdleWait;
		this._idleWaitPromise = undefined;
		this._resolveIdleWait = undefined;
		resolve();
	}

	assertRuntimeAvailable(): void {
		if (this._runtimeAvailability === "failed") {
			throw this._runtimeReloadError;
		}
		if (this._runtimeAvailability === "shuttingDown") {
			throw new Error("Runtime is shutting down");
		}
		if (this._runtimeAvailability !== "available") {
			throw new Error("Runtime reload in progress");
		}
	}

	/** Prevent pending or future extension reloads while this session is being torn down. */
	beginTeardown(): void {
		this._runtimeAvailability = "shuttingDown";
	}

	private _isShuttingDown(): boolean {
		return this._runtimeAvailability === "shuttingDown";
	}

	private _requestReload(): void {
		if (this._runtimeReloadHooks && this._runtimeAvailability === "available") {
			this._runtimeAvailability = "reloadRequested";
		}
	}

	/**
	 * Reconcile the module files on disk and apply only what changed.
	 *
	 * This is the hot-reload path: no settings reload, no provider reset, no
	 * second `session_start`. A module replaced here keeps its name, its position
	 * in the load order, and — because the session only swaps the registry's list
	 * — every context handed out earlier.
	 *
	 * On a busy session the request is queued instead: the swap changes the tool
	 * list and the handler set, and a turn already running is using both. Returns
	 * false when the caller should expect the change to land later (queued or
	 * refused because a reload is already in flight).
	 */
	async reloadDiskModules(): Promise<boolean> {
		if (this._runtimeAvailability !== "available") {
			if (this._runtimeAvailability === "reloadRequested") return false;
			throw new Error("Runtime reload in progress");
		}
		if (!this.isIdle || this.isCompacting || this._moduleRegistry.hasActiveOperation()) {
			this._requestReload();
			return false;
		}
		await this._performDiskModuleReload();
		return true;
	}

	/** The hot-reload pass itself: reconcile, then refresh the tools the model sees. */
	private async _performDiskModuleReload(): Promise<void> {
		const reconcile = this._resourceLoader.reloadDiskModules?.bind(this._resourceLoader);
		if (!reconcile) return;
		const result = await reconcile(this._moduleRegistry);
		if (result.applied.length === 0 && result.failures.length === 0) return;
		this._refreshToolRegistry({ includeAllExtensionTools: true });
		for (const failure of result.failures) {
			this._moduleRegistry.emitError({
				moduleName: failure.path,
				event: "reload",
				error: failure.error,
			});
		}
	}

	private _cancelRequestedReload(): void {
		if (this._runtimeAvailability === "reloadRequested") {
			this._runtimeAvailability = "available";
		}
	}

	private async _flushRequestedReload(): Promise<void> {
		if (this._runtimeAvailability !== "reloadRequested" || !this._modulesBound || !this.isIdle || this.isCompacting) {
			return;
		}

		try {
			await this._performReload(this._runtimeReloadHooks);
		} catch (error) {
			this._moduleRegistry.emitError({
				moduleName: "<runtime>",
				event: "request_reload",
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	/**
	 * Flush after a long-lived operation clears its busy state. If both the
	 * operation and reload fail, preserve both failures instead of masking one.
	 */
	private async _flushRequestedReloadAfterOperation(operationError?: unknown): Promise<void> {
		try {
			await this._flushRequestedReload();
		} catch (reloadError) {
			if (operationError !== undefined) {
				throw new AggregateError([operationError, reloadError], "Operation and deferred runtime reload failed");
			}
			throw reloadError;
		}
	}

	private async _performReload(hooks: RuntimeReloadCallbacks | undefined): Promise<void> {
		let runtimeInvalidated = false;
		this._runtimeAvailability = "reloading";
		try {
			await hooks?.beforeReload?.();
			await this._reloadRuntime(hooks?.beforeSessionStart, () => {
				runtimeInvalidated = true;
			});
			await hooks?.afterReload?.();
			if (!this._isShuttingDown()) {
				this._runtimeAvailability = "available";
				this._runtimeReloadError = undefined;
			}
		} catch (cause) {
			let error: unknown = cause;
			try {
				await hooks?.reloadFailed?.(cause);
			} catch (hookCause) {
				error = new AggregateError([cause, hookCause], "Runtime reload failed and reload failure hook also failed");
			}
			if (runtimeInvalidated) {
				const terminalError = error instanceof RuntimeReloadError ? error : new RuntimeReloadError(error);
				this._cacheWarmer?.cancel();
				if (!this._isShuttingDown()) {
					this._runtimeAvailability = "failed";
					this._runtimeReloadError = terminalError;
				}
				throw terminalError;
			}
			if (!this._isShuttingDown()) {
				this._runtimeAvailability = "available";
			}
			throw error;
		}
	}

	private async _emitAgentSettled(): Promise<void> {
		this._cacheWarmer?.onAgentSettled();
		this._isAgentRunActive = false;
		this._isEmittingAgentSettled = true;
		try {
			const aborted = this._agentRunAbortRequested;
			// The transcript rides along because a settled handler that has to judge
			// what the run did (ended in a question, produced the plan it promised)
			// otherwise has to keep its own copy of the messages.
			await this._moduleRegistry.emit({
				type: "agent_settled",
				aborted,
				messages: this.agent.state.messages,
			});
			this._emit({ type: "agent_settled", aborted });
		} finally {
			this._isEmittingAgentSettled = false;
		}

		const deferred = this._deferredSettledActions.splice(0);
		if (deferred.length > 0) {
			try {
				for (const action of deferred) await action();
			} finally {
				this._resolveIdleWaitIfIdle();
			}
			return;
		}
		this._resolveIdleWaitIfIdle();
	}

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		// An abort requested while the run was starting, e.g. during before_agent_start, stops it
		// here. agent_start is awaited before the first request.
		if (event.type === "agent_start" && this._agentRunAbortRequested) {
			this.agent.abort("the user interrupted the run before it started");
		}
		// Record the calls a tool made through ctx.executeTool() and their usage on its result message.
		if (this._nestedToolCalls) {
			if (event.type === "message_start" && event.message.role === "toolResult") {
				const message = event.message;
				const summary = this._nestedToolCalls.takeRecord(message.toolCallId);
				if (summary?.calls) message.nestedCalls = summary.calls;
				if (summary?.usage) {
					message.usage = message.usage ? combineUsage(message.usage, summary.usage) : summary.usage;
				}
			} else if (event.type === "agent_end") {
				this._nestedToolCalls.clear();
			}
		}
		// When a user message starts, check if it's from either queue and remove it BEFORE emitting
		// This ensures the UI sees the updated queue state
		if (event.type === "message_start" && event.message.role === "user") {
			this._overflowRecoveryAttempted = false;
			const messageText = contentText(event.message.content, "");
			if (messageText) {
				// Check steering queue first
				const steeringIndex = this._steeringMessages.indexOf(messageText);
				if (steeringIndex !== -1) {
					this._steeringMessages.splice(steeringIndex, 1);
					this._emitQueueUpdate();
				} else {
					// Check follow-up queue
					const followUpIndex = this._followUpMessages.indexOf(messageText);
					if (followUpIndex !== -1) {
						this._followUpMessages.splice(followUpIndex, 1);
						this._emitQueueUpdate();
					}
				}
			}
		}

		// Emit to extensions first, then notify public listeners.
		await this._emitExtensionEvent(event);
		this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);

		// Handle session persistence
		if (event.type === "message_end") {
			let entryId: string | undefined;
			// Check if this is a custom message from extensions
			if (event.message.role === "custom") {
				// Persist as CustomMessageEntry
				entryId = this.sessionManager.appendCustomMessageEntry(
					event.message.customType,
					event.message.content,
					event.message.display,
					event.message.details,
				);
			} else if (
				event.message.role === "system" ||
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				let message = event.message;
				if (
					this.remoteHost &&
					message.role === "toolResult" &&
					message.toolName === "write" &&
					message.details &&
					typeof message.details === "object" &&
					"diff" in message.details
				) {
					// The live result can show replaced SSH file content. Keep it out of session history.
					const { diff: _diff, ...details } = message.details;
					message = { ...message, details: Object.keys(details).length > 0 ? details : undefined };
				}
				entryId = this.sessionManager.appendMessage(message);
			}
			if (entryId) {
				this._entryIdsByMessage.set(event.message, entryId);
				if (event.message.role === "assistant") {
					this._lastAssistantEntryId = entryId;
					if (
						event.message.usage.cache &&
						event.message.stopReason !== "error" &&
						event.message.stopReason !== "aborted" &&
						event.message.stopReason !== "deferred"
					) {
						this._cacheRewound = false;
					}
				}
				if (event.message.role === "toolResult" && this._runRecordFirstEntryId === undefined) {
					this._runRecordFirstEntryId = entryId;
				}
			}
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			if (event.message.role === "assistant") {
				const assistantMsg = event.message as AssistantMessage;
				this._lastAssistantMessage = assistantMsg;
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this._overflowRecoveryAttempted = false;
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason !== "error" && this._retryAttempt > 0) {
					this._emit({
						type: "auto_retry_end",
						success: true,
						attempt: this._retryAttempt,
					});
					this._retryAttempt = 0;
				}
			}
		}

		// A turn ends after its assistant message and every tool result has been appended,
		// so this is the first point in the run where a context-only custom message can be
		// inserted without landing between a tool call and its result. Flushing after the
		// extension and listener dispatch above also picks up messages that turn_end
		// handlers queued.
		if (event.type === "turn_end") {
			this._lastAssistantToolResults = event.toolResults;
			this._runRecordTurns++;
			this._flushPendingCustomMessages();
		}
	};

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		if (this._agentRunAbortRequested) return false;
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled || this._retryAttempt >= settings.maxRetries) {
			return false;
		}

		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				return this._isRetryableError(message as AssistantMessage);
			}
		}
		return false;
	}

	private _findPersistedMessageEntryId(message: AgentMessage): string | undefined {
		const mapped = this._entryIdsByMessage.get(message);
		if (mapped) return mapped;
		for (const entry of [...this.sessionManager.getBranch()].reverse()) {
			if (entry.type === "message" && entry.message === message) return entry.id;
		}

		const messageIndex = this.agent.state.messages.indexOf(message);
		if (messageIndex < 0) return undefined;
		const projection = this.sessionManager.buildSessionProjection();
		let projectedIndex = 0;
		for (const entry of projection.entries) {
			for (let i = 0; i < entry.messages.length; i++) {
				if (projectedIndex === messageIndex) {
					this._entryIdsByMessage.set(message, entry.sourceEntry.id);
					return entry.sourceEntry.id;
				}
				projectedIndex++;
			}
		}
		return undefined;
	}

	/**
	 * Persistently omit a failed attempt and the tool results that answer its calls. Results are
	 * found in the projected context, so every caller drops the pair together whether the attempt
	 * comes from the current run or a resumed session; an unpaired result fails the next request
	 * (#11227). Callers that already hold the results may pass them, but discovery is the fallback.
	 */
	private _omitRecoveryAttempt(message: AssistantMessage, toolResults: AgentMessage[] = []): void {
		if (toolResults.length === 0) {
			const toolCallIds = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
			const entryId = this._findPersistedMessageEntryId(message);
			const messages = this.agent.state.messages;
			const index = messages.findIndex(
				(m) => m === message || (entryId !== undefined && this._entryIdsByMessage.get(m) === entryId),
			);
			for (const m of index < 0 ? [] : messages.slice(index + 1)) {
				if (m.role === "assistant") break;
				if (m.role === "toolResult" && toolCallIds.has(m.toolCallId)) toolResults.push(m);
			}
		}
		const targets = [message, ...toolResults];
		const targetIds = targets.map((target) => this._findPersistedMessageEntryId(target));
		const unresolvedProjectedTarget = targets.some(
			(target, index) => targetIds[index] === undefined && this.agent.state.messages.includes(target),
		);
		if (unresolvedProjectedTarget) {
			throw new Error("Cannot persist recovery omission because a projected message has no source entry");
		}
		for (const targetId of targetIds) {
			if (!targetId) continue;
			const editId = this.sessionManager.appendContextEdit(targetId, null);
			const entry = this.sessionManager.getEntry(editId);
			if (entry) this._emit({ type: "entry_appended", entry });
		}
		this._refreshFinalizedContext();
	}

	// =========================================================================
	// Run Records
	// =========================================================================

	/**
	 * Append a run record and make it the current one. A run writes one record per attempt; readers
	 * only look at the newest, so an earlier record is superseded rather than rewritten.
	 */
	private _appendRunRecord(data: RunRecordData): void {
		const entryId = this.sessionManager.appendCustomEntry(RUN_RECORD_CUSTOM_TYPE, data);
		const entry = this.sessionManager.getEntry(entryId);
		if (entry?.type !== "custom") return;
		this._runRecord = { id: entry.id, timestamp: entry.timestamp };
		if (data.lastEntryId) this._lastRunLastEntryId = data.lastEntryId;
		this._emit({ type: "entry_appended", entry });
		// A record holds no model content, so re-projecting mid-turn would only drop a persisted tool
		// result the agent loop has not reported yet. Align once the run settles instead.
		if (this.isIdle) this._refreshFinalizedContext();
	}

	/** Record how the run ended, so a failure that outlives this process can be replayed. */
	private _recordRunEnd(message: AssistantMessage): void {
		const messageEntryId = this._findPersistedMessageEntryId(message);
		this._appendRunRecord({
			firstEntryId: this._runRecordFirstEntryId,
			// A response the run has already omitted from the model projection still has an entry;
			// when the lookup fails anyway, the newest assistant entry is the response in question.
			lastEntryId: messageEntryId ?? this._lastAssistantEntryId,
			stopReason: message.stopReason,
			errorMessage: message.errorMessage,
			turns: this._runRecordTurns,
			outcome:
				message.stopReason === "error" ? "failed" : message.stopReason === "aborted" ? "aborted" : "completed",
			// Attempts are absolute: the budget continues across a replay, not just while the process lives.
			attempts: this._retryAttempt,
		});
	}

	/** Charge a retry attempt to the run record while the backoff runs, in case the process dies. */
	private _recordRetryAttempt(attempt: number, errorMessage: string): void {
		if (!this._runRecord) return;
		this._appendRunRecord({
			firstEntryId: this._runRecordFirstEntryId,
			lastEntryId: this._lastRunLastEntryId,
			stopReason: "error",
			errorMessage,
			turns: this._runRecordTurns,
			outcome: "failed",
			attempts: attempt,
		});
	}

	/** Charge an attempt that was scheduled before this run ended, which `_recordRunEnd` overwrote. */
	private _recordRunAttempts(attempts: number): void {
		if (!this._runRecord || attempts === 0) return;
		const record = this._lastRunRecord();
		const data = record ? getRunRecordData(record) : undefined;
		if (!data) return;
		this._appendRunRecord({ ...data, attempts });
	}

	private _lastRunRecord(): CustomEntry<RunRecordData> | undefined {
		return findLastRunRecord(this.sessionManager.getBranch());
	}

	/**
	 * Start a run's record bookkeeping. A replay keeps the chat turn it repeats, so the first entry
	 * and turn count carry over; a fresh prompt starts both over.
	 */
	private _beginRunRecord(replay: boolean): void {
		this._runRecord = undefined;
		if (!replay) {
			this._runRecordFirstEntryId = undefined;
			this._runRecordTurns = 0;
		}
		this._lastRunLastEntryId = undefined;
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			// A substitution seen during an earlier run says nothing about this one, and the re-issue
			// budget is per user turn.
			this._modelMismatch = undefined;
			this._modelReissueCount = 0;
			await this._moduleRegistry.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._moduleRegistry.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._moduleRegistry.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			if (event.message.role === "assistant" && !this._boundaryDispatchedMessages.delete(event.message)) {
				await this._dispatchTurnEndBoundary(event.message, event.toolResults);
			}
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._moduleRegistry.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._moduleRegistry.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const replacement = await this._moduleRegistry.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				this._replaceMessageInPlace(event.message, normalized);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._moduleRegistry.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._moduleRegistry.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
			};
			await this._moduleRegistry.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/** Disconnect from agent events during disposal. */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): void {
		this.beginTeardown();
		try {
			this.abortRetry();
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
			this.agent.abort("the session was shut down");
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		this._disconnectFromAgent();
		this._eventListeners = [];
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = undefined;
			this._cacheWarmer.cancel();
		}
		this._resourceLoader.stopWatchingDiskModules?.();
		cleanupSessionResources(this.sessionId);
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Refresh the public finalized transcript from the canonical session projection. */
	refreshContext(): void {
		this._refreshFinalizedContext();
	}

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current cache-warming state and the policy inputs that produced it. */
	get cacheWarmingStatus(): CacheWarmingStatus | undefined {
		return this._cacheWarmer?.status;
	}

	/** Persist the cache-warming mode and immediately reconcile active warming. */
	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.settingsManager.setCacheWarmingMode(mode);
		this._cacheWarmer?.onModeChanged();
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Under a virtual selection, the physical model and thinking level of the latest successful response. */
	get routedModel(): { model: Model<any>; thinkingLevel?: ThinkingLevel } | undefined {
		if (!this.model || !isVirtualModel(this.model)) return undefined;
		const latest = findLatestResponse(this.agent.state.messages);
		const model = latest && this._modelRuntime.getPhysicalModel(latest.provider, latest.model);
		return model && { model, thinkingLevel: latest?.thinkingLevel };
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	/** Whether the session has no active agent run, compaction, branch summary, retry, or queued continuation. */
	get isIdle(): boolean {
		return !this._isAgentRunActive && !this.isCompacting;
	}

	/**
	 * A run is starting but `agent.prompt()` has not been issued yet: nothing is streaming
	 * and `prompt()` would reject, but a delivery can still be queued on that run.
	 */
	private _isRunStarting(): boolean {
		return this._isAgentPromptPending;
	}

	/** Current effective system prompt, including changes not yet sent to the model. */
	get systemPrompt(): string {
		return buildSystemPrompt(this._runSystemPromptOptions ?? this._baseSystemPromptOptions);
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools, which are the tools declared to the model.
	 * Tools callable through `ctx.executeTool()` while active.
	 */
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}

	/** Get the names of the tools that tools can call through `ctx.executeTool()`. */
	getCallableToolNames(): string[] {
		return this._getCallableTools().map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			outputSchema: definition.outputSchema,
			promptGuidelines: definition.promptGuidelines,
			exposure: this._getToolExposure(definition.name),
			...(definition.namespace ? { namespace: definition.namespace } : {}),
			...(definition.annotations ? { annotations: { ...definition.annotations } } : {}),
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown and hidden tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		const previous = this.getActiveToolNames();
		this._setActiveTools(toolNames);
		// A loadout that deactivates a tool replaces the restored one, whose pending tools are dropped.
		// One that only adds tools, like activating tool_search, keeps them.
		const active = new Set(this.getActiveToolNames());
		if (previous.some((name) => !active.has(name))) this._pendingToolNames.clear();
	}

	private _setActiveTools(toolNames: string[]): void {
		const tools = this._applyToolLoadout(toolNames);
		for (const tool of tools) this._pendingToolNames.delete(tool.name);
		this._rebuildSystemPrompt(tools.map((tool) => tool.name));
	}

	/**
	 * Whether `--tools` and `--exclude-tools` keep the tool registered.
	 */
	private _isAllowedTool(name: string): boolean {
		if (this._excludedTools?.(name)) return false;
		return !this._allowedTools || this._allowedTools(name);
	}

	/**
	 * Whether the tool may be active, which declares it to the model. This also applies to tools
	 * restored from the transcript or set by extensions.
	 */
	private _isActivatable(name: string): boolean {
		return this._isAllowedTool(name);
	}

	private _getToolExposure(name: string): ToolExposure {
		return this._toolDefinitions.get(name)?.definition.exposure ?? "direct";
	}

	/** Tools callable through `ctx.executeTool()`: the active direct tools. */
	private _getCallableTools(active: ReadonlySet<string> = new Set(this.getActiveToolNames())): AgentTool[] {
		return [...this._toolRegistry.values()].filter(
			(tool) => this._getToolExposure(tool.name) === "direct" && active.has(tool.name),
		);
	}

	/**
	 * Set the agent's tools for the given active tool names and return them. The active tools are
	 * the registered, non-hidden ones; they are declared to the model. Active tools with a
	 * `prepareLoadout` hook can change the declared descriptions and hide declarations from
	 * requests (see {@link _installHiddenDeclarationsProjection}).
	 */
	private _applyToolLoadout(toolNames: string[]): AgentTool[] {
		const tools = [...new Set(toolNames)].flatMap((name) => {
			const tool = this._toolRegistry.get(name);
			return tool && this._getToolExposure(name) !== "hidden" && this._isActivatable(name) ? [tool] : [];
		});
		const hooks = tools.flatMap((tool) => {
			const entry = this._toolDefinitions.get(tool.name);
			return entry?.definition.prepareLoadout ? [entry] : [];
		});
		const hidden = new Set<string>();
		let declared = tools;
		if (hooks.length > 0) {
			const loadout: ToolLoadout = {
				declared: tools,
				callable: this._getCallableTools(new Set(tools.map((tool) => tool.name))),
				registered: [...this._toolRegistry.values()],
				getExposure: (name) => this._getToolExposure(name),
				getNamespace: (name) => this._toolDefinitions.get(name)?.definition.namespace,
				getPromptGuidelines: (name) => this._toolPromptGuidelines.get(name) ?? [],
			};
			const descriptions = new Map<string, string>();
			for (const { definition, sourceInfo } of hooks) {
				try {
					const changes = definition.prepareLoadout?.(loadout);
					for (const [name, description] of Object.entries(changes?.descriptions ?? {})) {
						descriptions.set(name, description);
					}
					for (const name of changes?.hiddenDeclarations ?? []) hidden.add(name);
				} catch (error) {
					this._moduleRegistry.emitError({
						moduleName: sourceInfo.path,
						event: "prepare_loadout",
						error: error instanceof Error ? error.message : String(error),
						stack: error instanceof Error ? error.stack : undefined,
					});
				}
			}
			declared = tools.map((tool) => {
				const description = descriptions.get(tool.name);
				return description === undefined ? tool : { ...tool, description };
			});
		}
		this._hiddenDeclarations = hidden;
		this.agent.state.tools = declared;
		return declared;
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	/** Skill catalog budget: 2% of the context window, capped at 5k characters. */
	private _skillsBudgetChars(): number {
		const window = this.model?.contextWindow ?? 0;
		return window > 0 ? Math.min(5000, Math.floor(window * 0.02)) : 5000;
	}

	private _rebuildSystemPrompt(toolNames: string[]): void {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		for (const name of this._toolRegistry.keys()) {
			const snippet = this._toolPromptSnippets.get(name);
			// Tools without a snippet are not listed.
			if (snippet) toolSnippets[name] = snippet;
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt = loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : "";
		const loadedSkills = this._resourceLoader.getSkills().skills;
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		this._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({
			cwd: this.remoteHost?.cwd ?? this._cwd,
			sections: this.remoteHost
				? {
						workspace: `Workspace tools operate on ${this.remoteHost.destination}. Remote commands use the SSH login environment.`,
					}
				: undefined,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			hiddenTools: [...this._hiddenDeclarations],
			toolSnippets,
			toolGuidelines: Object.fromEntries(this._toolPromptGuidelines),
			skillsBudgetChars: this._skillsBudgetChars(),
		});
	}

	/**
	 * Apply a prompt and tool loadout for the next request. Sets the executable tools and
	 * returns a system message patching the prompt sections the model currently has (replayed
	 * from `messages`), or undefined when the prompt is unchanged. Tool changes are declared by
	 * the agent loop before the request.
	 *
	 * A forced prompt does not affect the transcript: the structured sections are still diffed
	 * and persisted, and the forced text is projected onto the request by
	 * {@link _installAgentForcedPromptProjection}.
	 */
	private _preparePromptAndToolLoadout(
		options: NormalizedBuildSystemPromptOptions,
		messages: AgentMessage[] = this.agent.state.messages,
	): SystemMessage | undefined {
		options.selectedTools = this._applyToolLoadout(options.selectedTools).map((tool) => tool.name);
		// The tool list and rules must match the declarations the request carries.
		options.hiddenTools = [...this._hiddenDeclarations];
		const sections = diffSystemPromptSections(
			getCurrentSystemMessage(messages)?.sections ?? {},
			buildSystemPromptSections(options),
		);
		return sections ? { role: "system", content: "", sections, timestamp: Date.now() } : undefined;
	}

	/**
	 * Send a forced prompt as the provider's leading system prompt without recording it.
	 *
	 * A `before_agent_start` handler that returns `systemPrompt` needs that exact text at the
	 * head of the request; a mid-conversation system message would leave the original prompt
	 * in place. The forced text is a rendering of the current prompt, so the transcript keeps
	 * its structured sections and the request is projected instead: the system messages
	 * collapse into one head holding the forced text and the current tools. Runs after the
	 * `context` extension handlers.
	 */
	/**
	 * Remove the declarations that `prepareLoadout` hooks hide from every request. The whole
	 * transcript is filtered with the current set, so the projected declarations stay consistent
	 * across requests and only change when the loadout does.
	 */
	private _installHiddenDeclarationsProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const hidden = this._hiddenDeclarations;
			if (hidden.size === 0) return transformed;
			return transformed.map((message) => {
				if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
				const { toolsAdded, toolsRemoved, ...rest } = message;
				const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
				const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
				return {
					...rest,
					...(added.length > 0 ? { toolsAdded: added } : {}),
					...(removed.length > 0 ? { toolsRemoved: removed } : {}),
				};
			});
		};
	}

	private _installAgentForcedPromptProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const forced = this._runSystemPromptOptions?.forceSystemPrompt;
			return forced === undefined ? transformed : withForcedSystemPrompt(transformed, forced);
		};
	}

	/**
	 * Restore the active tool loadout declared by the session transcript, if it declares one.
	 * Tools reachable only from other tools are never declared, but they do not depend on the active
	 * set, so the transcript's declarations are the whole loadout.
	 */
	private _restoreToolsFromTranscript(): void {
		this._pendingToolNames.clear();
		const messages = this.sessionManager.buildSessionContext().messages;
		const current = getCurrentSystemMessage(messages);
		if (!current) return;
		const names = (current.toolsAdded ?? []).map((tool) => tool.name);
		this._pendingToolNames = new Set(names.filter((name) => this._isAllowedTool(name)));
		this._setActiveTools([...names, ...this._unrecordedExtensionTools(messages, names)]);
	}

	/**
	 * Extension tools the transcript never mentioned.
	 *
	 * A module installed after the branch was recorded registers its tools at startup, but the
	 * transcript declaration is what an earlier resume path trusted, so those tools stayed
	 * inactive even though the extension loaded. Tools the branch added or removed explicitly
	 * keep their recorded state, and tools registered with `defaultActive: false` stay inactive.
	 */
	private _unrecordedExtensionTools(
		messages: ReadonlyArray<AgentMessage>,
		activeNames: ReadonlyArray<string>,
	): string[] {
		const mentioned = new Set<string>();
		for (const message of messages) {
			if (message.role !== "system") continue;
			for (const tool of message.toolsAdded ?? []) mentioned.add(tool.name);
			for (const tool of message.toolsRemoved ?? []) mentioned.add(tool.name);
		}
		const active = new Set(activeNames);
		return [...this._toolRegistry.keys()].filter(
			(name) =>
				!active.has(name) &&
				!mentioned.has(name) &&
				!this._baseToolDefinitions.has(name) &&
				this._isActivatedOnRegistration(name),
		);
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	/**
	 * Start a run from a user or custom message. The session counts as busy from here on, so
	 * messages sent while before_agent_start handlers run are queued into this run instead of
	 * starting another, and an abort requested meanwhile aborts the run as soon as it exists.
	 * @param onStarted Called once the run's messages are prepared, before the first request.
	 */
	private async _startRun(trigger: BeforeAgentStartTrigger, onStarted?: () => void): Promise<void> {
		this._isAgentRunActive = true;
		this._isAgentPromptPending = true;
		this._agentRunAbortRequested = false;
		this._beginRunRecord(trigger.messageType === "continue");
		let messages: AgentMessage[];
		try {
			messages = await this._prepareRun(trigger);
		} catch (error) {
			this._isAgentRunActive = false;
			this._isAgentPromptPending = false;
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			this._resolveIdleWaitIfIdle();
			throw error;
		}
		// Messages held while the run was starting go before its starting messages, as they would
		// have while idle. No run exists yet, so they cannot split a tool call from its result.
		this._flushPendingBashMessages();
		this._flushPendingCustomMessages();
		onStarted?.();

		// Compaction before the prompt may have scheduled a retry; the new prompt replaces it. A replay
		// keeps the failed response it was started for, which routes and repeats that request.
		if (trigger.messageType !== "continue") this._failedResponse = undefined;
		this._recordSelection();
		// The run records the loadout in the transcript; restored tools that did not register by now
		// are dropped, so a tool that never registers does not stay pending.
		this._pendingToolNames.clear();
		let promptIssued = false;
		try {
			const prompting = this.agent.prompt(messages);
			// Past this point the agent owns the queue, so a delivery can steer or follow up
			// instead of being rejected as a second concurrent prompt.
			promptIssued = true;
			this._isAgentPromptPending = false;
			await prompting;
			while (!this._agentRunAbortRequested) {
				if (await this._handlePostAgentRun()) {
					if (this._agentRunAbortRequested) break;
					await this.agent.continue();
					continue;
				}
				if (this._agentRunAbortRequested || !(await this._runBeforeSettleBoundary())) break;
				if (this._agentRunAbortRequested) break;
				await this.agent.continue();
			}
		} finally {
			// A prompt that failed before reaching the agent leaves nothing to steer.
			if (!promptIssued) this._isAgentPromptPending = false;
			if (this._agentRunAbortRequested) this._finishCancelledRetry();
			this._failedResponse = undefined;
			this._lastRunForcedSystemPrompt = this._runSystemPromptOptions?.forceSystemPrompt;
			this._runSystemPromptOptions = undefined;
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			await this._emitAgentSettled();
		}
	}

	/** Whether the newest run on the branch failed. See {@link recoverableRun}. */
	get recoverableRun(): RecoverableRun | undefined {
		return findRecoverableRun(this.sessionManager.getBranch());
	}

	/**
	 * The response `/retry` would replay: the newest failed one, or the failure auto-retry gave up
	 * on. See {@link findReplayableFailure}.
	 */
	private _replayableFailure(): ReplayableFailure | undefined {
		return findReplayableFailure(this.sessionManager.getBranch(), this._lastAssistantEntryId);
	}

	/**
	 * Bring a response back into the model projection by dropping the omission that removed it.
	 *
	 * Auto-retry and `/retry` both omit a failed attempt to keep it out of the next request. Undoing
	 * that is how a failure stopped being a dead end: the response is history again, so the
	 * conversation continues from what the model actually said, and the next `/retry` still has a
	 * failure to replay.
	 */
	private _clearFailureOmission(entryId: string): void {
		this.sessionManager.appendContextEdit(entryId, null);
		this._refreshFinalizedContext();
	}

	/**
	 * Replay the newest failed response.
	 *
	 * The failed response is routed as `failed`, which the request projection uses to pick the
	 * virtual-model route, and the context projection decides what the model sees. Retry attempts the
	 * failed run already spent are charged to this one, so replaying does not reset the budget.
	 *
	 * Auto-retry that ran out of budget leaves a response the branch can no longer replay directly:
	 * every attempt is omitted from the model projection on purpose, so the failure ended up applied
	 * instead of retried. `/retry` there repeats the turn rather than the response, with a fresh
	 * budget, because the user asking again is not the automatic loop that just gave up.
	 *
	 * @throws when the branch holds no failure to replay, for instance because a later message
	 * superseded it.
	 */
	async retryLastRun(): Promise<void> {
		this.assertRuntimeAvailable();
		if (this.isStreaming || this.isCompacting) {
			throw new Error("Cannot retry while the agent or compaction is running.");
		}
		const failure = this._replayableFailure();
		if (!failure) {
			throw new Error("No failed response to retry in this session.");
		}
		if (failure.replay === "response") {
			const failed = this.sessionManager.getEntry(failure.lastEntryId);
			if (failed?.type !== "message" || failed.message.role !== "assistant") {
				throw new Error("No failed response to retry in this session.");
			}
			// The run replays the same turn, so it starts from the failed response instead of a message.
			this._failedResponse = failed.message as AssistantMessage;
			if (failure.attempts > 0) this._retryAttempt = failure.attempts;
			await this._startRun({ messageType: "continue" });
			return;
		}
		// The budget of the run that gave up is spent, and the user asking again is a new run, not a
		// continuation of the loop that exhausted it.
		this._retryAttempt = 0;
		// Every auto-retry attempt was omitted from the model projection, so the continuation that
		// follows would start from the failure it is supposed to replace. Clearing the omission for
		// the request keeps the replay honest: this run repeats the turn against the provider, it does
		// not append a reply on top of the failed one.
		this._clearFailureOmission(failure.lastEntryId);
		await this._startRun({ messageType: "retry" });
	}

	/**
	 * Prepare a run and return its starting messages: compact first when needed, emit
	 * before_agent_start, apply the run's prompt options and tool loadout, and build the starting
	 * message followed by pending nextTurn messages (consumed here) and handler messages, with a
	 * system patch first when the prompt changed.
	 */
	private async _prepareRun(trigger: BeforeAgentStartTrigger): Promise<AgentMessage[]> {
		// Check overflow recovery before sending (including aborted responses). The threshold is
		// checked in prepareInput instead, where the pending input and the routed model are known.
		// The starting message is sent below, so do not call agent.continue() here.
		const lastAssistant = this._findLastAssistantMessage();
		if (lastAssistant) {
			await this._checkCompaction(lastAssistant, false, [], false, false);
		}

		const selectedToolsBefore = this._baseSystemPromptOptions.selectedTools;
		const result = await this._moduleRegistry.emitBeforeAgentStart(trigger, this._baseSystemPromptOptions);
		// Handlers may edit event.systemPromptOptions.selectedTools or call setActiveTools(),
		// which updates the live loadout instead. An explicit edit wins; otherwise the live
		// loadout is authoritative, so a setActiveTools() call is not undone here.
		const handlerEditedTools =
			result.systemPromptOptions.selectedTools.length !== selectedToolsBefore.length ||
			result.systemPromptOptions.selectedTools.some((name, index) => name !== selectedToolsBefore[index]);
		if (!handlerEditedTools) result.systemPromptOptions.selectedTools = this.getActiveToolNames();
		if (isBashOnlyBuild()) {
			result.systemPromptOptions.promptGuidelines = [
				...(result.systemPromptOptions.promptGuidelines ?? []),
				BASH_ONLY_GUIDELINE,
			];
		}

		const messages: AgentMessage[] = [];
		if (trigger.messageType === "continue" || trigger.messageType === "retry") {
			// A replay adds no message of its own; the request repeats the failed turn.
			// `retry` is the same request one run later: every auto-retry attempt was omitted from the
			// model projection, so the conversation already ends with the input that failed.
		} else if (trigger.messageType === "custom") {
			messages.push(trigger.message);
		} else {
			// Normalize images after before_agent_start so extension-driven model selection
			// determines the resize profile used for the request and history.
			const normalized = await this._normalizePromptImages(trigger.images);
			const text =
				normalized.hints.length > 0 ? `${trigger.prompt}\n\n${normalized.hints.join("\n")}` : trigger.prompt;
			messages.push({
				role: "user",
				content: [{ type: "text", text }, ...normalized.images],
				timestamp: Date.now(),
			});
		}
		// Inject any pending "nextTurn" messages as context alongside the starting message
		messages.push(...this._pendingNextTurnMessages);
		this._pendingNextTurnMessages = [];
		messages.push(...this._pendingStartingMessages);
		this._pendingStartingMessages = [];
		for (const msg of result.messages) {
			messages.push({
				role: "custom",
				customType: msg.customType,
				// Untyped extensions can pass null/missing content; normalize at ingestion.
				content: msg.content ?? [],
				display: msg.display,
				details: msg.details,
				timestamp: Date.now(),
			});
		}
		const updateMessage = this._preparePromptAndToolLoadout(result.systemPromptOptions);
		this._runSystemPromptOptions = result.systemPromptOptions;
		if (updateMessage) messages.unshift(updateMessage);
		return messages;
	}

	private async _handlePostAgentRun(): Promise<boolean> {
		const message = this._lastAssistantMessage;
		const toolResults = this._lastAssistantToolResults;
		this._lastAssistantMessage = undefined;
		this._lastAssistantToolResults = [];
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			if (message) this._recordRunEnd(message);
			return false;
		}
		if (!message) return this.agent.hasQueuedMessages();

		if (this._isRetryableError(message) && (await this._prepareRetry(message))) {
			if (this._agentRunAbortRequested) this._finishCancelledRetry();
			this._recordRunEnd(message);
			this._failedResponse = message;
			return !this._agentRunAbortRequested;
		}
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			this._recordRunEnd(message);
			return false;
		}

		const failedAttempts = message.stopReason === "error" ? this._retryAttempt : 0;
		if (message.stopReason === "error" && this._retryAttempt > 0) {
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: this._retryAttempt,
				finalError: message.errorMessage,
			});
			this._retryAttempt = 0;
		}

		this._recordRunEnd(message);
		this._recordRunAttempts(failedAttempts);

		if (await this._checkCompaction(message, true, toolResults, true)) {
			return !this._agentRunAbortRequested;
		}

		// The low-level loop drains both queues before agent_end. Messages queued by
		// agent_end handlers require a fresh run before pre-settlement handlers fire.
		return !this._agentRunAbortRequested && this.agent.hasQueuedMessages();
	}

	private async _runBeforeSettleBoundary(): Promise<boolean> {
		return this.agent.hasQueuedMessages();
	}

	private async _runInputHandlers(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
		if (!this._moduleRegistry.hasHandlers("input")) {
			return { text, images };
		}

		const inputResult = await this._moduleRegistry.emitInput(text, images, source, streamingBehavior);
		if (inputResult.action === "handled") {
			return undefined;
		}
		if (inputResult.action === "transform") {
			return { text: inputResult.text, images: inputResult.images ?? images };
		}
		return { text, images };
	}

	private async _normalizePromptImages(
		images: ImageContent[] | undefined,
	): Promise<{ images: ImageContent[]; hints: string[] }> {
		if (!images) return { images: [], hints: [] };

		const normalizedImages: ImageContent[] = [];
		const hints: string[] = [];
		for (const image of images) {
			const processed = await processImage(Buffer.from(image.data, "base64"), image.mimeType, {
				autoResizeImages: this.settingsManager.getImageAutoResize(),
				resizeOptions: this._limitsModel()?.inputLimits?.images?.resize,
			});
			if (!processed.ok) {
				hints.push(processed.message);
				continue;
			}
			normalizedImages.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
			hints.push(...processed.hints);
		}
		return { images: normalizedImages, hints };
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via nanopi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	/**
	 * Generate a short next-prompt suggestion from the recent conversation.
	 *
	 * Used by the interactive input box as ghost text after an assistant reply.
	 * One-off background completion: never touches agent state, session
	 * persistence, or the transcript, and does not retry. Returns undefined
	 * when no model is selected, the last message is not an assistant reply,
	 * or the request fails or is aborted.
	 */
	async generateNextPromptSuggestion(options: { signal?: AbortSignal } = {}): Promise<string | undefined> {
		const selectedModel = this.model;
		if (!selectedModel || options.signal?.aborted) return undefined;
		const lastMessage = this.messages.at(-1);
		if (lastMessage?.role !== "assistant") return undefined;

		const transcript = serializeConversation(
			convertToLlm(this.messages, this.messageTypes).slice(-NEXT_PROMPT_SUGGESTION_MAX_MESSAGES),
		);
		if (!transcript.trim()) return undefined;

		const { model, apiKey, headers, env } = await this._getSummarizationRequestAuth(selectedModel, options.signal);
		if (options.signal?.aborted) return undefined;

		const trimmedTranscript =
			transcript.length > NEXT_PROMPT_SUGGESTION_MAX_TRANSCRIPT_CHARS
				? transcript.slice(transcript.length - NEXT_PROMPT_SUGGESTION_MAX_TRANSCRIPT_CHARS)
				: transcript;
		const context = normalizeContext({
			systemPrompt: NEXT_PROMPT_SUGGESTION_SYSTEM_PROMPT,
			messages: [
				{
					role: "user",
					content: [
						{
							type: "text",
							text: `<recent-conversation>\n${trimmedTranscript}\n</recent-conversation>\n\nWhat is the user's next message?`,
						},
					],
					timestamp: Date.now(),
				},
			],
		});
		// Single attempt: suggestions are opportunistic; failures just skip the ghost text.
		const requestOptions: SimpleStreamOptions = {
			apiKey,
			headers,
			env,
			signal: options.signal,
			maxTokens: 256,
			cacheRetention: "none",
		};
		const response = await completeSummarization(model, context, requestOptions, this.agent.streamFunction);
		if (response.stopReason === "aborted" || response.stopReason === "error") return undefined;
		return sanitizeNextPromptSuggestion(contentText(response.content, ""));
	}

	async prompt(text: string, options?: PromptOptions): Promise<void> {
		if (this._isEmittingAgentSettled) {
			this._deferredSettledActions.push(async () => await this.prompt(text, options));
			return;
		}
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;
		this.assertRuntimeAvailable();
		// Handle extension commands first (execute immediately, even during streaming)
		// RegisteredModule commands manage their own LLM interaction via nanopi.sendMessage()
		if (expandPromptTemplates && text.startsWith("/")) {
			const handled = await this._tryExecuteExtensionCommand(text);
			if (handled) {
				// RegisteredModule command executed, no prompt to send
				preflightResult?.("handled");
				return;
			}
		}

		if (this._compactionAbortController !== undefined) {
			throw new Error(
				"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
			);
		}

		// Emit input event for extension interception (before skill/template expansion)
		const processedInput = await this._runInputHandlers(
			text,
			options?.images,
			options?.source ?? "interactive",
			this.isStreaming ? options?.streamingBehavior : undefined,
		);
		if (!processedInput) {
			preflightResult?.("handled");
			return;
		}
		const { text: currentText, images: currentImages } = processedInput;

		// Expand skill commands (/skill:name args) and prompt templates (/template args)
		let expandedText = currentText;
		if (expandPromptTemplates) {
			expandedText = this._expandSkillCommand(expandedText);
			expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
		}

		// A prompt sent while a run streams is queued into it, without requiring a model and auth.
		if (this.isStreaming) {
			await this._queuePrompt(expandedText, currentImages, options);
			return;
		}

		// Validate model
		if (!this.model) {
			throw new Error(formatNoModelSelectedMessage());
		}

		const hasConfiguredAuth =
			this._modelRuntime.hasConfiguredAuth(this.model.provider) ||
			(await this._modelRuntime.checkAuth(this.model.provider)) !== undefined;
		if (!hasConfiguredAuth) {
			const isOAuth = this._modelRuntime.isUsingOAuth(this.model.provider);
			if (isOAuth) {
				throw new Error(
					`Authentication failed for "${this.model.provider}". ` +
						`Credentials may have expired or network is unavailable. ` +
						`Run '/login ${this.model.provider}' to re-authenticate.`,
				);
			}
			throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
		}

		// Check again: validating auth yields, so a prompt sent in the same tick may have started a run
		// meanwhile. Starting a second run would fail in agent.prompt() after before_agent_start ran and
		// pending messages were consumed. No await separates this check from _startRun marking the run
		// active, so only one prompt can start.
		if (this.isStreaming) {
			await this._queuePrompt(expandedText, currentImages, options);
			return;
		}
		await this._startRun({ messageType: "user", prompt: expandedText, images: currentImages }, () =>
			preflightResult?.("started"),
		);
	}

	/** Queue an expanded prompt into the active run by its streamingBehavior; throws without one. */
	private async _queuePrompt(
		text: string,
		images: ImageContent[] | undefined,
		options: PromptOptions | undefined,
	): Promise<void> {
		if (!options?.streamingBehavior) {
			throw new Error(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
		}
		if (options.streamingBehavior === "followUp") {
			await this._queueFollowUp(text, images);
		} else {
			await this._queueSteer(text, images, options.steerInterrupt ?? false);
		}
		options.preflightResult?.("queued");
	}

	/**
	 * Try to execute an extension command. Returns true if command was found and executed.
	 */
	private async _tryExecuteExtensionCommand(text: string): Promise<boolean> {
		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._moduleRegistry.getCommand(commandName);
		if (!command) return false;

		// Get command context from extension runner (includes session control methods)
		const ctx = this._moduleRegistry.createCommandContext();

		await this._moduleRegistry.runExtensionOperation(async () => {
			try {
				await command.handler(args, ctx);
			} catch (err) {
				this._moduleRegistry.emitError({
					moduleName: `command:${commandName}`,
					event: "command",
					error: err instanceof Error ? err.message : String(err),
				});
			}
		});
		return true;
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Emits errors via extension runner if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return text; // Unknown skill, pass through

		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch (err) {
			// Emit error like extension commands do
			this._moduleRegistry.emitError({
				moduleName: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return text; // Return original on error
		}
	}

	private async _queueUserInput(
		text: string,
		images: ImageContent[] | undefined,
		behavior: "steer" | "followUp",
		source: InputSource,
		interrupt = false,
	): Promise<QueuedInputDisposition> {
		this.assertRuntimeAvailable();
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		const processedInput = await this._runInputHandlers(
			text,
			images,
			source,
			this.isStreaming ? behavior : undefined,
		);
		if (!processedInput) return "handled";

		let expandedText = this._expandSkillCommand(processedInput.text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		if (behavior === "steer") {
			await this._queueSteer(expandedText, processedInput.images, interrupt);
		} else {
			await this._queueFollowUp(expandedText, processedInput.images);
		}
		return "queued";
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * An interrupting steering message is also delivered between the tool calls of a sequential
	 * batch: the calls that already ran keep their results, the remaining ones are reported as
	 * interrupted. Parallel batches and calls still running when the message arrives are not
	 * preempted; the message reaches the model at the next turn boundary either way.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source (defaults to interactive) and whether the message may interrupt
	 * @throws Error if text is an extension command
	 */
	async steer(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource; interrupt?: boolean },
	): Promise<QueuedInputDisposition> {
		return this._queueUserInput(text, images, "steer", options?.source ?? "interactive", options?.interrupt ?? false);
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async followUp(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		return this._queueUserInput(text, images, "followUp", options?.source ?? "interactive");
	}

	/**
	 * Internal: Queue a steering message (already expanded, no extension command check).
	 */
	private async _queueSteer(text: string, images?: ImageContent[], interrupt = false): Promise<void> {
		this._steeringMessages.push(text);
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		this.agent.steer(
			{
				role: "user",
				content,
				timestamp: Date.now(),
			},
			{ interrupt },
		);
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	private async _queueFollowUp(text: string, images?: ImageContent[]): Promise<void> {
		this._followUpMessages.push(text);
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		this.agent.followUp({ role: "user", content, timestamp: Date.now() });
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	private _throwIfExtensionCommand(text: string): void {
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this._moduleRegistry.getCommand(commandName);

		if (command) {
			throw new Error(
				`RegisteredModule command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles five cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended to state/session once the current turn ends
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 * - Queued run still starting (no agent stream yet): handed to that run, never rejected
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			// Untyped extensions can pass null/missing content; normalize at ingestion.
			content: message.content ?? [],
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
		} else if (this._isRunStarting()) {
			// No stream to steer yet and `agent.prompt()` would reject a second run, so
			// hold the message until the run's first request. `_startRun` drains this
			// queue right before issuing the prompt; draining it here would push the
			// message ahead of the run's own starting messages.
			this._pendingStartingMessages.push(appMessage);
		} else if (this.isStreaming && options?.triggerTurn !== false) {
			if (options?.deliverAs === "followUp") {
				this.agent.followUp(appMessage);
			} else {
				this.agent.steer(appMessage);
			}
		} else if (options?.triggerTurn) {
			if (this._isEmittingAgentSettled) {
				this._deferredSettledActions.push(async () => await this.sendCustomMessage(message, options));
				return;
			}
			await this._startRun({ messageType: "custom", message: appMessage });
		} else if (this.isStreaming) {
			// Appending now would put the message between an assistant tool call and its
			// result, which providers that validate message order reject on replay. Defer
			// to the end of the turn. Nothing is emitted yet: message events must not
			// describe messages the session tree does not contain.
			this._pendingCustomMessages.push(appMessage);
		} else {
			this._appendCustomMessage(appMessage);
		}
	}

	/**
	 * Hand a custom message to the session and report how it landed.
	 *
	 * `sendCustomMessage` is fire-and-forget: it cannot say whether the message will start
	 * a turn, join a running one, or wait for the user's next prompt. A producer whose only
	 * output is that message (a background job's report) has to know which, because a turn
	 * started with nobody attached to it is a report the frontend never shows.
	 *
	 * With `startTurn` it starts a turn only when the session is idle, so a delivery that
	 * races a settling turn is queued for the next prompt instead of colliding with it.
	 *
	 * @returns "started" - a turn is running that this call started
	 *          "queued"  - another run will deliver it (steering, follow-up, or a run still starting)
	 *          "pending" - it waits in the transcript until the next prompt, which will carry it
	 */
	async deliverCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { startTurn?: boolean; deliverAs?: "steer" | "followUp" },
	): Promise<"started" | "queued" | "pending"> {
		const busy = this.isStreaming || this._isRunStarting();
		if (options?.startTurn && !busy && !this.isCompacting) {
			// Starting the run is not awaited: a custom message starts an agent run, and a
			// run only ends when a model stops asking for tools. Awaiting it here would turn
			// a fire-and-forget delivery into a wait on the whole turn.
			this.sendCustomMessage(message, { triggerTurn: true, deliverAs: options.deliverAs }).catch((error) => {
				// The message is the producer's only output: a start that throws must say so.
				throw error;
			});
			return "started";
		}
		if (busy) {
			await this.sendCustomMessage(message, { triggerTurn: true, deliverAs: options?.deliverAs ?? "followUp" });
			return "queued";
		}
		await this.sendCustomMessage(message, { deliverAs: "nextTurn" });
		return "pending";
	}

	private _appendCustomMessage(appMessage: CustomMessage): void {
		this.sessionManager.appendCustomMessageEntry(
			appMessage.customType,
			appMessage.content,
			appMessage.display,
			appMessage.details,
		);
		this._refreshFinalizedContext();
		this._emit({ type: "message_start", message: appMessage });
		this._emit({ type: "message_end", message: appMessage });
	}

	/**
	 * Append custom messages queued while the agent was running.
	 * Called once the current turn's tool results are in agent state and session history.
	 */
	private _flushPendingCustomMessages(): void {
		if (this._pendingCustomMessages.length === 0) return;

		const pending = this._pendingCustomMessages;
		this._pendingCustomMessages = [];
		for (const appMessage of pending) {
			this._appendCustomMessage(appMessage);
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.expandPromptTemplates Whether to dispatch extension commands and expand skill commands and prompt templates. Default: false.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		await this.prompt(text, {
			expandPromptTemplates: options?.expandPromptTemplates ?? false,
			streamingBehavior: options?.deliverAs,
			images,
			source: "extension",
		});
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(): { steering: string[]; followUp: string[] } {
		const steering = [...this._steeringMessages];
		const followUp = [...this._followUpMessages];
		this._steeringMessages = [];
		this._followUpMessages = [];
		this.agent.clearAllQueues();
		this._emitQueueUpdate();
		return { steering, followUp };
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return this._steeringMessages.length + this._followUpMessages.length;
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._steeringMessages;
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return this._followUpMessages;
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		if (this._isAgentRunActive) {
			this._agentRunAbortRequested = true;
		}
		this.abortRetry();
		this.abortCompaction();
		this.abortBranchSummary();
		this.agent.abort("the user interrupted the run");
		await this.waitForIdle();
	}

	async waitForIdle(): Promise<void> {
		if (this.isIdle) {
			return;
		}
		await this._getIdleWaitPromise();
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._moduleRegistry.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelMutationOptions = {}): Promise<void> {
		if (!(await this._modelRuntime.checkAuth(model.provider))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const previousModel = this.model;
		const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
		this.agent.state.model = model;
		this.sessionManager.appendModelChange(model.provider, model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
			this._addPersistedDefaultToNonEmptyScope(model);
		}

		// Apply thinking level for the new model.
		// Per-model thinking level overrides take priority over the global default.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(model, previousModel, "set");
	}

	private _addPersistedDefaultToNonEmptyScope(model: Model<any>): void {
		if (this._scopedModels.length === 0) return;
		if (this._scopedModels.some((scoped) => modelsAreEqual(scoped.model, model))) return;

		this._scopedModels = [...this._scopedModels, { model }];

		const enabledModels = this.settingsManager.getEnabledModels();
		if (!enabledModels?.length) return;

		const modelReference = `${model.provider}/${model.id}`;
		if (enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) return;
		this.settingsManager.setEnabledModels([...enabledModels, modelReference]);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelMutationOptions = {},
	): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableIds = new Set(
			this._modelRuntime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
		);
		const scopedModels = this._scopedModels.filter((scoped) =>
			availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
		);
		if (scopedModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = scopedModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		// Apply model
		this.agent.state.model = next.model;
		this.sessionManager.appendModelChange(next.model.provider, next.model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
			this._addPersistedDefaultToNonEmptyScope(next.model);
		}

		// Apply thinking level for the new model.
		// - Explicit scoped model thinking level overrides defaults
		// - Per-model thinking level overrides take priority over the global default
		// setThinkingLevel clamps to model capabilities.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(next.model, currentModel, "cycle");

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		if (availableModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = availableModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		this.agent.state.model = nextModel;
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
			this._addPersistedDefaultToNonEmptyScope(nextModel);
		}

		// Apply thinking level for the new model.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(nextModel, currentModel, "cycle");

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves the clamped level to the session transcript only if the level actually changes.
	 * Persists the requested level to global defaults only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions = {}): void {
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;

		if (options.persist) {
			this.settingsManager.setDefaultThinkingLevel(level);
		}

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		// Per-model default takes priority when switching to a model that has one
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) {
				return perModel;
			}
		}
		return this.settingsManager.getDefaultThinkingLevel() ?? this.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	/** Generate nanopi's built-in compaction summary for manual and automatic compaction. */
	private async _runDefaultCompaction(
		preparation: CompactionPreparation,
		model: Model<any>,
		customInstructions: string | undefined,
		signal: AbortSignal,
		reason: "manual" | "threshold" | "overflow",
	): Promise<CompactionResult> {
		const attempt = await this._runInContextCompaction(preparation, model, customInstructions, signal, reason);
		if (attempt?.result) return attempt.result;
		// Resolve the request only when nanopi summarizes itself: routing may call models or fail.
		const request = await this._getSummarizationRequestAuth(model, signal);
		const result = await compact(
			preparation,
			request.model,
			request.apiKey,
			request.headers,
			customInstructions,
			signal,
			request.thinkingLevel,
			this.agent.streamFunction,
			request.env,
			this.settingsManager.getRetrySettings(),
			this._summarizationRetryCallbacks({ source: "compaction", reason }),
			undefined, // sessionId
		);
		if (!attempt) return result;
		// Keep the attempt visible in the entry, and bill a rejected in-context response with the summary.
		const usage = attempt.usage && result.usage ? combineUsage(attempt.usage, result.usage) : result.usage;
		const details: CompactionDetails = { ...(result.details as CompactionDetails), inContext: attempt.outcome };
		if (attempt.usage && result.usage) {
			const cacheAttempts = [attempt.usage.cache, ...(details.cacheAttempts ?? [result.usage.cache])].filter(
				(cache) => cache !== undefined,
			);
			if (cacheAttempts.length > 0) details.cacheAttempts = cacheAttempts;
		}
		return { ...result, usage, details };
	}

	/**
	 * Try to summarize inside the live conversation when `compaction.inContext` is on. Returns
	 * undefined when the setting is off. Otherwise `result` is set when the attempt succeeded, and
	 * `outcome` records why it was skipped or how it failed, so the caller can fall back to
	 * `compact()` without hiding the reason. Aborts propagate.
	 */
	private async _runInContextCompaction(
		preparation: CompactionPreparation,
		model: Model<any>,
		customInstructions: string | undefined,
		signal: AbortSignal,
		reason: "manual" | "threshold" | "overflow",
	): Promise<{ result?: CompactionResult; outcome: InContextCompactionOutcome; usage?: Usage } | undefined> {
		if (!this.settingsManager.getCompactionInContext()) return undefined;
		const skip = (skipReason: string) => ({ outcome: { status: "skipped" as const, reason: skipReason } });
		// Overflow recovery cannot repeat a context that already exceeded the window.
		if (reason === "overflow") return skip("overflow recovery");
		// A virtual model routes each request, so the next turn may not use the cached model.
		if (isVirtualModel(model)) return skip("virtual model");
		const projection = this.sessionManager.buildSessionProjection();
		const branchEntries = this.sessionManager.getBranch();
		const thinkingLevel = this.agent.state.thinkingLevel;
		const decision = evaluateInContextCompaction({
			model,
			projection,
			branchEntries,
			preparation,
			thinkingLevel,
		});
		if (!decision.use) return skip(decision.reason);

		const fail = (stage: "rebuild" | "request", error: unknown) => {
			if (signal.aborted) throw error;
			const message = error instanceof Error ? error.message : String(error);
			return {
				outcome: { status: "failed" as const, stage, error: message },
				usage: error instanceof InContextCompactionError ? error.usage : undefined,
			};
		};

		// Replay the request the next turn would send (see _installAgentRequestProjection and the
		// agent loop). The captured context/config pair carries tools, metadata, options, and the
		// resolved API key, so the provider sees the same cache prefix; hand-building these fields
		// used to miss payload entries a provider can key its cache on.
		let messages: Message[];
		let captured: Awaited<ReturnType<Agent["captureNextRequestConfig"]>>;
		try {
			captured = await this.agent.captureNextRequestConfig();
			const transformed = captured.config.transformContext
				? await captured.config.transformContext(projection.messages, signal)
				: projection.messages;
			// Between runs the forced prompt projection is off, but the cached requests used it.
			const forced = this._runSystemPromptOptions ? undefined : this._lastRunForcedSystemPrompt;
			messages = await captured.config.convertToLlm(
				forced === undefined ? transformed : withForcedSystemPrompt(transformed, forced),
			);
		} catch (error) {
			return fail("rebuild", error);
		}

		try {
			const result = await compactInContext(
				preparation,
				model,
				messages,
				{ ...captured.config, signal },
				this.agent.streamFunction,
				customInstructions,
				this.settingsManager.getRetrySettings(),
				this._summarizationRetryCallbacks({ source: "compaction", reason }),
				getCacheComparison(branchEntries, false).previous?.usage.cache?.prefixHash,
			);
			return { result, outcome: (result.details as CompactionDetails).inContext ?? { status: "used" } };
		} catch (error) {
			return fail("request", error);
		}
	}

	private _clearManualCompactionState(): void {
		this._compactionAbortController = undefined;
		this._resolveIdleWaitIfIdle();
	}

	/**
	 * Manually compact the session context.
	 *
	 * This is the manual entry point used by `/compact`, RPC, and extensions. It is
	 * separate from automatic threshold/overflow compaction, which enters through
	 * `_checkCompaction()` and `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * Aborts the current agent operation first. Manual compaction never retries or
	 * continues the interrupted agent turn.
	 *
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		await this.abort();
		this._compactionAbortController = new AbortController();
		this._emit({ type: "compaction_start", reason: "manual" });
		let fromExtension = false;
		let cancelledByExtension = false;
		let compactionError: unknown;

		try {
			const model = this.model;
			if (!model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const settings = this.settingsManager.getCompactionSettings(model);
			const pathEntries = this.sessionManager.getBranch();

			const preparation = prepareCompaction(pathEntries, settings, this.messageTypes, model.contextWindow);
			if (!preparation) {
				// Check why we can't compact
				if (getEntriesAfterLatestCompaction(pathEntries)?.length === 0) {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			let extensionCompaction: CompactionResult | undefined;

			let rewrittenCompaction: Partial<CompactionResult> | undefined;
			const compactionAbortController = this._compactionAbortController;

			const runHandlers = async (replaced?: CompactionResult): Promise<void> => {
				const result = (await this._moduleRegistry.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					replacedSummary: replaced?.summary,
					replacedCompaction: replaced,
					customInstructions,
					reason: "manual",
					willRetry: false,
					signal: compactionAbortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}
				if (!result?.compaction) return;
				if (replaced) {
					rewrittenCompaction = { ...replaced, ...result.compaction };
					fromExtension = true;
					return;
				}
				extensionCompaction = result.compaction as CompactionResult;
				fromExtension = true;
			};

			// A handler that builds a summary of its own answers here. Handlers that rewrite
			// whatever summary exists (a footer of recallable regions, a warning) get a second
			// pass once the default generator has run, carrying its text in `replacedSummary`.
			await runHandlers();

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// RegisteredModule provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by automatic compaction.
				const result = await this._runDefaultCompaction(
					preparation,
					model,
					customInstructions,
					this._compactionAbortController.signal,
					"manual",
				);
				await runHandlers(result);
				summary = rewrittenCompaction?.summary ?? result.summary;
				firstKeptEntryId = rewrittenCompaction?.firstKeptEntryId ?? result.firstKeptEntryId;
				tokensBefore = rewrittenCompaction?.tokensBefore ?? result.tokensBefore;
				usage = rewrittenCompaction?.usage ?? result.usage;
				details = rewrittenCompaction?.details ?? result.details;
			}

			if (this._compactionAbortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
			const newEntries = this.sessionManager.getEntries();
			this._refreshFinalizedContext();
			const estimatedTokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._moduleRegistry && savedCompactionEntry) {
				await this._moduleRegistry.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason: "manual",
					willRetry: false,
				});
			}

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
			this._clearManualCompactionState();
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: compactionResult,
				aborted: false,
				willRetry: false,
			});
			return compactionResult;
		} catch (error) {
			compactionError = error;
			const message = error instanceof Error ? error.message : String(error);
			const aborted = this._compactionAbortController.signal.aborted || cancelledByExtension;
			const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
			this._clearManualCompactionState();
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage,
			});
			throw error;
		} finally {
			this._clearManualCompactionState();
			await this._flushRequestedReloadAfterOperation(compactionError);
		}
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Dispatch automatic compaction after `agent_end` (retry cases only), before prompt
	 * submission, and from `prepareInput`.
	 * Manual compaction does not call this method; it enters through `compact()`.
	 *
	 * Automatic cases:
	 * 1. Overflow with retry: a context-overflow error or recoverable length stop;
	 *    remove the failed assistant message, compact, and retry the turn once.
	 * 2. Overflow without retry: a successful response exceeded the configured
	 *    context window; compact before the next request, preserving the response.
	 * 3. Threshold without retry: valid or estimated context usage crossed the
	 *    configured threshold; compact before the next request needs the context.
	 *
	 * Each case calls `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, that method calls the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 * @param toolResults The tool results of the completing turn
	 * @param deferIdle Whether to leave cases 2 and 3 to the next request instead of compacting now
	 * @param checkThreshold Whether to check case 3 at all
	 * @returns Whether the post-run loop should call `agent.continue()` for overflow recovery or queued messages
	 */
	private async _checkCompaction(
		assistantMessage: AssistantMessage,
		skipAbortedCheck = true,
		toolResults: AgentMessage[] = [],
		deferIdle = false,
		checkThreshold = true,
	): Promise<boolean> {
		const settings = this.settingsManager.getCompactionSettings(this.model);
		if (!settings.enabled) return false;

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model. Under a virtual selection, the
		// physical model that produced the message supplies the limits.
		const messageModel = this._modelForMessage(assistantMessage);
		const sameModel = messageModel !== undefined;
		const contextWindow = (messageModel ?? this.model)?.contextWindow ?? 0;

		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents a stale pre-compaction usage/error
		// from retriggering compaction on the first prompt after compaction.
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		const assistantIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
		if (assistantIsFromBeforeCompaction) {
			return false;
		}

		// Automatic cases 1 and 2: context overflow.
		// A length stop is recoverable when output ended below the model's original desired limit,
		// independent of the configured context size or any context-clamped provider request limit.
		const currentProjection = this.sessionManager.buildSessionProjection();
		const assistantEntryId = this._findPersistedMessageEntryId(assistantMessage);
		const assistantIsProjected =
			assistantEntryId === undefined ||
			currentProjection.entries.some(
				(entry) =>
					entry.sourceEntry.id === assistantEntryId &&
					entry.messages.some((message) => message.role === "assistant"),
			);
		const branch = this.sessionManager.getBranch();
		const assistantIndex = assistantEntryId ? branch.findIndex((entry) => entry.id === assistantEntryId) : -1;
		const entriesAfterAssistant = assistantIndex >= 0 ? branch.slice(assistantIndex + 1) : [];
		const hasPostAssistantContextEdit = entriesAfterAssistant.some((entry) => entry.type === "context_edit");
		const latestAssistantEdit = entriesAfterAssistant
			.filter(
				(entry): entry is ContextEditEntry => entry.type === "context_edit" && entry.targetId === assistantEntryId,
			)
			.at(-1);
		const assistantEntry = assistantIndex >= 0 ? branch[assistantIndex] : undefined;
		// A compaction precedes the entries it keeps in the tree; compare recording times instead.
		const compactedAfterAssistant =
			compactionEntry !== null &&
			assistantEntry !== undefined &&
			Date.parse(compactionEntry.timestamp) > Date.parse(assistantEntry.timestamp);
		const assistantRetainedForExplicitRecovery =
			assistantEntryId === undefined || (!compactedAfterAssistant && latestAssistantEdit?.replacement !== null);
		const assistantUsageMatchesProjection = assistantIsProjected && !hasPostAssistantContextEdit;
		const explicitOverflow = assistantMessage.stopReason === "error" && isContextOverflow(assistantMessage);
		const contextOverflow =
			sameModel &&
			((explicitOverflow && assistantRetainedForExplicitRecovery) ||
				(assistantUsageMatchesProjection && isContextOverflow(assistantMessage, contextWindow)));
		const recoverableLength =
			sameModel && assistantIsProjected && isRecoverableLength(assistantMessage, messageModel.maxTokens);
		if (contextOverflow || recoverableLength) {
			const willRetry = assistantMessage.stopReason !== "stop";

			// Case 2: the response completed successfully. Compact, but do not retry because
			// agent.continue() cannot continue from a completed assistant response.
			if (!willRetry) {
				return deferIdle ? false : await this._runAutoCompaction("overflow", false);
			}

			if (this._overflowRecoveryAttempted) {
				const errorMessage = contextOverflow
					? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
					: "Truncated response recovery failed after one compact-and-retry attempt.";
				this._emit({
					type: "compaction_end",
					reason: "overflow",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage,
				});
				return false;
			}

			// Persistently omit the selected final attempt before post-run recovery compaction.
			this._overflowRecoveryAttempted = true;
			this._omitRecoveryAttempt(assistantMessage, toolResults);
			const retry = await this._runAutoCompaction("overflow", willRetry);
			if (retry) this._failedResponse = assistantMessage;
			return retry;
		}

		// Case 3: threshold compaction without retry. prepareInput runs it before the next
		// request instead, so an idle session pays for no summary nobody reads.
		if (deferIdle || !checkThreshold) return false;
		// For error messages or all-zero usage messages, estimate from the last valid response.
		// This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
		// responses can still compact and do not reset context accounting.
		let contextTokens: number;
		const projection = currentProjection;
		const hasContextEdits = projection.entries.some((entry) => entry.sourceEntry.type === "context_edit");
		const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
		if (hasContextEdits) {
			contextTokens = estimateProjectedContextTokens(projection, branch, this.messageTypes).tokens;
		} else if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages, this.messageTypes);
			// Without provider usage, estimate.tokens is the pure message-size estimate.
			// Only usage-backed estimates need the stale pre-compaction check.
			if (estimate.lastUsageIndex !== null) {
				// Verify the usage source is post-compaction. Kept pre-compaction messages
				// have stale usage reflecting the old (larger) context and would falsely
				// trigger compaction right after one just finished.
				const usageMsg = messages[estimate.lastUsageIndex];
				if (
					compactionEntry &&
					usageMsg.role === "assistant" &&
					(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
				) {
					return false;
				}
			}
			contextTokens = estimate.tokens;
		} else {
			contextTokens = directContextTokens;
		}
		if (shouldCompact(contextTokens, contextWindow, settings, this._tokensSinceLastCompaction())) {
			return await this._runAutoCompaction("threshold", false);
		}
		return false;
	}

	/**
	 * Execute threshold or overflow compaction. Manual compaction uses
	 * `AgentSession.compact()` instead. Both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts` after preparation and extension
	 * interception.
	 *
	 * @param reason Automatic trigger selected by `_checkCompaction()`
	 * @param willRetry Whether to continue the interrupted turn after overflow compaction
	 * @returns Whether the post-run loop should call `agent.continue()`
	 */
	private async _runAutoCompaction(reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean> {
		const model = this.model;
		const settings = this.settingsManager.getCompactionSettings(model);
		let abortController: AbortController | undefined;
		let started = false;
		let fromExtension = false;
		let cancelledByExtension = false;

		try {
			if (!model) {
				return false;
			}

			const pathEntries = this.sessionManager.getBranch();
			const preparation = prepareCompaction(pathEntries, settings, this.messageTypes, model.contextWindow);
			if (!preparation) {
				return false;
			}

			abortController = new AbortController();
			this._autoCompactionAbortController = abortController;
			started = true;
			this._emit({ type: "compaction_start", reason });
			abortController.signal.throwIfAborted();

			let extensionCompaction: CompactionResult | undefined;

			let rewrittenCompaction: Partial<CompactionResult> | undefined;
			// Captured once: the field is cleared while the run unwinds, and the second pass
			// still has to see the same signal.
			const compactionAbortController = abortController;

			const runHandlers = async (replaced?: CompactionResult): Promise<void> => {
				if (!this._moduleRegistry.hasHandlers("session_before_compact")) return;
				const extensionResult = (await this._moduleRegistry.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					replacedSummary: replaced?.summary,
					replacedCompaction: replaced,
					customInstructions: undefined,
					reason,
					willRetry,
					signal: compactionAbortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (extensionResult?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (!extensionResult?.compaction) return;
				if (replaced) {
					rewrittenCompaction = { ...replaced, ...extensionResult.compaction };
					fromExtension = true;
					return;
				}
				extensionCompaction = extensionResult.compaction as CompactionResult;
				fromExtension = true;
			};

			// A handler that builds a summary of its own answers here. Handlers that rewrite
			// whatever summary exists are called again with the default generator's text.
			await runHandlers();
			abortController.signal.throwIfAborted();

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// RegisteredModule provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by manual compaction.
				const compactResult = await this._runDefaultCompaction(
					preparation,
					model,
					undefined,
					abortController.signal,
					reason,
				);
				await runHandlers(compactResult);
				summary = rewrittenCompaction?.summary ?? compactResult.summary;
				firstKeptEntryId = rewrittenCompaction?.firstKeptEntryId ?? compactResult.firstKeptEntryId;
				tokensBefore = rewrittenCompaction?.tokensBefore ?? compactResult.tokensBefore;
				usage = rewrittenCompaction?.usage ?? compactResult.usage;
				details = rewrittenCompaction?.details ?? compactResult.details;
			}
			abortController.signal.throwIfAborted();

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
			const newEntries = this.sessionManager.getEntries();
			this._refreshFinalizedContext();
			const estimatedTokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._moduleRegistry && savedCompactionEntry) {
				await this._moduleRegistry.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason,
					willRetry,
				});
			}

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });

			if (willRetry) return true;

			// Auto-compaction can complete while follow-up/steering/custom messages are waiting.
			// Continue once so queued messages are delivered.
			return this.agent.hasQueuedMessages();
		} catch (error) {
			const message = error instanceof Error ? error.message : "compaction failed";
			const aborted = abortController?.signal.aborted === true || cancelledByExtension;
			if (started) {
				const errorMessage = aborted
					? undefined
					: reason === "overflow"
						? `Context overflow recovery failed: ${message}`
						: `Auto-compaction failed: ${message}`;
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted,
					willRetry: false,
					errorMessage,
				});
			}
			return false;
		} finally {
			if (this._autoCompactionAbortController === abortController) {
				this._autoCompactionAbortController = undefined;
			}
			this._resolveIdleWaitIfIdle();
			await this._flushRequestedReloadAfterOperation();
		}
	}

	/**
	 * Install the mode's memory sampler so `/status` reports the last periodic
	 * sample instead of taking a fresh one.
	 */
	setMemorySampleProvider(provider: (() => MemorySample | undefined) | undefined): void {
		this._memorySamplerMemorySample = provider;
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	async bindModules(bindings: ModuleBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}
		if (bindings.reloadHooks !== undefined) {
			this._runtimeReloadHooks = bindings.reloadHooks;
		}

		this._modulesBound = false;
		this._applyModuleBindings(this._moduleRegistry);
		this._replayModuleFlagValues();
		await this._startRuntime(this._sessionStartEvent);
		this._modulesBound = true;
		this._startDiskModuleWatcher();
		await this._flushRequestedReload();
	}

	/**
	 * Start watching module directories when hot reload is on.
	 *
	 * The watcher only signals; every change goes through `reloadDiskModules()`,
	 * which queues on a busy session and reconciles on an idle one. Keeping one
	 * path means the busy/idle rules a module already relies on
	 * (`ctx.requestReload()`, `onOperationComplete`) apply here unchanged.
	 */
	private _startDiskModuleWatcher(): void {
		if (!this.settingsManager.getModuleHotReload() || !this._resourceLoader.watchDiskModules) {
			this._resourceLoader.stopWatchingDiskModules?.();
			return;
		}
		this._resourceLoader.watchDiskModules(() => {
			if (this._runtimeAvailability === "shuttingDown") return;
			void this.reloadDiskModules().catch((error) => {
				this._moduleRegistry.emitError({
					moduleName: "<hot-reload>",
					event: "reload",
					error: error instanceof Error ? error.message : String(error),
				});
			});
		});
	}

	/**
	 * Re-apply CLI module flag values to the current module runtime.
	 *
	 * `createAgentSessionServices` applies them once at startup; every later
	 * module runtime (session replacement, resource reload) needs the same pass or
	 * `flags.get()` starts returning undefined.
	 */
	private _replayModuleFlagValues(): void {
		if (!this._moduleFlagValues || this._moduleFlagValues.size === 0) {
			return;
		}
		const registeredFlags = this._moduleRegistry.getFlags();
		for (const [name, value] of this._moduleFlagValues) {
			const flag = registeredFlags.get(name);
			if (!flag) continue;
			if (flag.type === "boolean") {
				this._moduleRegistry.setFlagValue(name, true);
			} else if (typeof value === "string") {
				this._moduleRegistry.setFlagValue(name, value);
			}
		}
	}

	private async _startRuntime(
		event: SessionStartEvent,
		beforeSessionStart?: () => void | Promise<void>,
	): Promise<void> {
		await beforeSessionStart?.();
		await this._moduleRegistry.emit(event);
	}

	private _applyModuleBindings(runner: ModuleRegistry): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.agent.state.model = refreshedModel;
	}

	private _bindExtensionCore(runner: ModuleRegistry): void {
		const getLoadedResources = (): LoadedResources => {
			const loader = this._resourceLoader;
			const systemPromptSource = loader.getSystemPromptSource();
			const contextFiles = [
				...(systemPromptSource ? [systemPromptSource] : []),
				...loader.getAppendSystemPromptSources(),
				...loader.getAgentsFiles().agentsFiles,
			].map((file) => ({ path: file.path }));
			return {
				contextFiles,
				skills: loader
					.getSkills()
					.skills.map((skill) => ({ name: skill.name, path: skill.filePath, sourceInfo: skill.sourceInfo })),
				prompts: loader
					.getPrompts()
					.prompts.map((prompt) => ({ name: prompt.name, path: prompt.filePath, sourceInfo: prompt.sourceInfo })),
				extensions: loader
					.getModules()
					.modules.filter((module) => !module.hidden)
					.map((module) => ({ path: module.name, sourceInfo: module.sourceInfo })),
			};
		};
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					this.sendCustomMessage(message, options).catch((err) => {
						runner.emitError({
							moduleName: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				deliverMessage: (message, options) => this.deliverCustomMessage(message, options),
				sendUserMessage: (content, options) => {
					this.sendUserMessage(content, options).catch((err) => {
						runner.emitError({
							moduleName: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data, options) => {
					const entryId = this.sessionManager.appendCustomEntry(customType, data, options);
					const entry = this.sessionManager.getEntry(entryId);
					if (entry) {
						this._emit({ type: "entry_appended", entry });
					}
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				getSettings: () => this.settingsManager.getSettings(),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
				registerBashOperations: (id, operations, powershell) => {
					if (operations) this._bashOperationsBackends.set(id, operations);
					else this._bashOperationsBackends.delete(id);
					if (powershell) this._powerShellOperationsBackends.set(id, powershell);
					else this._powerShellOperationsBackends.delete(id);
				},
				setActiveBashOperations: (id) => {
					this._activeBashOperations = id;
				},
				getActiveBashOperations: () => this._activeBashOperations,
			},
			{
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				isIdle: () => this.isIdle,
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => this.agent.signal,
				abort: () => {
					if (this._extensionAbortHandler) {
						this._extensionAbortHandler();
						return;
					}
					void this.abort();
				},
				hasPendingMessages: () => this.pendingMessageCount > 0,
				requestReload: () => this._requestReload(),
				onOperationComplete: () => this._flushRequestedReload(),
				shutdown: () => {
					if (this._extensionShutdownHandler) {
						this.beginTeardown();
						this._extensionShutdownHandler();
						return;
					}
					this._cancelRequestedReload();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._baseSystemPromptOptions,
				getLoadedResources,
				getMemorySample: this._memorySamplerMemorySample,
				executeTool: (callerId, name, args, options) => this._executeNestedToolCall(callerId, name, args, options),
				getCallableTools: () => this._getCallableTools(),
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
				registerVirtualModel: (definition) => {
					this._modelRuntime.registerVirtualModel(definition);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterVirtualModel: (provider, id) => {
					this._modelRuntime.unregisterVirtualModel(provider, id);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		// Tools that were already activated on registration. A tool whose exposure changes to
		// `direct` or `model-only` (for example from `hidden`) is activated like a new tool.
		const previousActivatedOnRegistration = new Set(
			[...this._toolRegistry.keys()].filter((name) => this._isActivatedOnRegistration(name)),
		);
		const previousActiveToolNames = this.getActiveToolNames();
		const allowedTools = this._allowedTools;

		const registeredTools = this._moduleRegistry.getAllRegisteredTools();
		const allCustomTools = [
			...registeredTools,
			...this._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		].filter((tool) => this._isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => this._isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${name}`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this._moduleRegistry;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this._baseToolDefinitions.values())
				.filter((definition) => this._isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${definition.name}`, {
						source: "builtin",
					}),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => this._isAllowedTool(name));

		if (allowedTools) {
			for (const toolName of this._toolRegistry.keys()) {
				// Naming or matching a tool activates it even when it is not active by default. MCP tools
				// kept registered without being named stay inactive.
				if (allowedTools(toolName) && this._isDeclarable(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				if (this._isActivatedOnRegistration(tool.name)) nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousActivatedOnRegistration.has(toolName) && this._isActivatedOnRegistration(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}
		// Pending tools that are registered now become active.
		nextActiveToolNames.push(...this._pendingToolNames);

		this._setActiveTools([...new Set(nextActiveToolNames)]);
	}

	/** Whether activating the tool declares it to the model. */
	private _isDeclarable(name: string): boolean {
		const exposure = this._getToolExposure(name);
		return exposure === "direct" || exposure === "model-only";
	}

	/** Whether registering the tool activates it, which declares it to the model. */
	private _isActivatedOnRegistration(name: string): boolean {
		return this._isDeclarable(name) && this._toolDefinitions.get(name)?.definition.defaultActive !== false;
	}

	/** Install a runtime from the ResourceLoader's current snapshot. Used by startup and reload. */
	private _loadRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const outputLimits = this.settingsManager.getToolOutputLimits();
		const toolOptions: ToolsOptions = {
			read: { autoResizeImages, limits: outputLimits },
			bash: {
				commandPrefix: shellCommandPrefix,
				shellPath,
				limits: outputLimits,
				operationsProviders: () => Object.fromEntries(this._bashOperationsBackends),
				operationsProvider: () => this._activeBashOperations,
			},
			powershell: {
				limits: outputLimits,
				operationsProviders: () => Object.fromEntries(this._powerShellOperationsBackends),
				operationsProvider: () => this._activeBashOperations,
			},
			grep: { limits: outputLimits },
			find: { limits: outputLimits },
			ls: { limits: outputLimits },
		};
		// A shell-only build must filter the tool factories before calling them.
		const toolNames = isBashOnlyBuild() ? SHELL_ONLY_TOOL_NAMES : undefined;
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: (this.remoteHost?.createTools(toolOptions, toolNames) ??
				createAllToolDefinitions(this._cwd, toolOptions, toolNames));

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this._resourceLoader.getModules();
		// A reload swaps the module set but keeps the runtime, so widgets recorded
		// through `redrawWidget` survive it. Forget the records of modules that are
		// gone, or their widgets would come back on the next session switch.
		const drawn = extensionsResult.runtime.widgetDraws;
		if (drawn) {
			const claimed = new Set<string>();
			for (const module of extensionsResult.modules) {
				for (const key of module.widgetKeys ?? []) claimed.add(key);
			}
			for (const key of [...drawn.keys()]) {
				if (!claimed.has(key)) drawn.delete(key);
			}
		}
		if (!this._moduleRegistry) {
			this._moduleRegistry = new ModuleRegistry(
				extensionsResult.modules,
				extensionsResult.runtime,
				this._cwd,
				this.sessionManager,
				new ModelRegistry(this._modelRuntime, this.agent.streamFunction),
				this.remoteHost,
			);
			if (this._moduleRegistryRef) {
				this._moduleRegistryRef.current = this._moduleRegistry;
			}
			this._bindExtensionCore(this._moduleRegistry);
			this._applyModuleBindings(this._moduleRegistry);
		} else {
			// A hot reload swaps the module set on the registry the session already
			// bound, so command contexts, event handlers, and tool contexts handed
			// out earlier keep pointing at the live object.
			this._moduleRegistry.setModules(extensionsResult.modules);
		}

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: this._baseToolDefinitions.has("read")
				? [...DEFAULT_TOOL_NAMES]
				: ["bash"];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(): Promise<void> {
		this.assertRuntimeAvailable();
		if (!this.isIdle || this.isCompacting || this._moduleRegistry.hasActiveOperation()) {
			throw new Error("Cannot reload while a runtime operation is active");
		}
		await this._performReload(this._runtimeReloadHooks);
	}

	/** Reload settings and resources (skills, prompts). Modules are static:
	 * their registry and registrations survive a reload. */
	private async _reloadRuntime(
		beforeSessionStart: RuntimeReloadCallbacks["beforeSessionStart"],
		onInvalidated: () => void,
	): Promise<void> {
		const builtinToolNames = isBashOnlyBuild() ? SHELL_ONLY_TOOL_NAMES : DEFAULT_TOOL_NAMES;
		const getDefaultTools = () =>
			this._usesDefaultTools
				? applyToolModifiers(this.settingsManager.getDefaultTools() ?? builtinToolNames, this._defaultToolModifiers)
				: [];
		const previousDefaultTools = new Set(getDefaultTools());
		onInvalidated();
		await this.settingsManager.reload();
		this.syncQueueModesFromSettings();
		resetApiProviders();
		await this._resourceLoader.reload();
		// Activate tools newly added to defaultTools. Removed ones stay active, and tools disabled
		// during the session stay disabled unless the setting newly adds them.
		const addedDefaultTools = getDefaultTools().filter((name) => !previousDefaultTools.has(name));
		// Tools the new extensions register later, such as MCP tools, are pending until then.
		for (const name of this.getActiveToolNames()) this._pendingToolNames.add(name);
		this._loadRuntime({
			activeToolNames: [...this.getActiveToolNames(), ...addedDefaultTools],
			includeAllExtensionTools: true,
		});
		if (this._modulesBound) {
			await this._startRuntime({ type: "session_start", reason: "reload" }, beforeSessionStart);
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, (this._modelForMessage(message) ?? this.model)?.contextWindow ?? 0)) return false;
		const { nonRetryableErrorPatterns } = this.settingsManager.getRetrySettings();
		return isRetryableAssistantError(message, { nonRetryableErrorPatterns });
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	private _summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	private _finishCancelledRetry(): void {
		if (this._retryAttempt === 0) return;
		const attempt = this._retryAttempt;
		this._retryAttempt = 0;
		this._emit({
			type: "auto_retry_end",
			success: false,
			attempt,
			finalError: "Retry cancelled",
		});
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	private async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return false;
		}

		this._retryAttempt++;

		if (this._retryAttempt > settings.maxRetries) {
			// Preserve the completed attempt count so post-run handling can emit the final failure.
			this._retryAttempt--;
			return false;
		}

		const delayMs = retryDelayMs(settings, this._retryAttempt, message.retryAfterMs);

		this._emit({
			type: "auto_retry_start",
			attempt: this._retryAttempt,
			maxAttempts: settings.maxRetries,
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
		});

		// Keep the failed attempt in raw history while durably omitting it from model projection.
		this._omitRecoveryAttempt(message);
		// The attempt is charged before the backoff: a process that dies while waiting keeps the budget.
		this._recordRetryAttempt(this._retryAttempt, message.errorMessage || "Unknown error");

		// Wait with exponential backoff (abortable)
		this._retryAbortController = new AbortController();
		try {
			await sleep(delayMs, this._retryAbortController.signal);
		} catch {
			// Aborted during sleep - emit end event so UI can clean up
			this._finishCancelledRetry();
			return false;
		} finally {
			this._retryAbortController = undefined;
		}

		return true;
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this._retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.remoteHost ? undefined : this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		try {
			const result = await executeBashWithOperations(
				resolvedCommand,
				this.sessionManager.getCwd(),
				this.remoteHost?.bash ?? options?.operations ?? createLocalBashOperations({ shellPath }),
				{
					onChunk: (delta) => {
						onChunk?.(delta);
						this._emit({ type: "bash_execution_update", id: options?.id, delta });
					},
					signal: abortController.signal,
					limits: this.settingsManager.getToolOutputLimits(),
				},
			);

			this.recordBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			fullOutputError: result.fullOutputError,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			this.sessionManager.appendMessage(bashMessage);
			this._refreshFinalizedContext();
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashAbortControllers]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		for (const bashMessage of this._pendingBashMessages) {
			this.sessionManager.appendMessage(bashMessage);
		}
		this._pendingBashMessages = [];
		this._refreshFinalizedContext();
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		this._emit({ type: "session_info_changed", name: this.sessionManager.getSessionName() });
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		if (this.isStreaming) {
			throw new Error("Wait for the current response to finish before navigating the session tree.");
		}
		if (this.isCompacting) {
			throw new Error(
				"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
			);
		}

		const oldLeafId = this.sessionManager.getLeafId();
		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const { newLeafId, editorText } = resolveTreeNavigationTarget(targetEntry);

		// No-op only when the selected entry is the leaf and stays the leaf. A user or custom message at
		// the leaf moves it to its parent; one whose parent is the leaf still returns its text for the editor.
		if (targetId === oldLeafId && newLeafId === targetId) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		// Collect entries to summarize (from old leaf to the common ancestor with the new leaf). A selected
		// user or custom message leaves the context too, so it is summarized with the rest of the branch.
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			newLeafId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// Set up abort controller for summarization
		this._branchSummaryAbortController = new AbortController();
		let navigationError: unknown;

		try {
			let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._moduleRegistry.hasHandlers("session_before_tree")) {
				const result = (await this._moduleRegistry.emit({
					type: "session_before_tree",
					preparation,
					signal: this._branchSummaryAbortController.signal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const signal = this._branchSummaryAbortController.signal;
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					...(await this._getSummarizationRequestAuth(this.model!, signal)),
					signal,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					streamFn: this.agent.streamFunction,
					retry: this.settingsManager.getRetrySettings(),
					callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
				summaryUsage = extensionSummary.usage;
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
					summaryUsage,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// Update finalized context from the canonical session projection.
			if (newLeafId !== oldLeafId) this._cacheRewound = !summaryText;
			this._refreshFinalizedContext();
			this._restoreToolsFromTranscript();

			// Emit session_tree event
			await this._moduleRegistry.emit({
				type: "session_tree",
				newLeafId: this.sessionManager.getLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} catch (error) {
			// Preserve the navigation failure so the finally block can report both it and a reload failure.
			navigationError = error;
			throw error;
		} finally {
			this._branchSummaryAbortController = undefined;
			this._resolveIdleWaitIfIdle();
			await this._flushRequestedReloadAfterOperation(navigationError);
		}
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	getSessionStats(): SessionStats {
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let totalMessages = 0;
		let toolCalls = 0;
		const usageTotals = createUsageTotals();

		for (const entry of this.sessionManager.getEntries()) {
			const usage = getSessionEntryUsage(entry);
			if (usage) addUsageToTotals(usageTotals, usage);
			if (entry.type !== "message") continue;
			totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
			} else if (message.role === "assistant") {
				assistantMessages++;
				const assistantMsg = message as AssistantMessage;
				if (Array.isArray(assistantMsg.content)) {
					toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
				}
			}
		}

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens: {
				input: usageTotals.input,
				output: usageTotals.output,
				cacheRead: usageTotals.cacheRead,
				cacheWrite: usageTotals.cacheWrite,
				total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
			},
			cost: usageTotals.cost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this._limitsModel();
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const projection = this.sessionManager.buildSessionProjection();
		const branch = this.sessionManager.getBranch();
		const latestCompaction = getLatestCompactionEntry(branch);

		if (latestCompaction) {
			const projectedAssistants = new Set(
				projection.entries.flatMap((entry) =>
					entry.messages.some(
						(message) =>
							message.role === "assistant" &&
							message.stopReason !== "aborted" &&
							message.stopReason !== "error" &&
							calculateContextTokens(message.usage) > 0,
					)
						? [entry.sourceEntry.id]
						: [],
				),
			);
			const hasPostCompactionUsage = (getEntriesAfterLatestCompaction(branch) ?? []).some((entry) =>
				projectedAssistants.has(entry.id),
			);
			if (!hasPostCompactionUsage) return { tokens: null, contextWindow, percent: null };
		}

		const estimate = estimateProjectedContextTokens(projection, branch, this.messageTypes);
		const percent = (estimate.tokens / contextWindow) * 100;

		return {
			tokens: estimate.tokens,
			contextWindow,
			percent,
		};
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string): Promise<string> {
		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolRenderers: (name) =>
				this._moduleRegistry.resolveToolRenderers(name, () => this.getToolDefinition(name)),
			theme,
			cwd: this.sessionManager.getCwd(),
		});

		return await exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			toolRenderer,
		});
	}

	/**
	 * Export the current session branch to a Markdown file.
	 * @param outputPath Target file path. If omitted, derives one from the session file.
	 * @returns The resolved output file path.
	 */
	exportToMarkdown(outputPath?: string): string {
		return exportSessionToMarkdown(this.sessionManager, { outputPath });
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		return exportSessionToJsonl(this.sessionManager, outputPath);
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of last assistant message.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip aborted messages with no content
				if (msg.stopReason === "aborted" && msg.content.length === 0) return false;
				return true;
			});

		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of (lastAssistant as AssistantMessage).content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	// =========================================================================
	// RegisteredModule System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._moduleRegistry.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._moduleRegistry.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get moduleRegistry(): ModuleRegistry {
		return this._moduleRegistry;
	}

	/**
	 * Message-type table for this session: built-in kinds plus whatever modules
	 * registered. Consumers that project or measure messages (`convertToLlm`,
	 * compaction) take it from here so a registered kind is understood everywhere.
	 */
	get messageTypes(): MessageTypeCodecMap {
		return this._moduleRegistry.messageCodecs;
	}
}

// Package-internal: `ModuleBindings` is how the registry attaches to a session, the two
// dispositions describe what `send()` did with a message it took over, and the reload/mutation
// option bags belong to `AgentSessionRuntime` and the ACP surface. `send()` returns
// `PromptDisposition`, so the union stays inferable without naming it.
export type { ModelMutationOptions, ModuleBindings, PromptDisposition, QueuedInputDisposition, RuntimeReloadCallbacks };
