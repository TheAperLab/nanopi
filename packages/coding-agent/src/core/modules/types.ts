/**
 * RegisteredModule system types.
 *
 * Modules are programmatic components that can:
 * - Subscribe to agent lifecycle events
 * - Register LLM-callable tools
 * - Register commands, keyboard shortcuts, and CLI flags
 * - Interact with the user via UI primitives
 */

import type {
	AgentMessage,
	AgentTool,
	AgentToolCallOutcome,
	AgentToolResult,
	AgentToolUpdateCallback,
	ThinkingLevel,
	ToolExecutionMode,
} from "@nanopi/pi-agent-core";
import type {
	AnyModel,
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	ClassifierApi,
	ConstrainedSamplingConfig,
	ImageApi,
	ImageContent,
	JsonValue,
	Message,
	Model,
	OAuthCredentials,
	OAuthLoginCallbacks,
	Provider,
	ProviderClassifier,
	ProviderHeaders,
	ProviderImages,
	RefreshModelsContext,
	SimpleStreamOptions,
	TextContent,
	ToolResultMessage,
	TranscriptContext,
	Usage,
} from "@nanopi/pi-ai";
import type {
	AutocompleteItem,
	AutocompleteProvider,
	Component,
	DefaultTextStyle,
	EditorComponent,
	EditorTheme,
	KeyId,
	Markdown,
	MarkdownTheme,
	OverlayHandle,
	OverlayOptions,
	TUI,
} from "@nanopi/pi-tui";
import type { Static, TSchema } from "typebox";
import type { RemoteHost } from "../../cloud/remote-host/host.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import type { CompactionPreparation, CompactionResult } from "../compaction/index.ts";
import type { EventBus } from "../event-bus.ts";
import type { ExecOptions, ExecResult } from "../exec.ts";
import type { ReadonlyFooterDataProvider } from "../footer-data-provider.ts";
import type { KeybindingsManager } from "../keybindings.ts";
import type { MemorySample } from "../memory-usage.ts";
import type { MessageTypeRegistry } from "../messages/registry.ts";
import type { CustomMessage } from "../messages.ts";
import type { ModelRegistry } from "../model-registry.ts";
import type { ScopedModel } from "../model-resolver.ts";
import type {
	AppendCustomEntryOptions,
	BranchSummaryEntry,
	CompactionEntry,
	ContextEditEntry,
	CustomEntry,
	ProjectedSessionEntry,
	ReadonlySessionManager,
	SessionEntry,
	SessionManager,
} from "../session-manager.ts";
import type { Settings } from "../settings-manager.ts";
import type { SlashCommandInfo } from "../slash-commands.ts";
import type { SourceInfo } from "../source-info.ts";
import type { BuildSystemPromptOptions, NormalizedBuildSystemPromptOptions } from "../system-prompt.ts";
import type { EditToolDetails } from "../tools/edit.ts";
import type {
	BashOperations,
	BashToolDetails,
	BashToolInput,
	EditToolInput,
	FindToolDetails,
	FindToolInput,
	GrepToolDetails,
	GrepToolInput,
	LsToolDetails,
	LsToolInput,
	PowerShellToolDetails,
	PowerShellToolInput,
	ReadToolDetails,
	ReadToolInput,
	WriteToolInput,
} from "../tools/index.ts";
import type { WriteToolDetails } from "../tools/write.ts";
import type { ModelRoute, ModelRouteRequest, VirtualModelDefinition } from "../virtual-models.ts";

export type { ExecOptions, ExecResult } from "../exec.ts";
export type { AppKeybinding, KeybindingsManager } from "../keybindings.ts";
export type { BuildSystemPromptOptions, NormalizedBuildSystemPromptOptions } from "../system-prompt.ts";
export type { AgentToolResult, AgentToolUpdateCallback, ToolExecutionMode };

// ============================================================================
// UI Context
// ============================================================================

/** Options for extension UI dialogs. */
export interface ModuleUIDialogOptions {
	/** AbortSignal to programmatically dismiss the dialog. */
	signal?: AbortSignal;
	/** Timeout in milliseconds. Dialog auto-dismisses with live countdown display. */
	timeout?: number;
	/** Extra caption line under the title (`select` only). */
	description?: string;
}

/** Placement for extension widgets. */
export type WidgetPlacement = "aboveEditor" | "belowEditor";

/** Options for extension widgets. */
export interface ModuleWidgetOptions {
	/** Where the widget is rendered. Defaults to "aboveEditor". */
	placement?: WidgetPlacement;
}

/** What `setWidget` / `redrawWidget` accept as widget content. */
export type ModuleWidgetContent = string[] | ((tui: TUI, theme: Theme) => Component & { dispose?(): void });

/** A recorded `redrawWidget` write; `undefined` content records the key as cleared. */
export interface ModuleWidgetDraw {
	content: ModuleWidgetContent | undefined;
	options: ModuleWidgetOptions | undefined;
}

/**
 * Raw terminal input listener for extensions.
 *
 * `isEditorFocused` is false while a dialog or overlay owns the keyboard. A
 * raw listener that claims a navigation key must check it before acting: the
 * editor can be empty behind a dialog whose selection needs the same key.
 */
export type TerminalInputHandler = (
	data: string,
	context: { isEditorFocused(): boolean },
) => { consume?: boolean; data?: string } | undefined;

/** Working indicator configuration for the interactive streaming loader. */
export interface WorkingIndicatorOptions {
	/** Animation frames. Use an empty array to hide the indicator entirely. Custom frames are rendered verbatim. */
	frames?: string[];
	/** Frame interval in milliseconds for animated indicators. */
	intervalMs?: number;
}

/** Wrap the current autocomplete provider with additional behavior. */
export type AutocompleteProviderFactory = (current: AutocompleteProvider) => AutocompleteProvider;
export type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;

/**
 * UI context for extensions to request interactive UI.
 * Each mode (interactive, RPC, print) provides its own implementation.
 */
export interface ModuleUIContext {
	/** Show a selector and return the user's choice. */
	select(title: string, options: string[], opts?: ModuleUIDialogOptions): Promise<string | undefined>;

	/** Show a confirmation dialog. */
	confirm(title: string, message: string, opts?: ModuleUIDialogOptions): Promise<boolean>;

	/** Show a text input dialog. */
	input(title: string, placeholder?: string, opts?: ModuleUIDialogOptions): Promise<string | undefined>;

	/** Show a notification to the user. */
	notify(message: string, type?: "info" | "warning" | "error"): void;

	/**
	 * Listen to raw terminal input (interactive mode only). Returns an unsubscribe function.
	 * The handler receives a context with `isEditorFocused()` so navigation shortcuts
	 * do not fire while a dialog or overlay owns the keyboard.
	 */
	onTerminalInput(handler: TerminalInputHandler): () => void;

	/** Set status text in the footer/status bar. Pass undefined to clear. */
	setStatus(key: string, text: string | undefined): void;

	/** Set the working/loading message shown during streaming. Call with no argument to restore default. */
	setWorkingMessage(message?: string): void;

	/** Show or hide the built-in interactive working loader row during streaming. */
	setWorkingVisible(visible: boolean): void;

	/**
	 * Configure the interactive working indicator shown during streaming.
	 *
	 * - Omit the argument to restore the default animated spinner.
	 * - Use `frames: ["●"]` for a static indicator.
	 * - Use `frames: []` to hide the indicator entirely.
	 * - Custom frames are rendered as provided, so extensions must add their own colors.
	 */
	setWorkingIndicator(options?: WorkingIndicatorOptions): void;

	/** Set the label shown for hidden thinking blocks. Call with no argument to restore default. */
	setHiddenThinkingLabel(label?: string): void;

	/**
	 * Read or write a named widget channel instead of an ad-hoc widget key.
	 *
	 * A channel is a `(channel, producer)` pair that two modules agree on without
	 * either of them seeing the other's code: the producer writes, any number of
	 * transforms reshape what is written, and the host draws the result under the
	 * editor. Unlike `setWidget`, the host never inspects the content of a
	 * channel, so the transform owner is free to replace a plain row list with a
	 * component of its own.
	 *
	 * `transforms` are scoped to one ui context (one interactive session) and run
	 * in registration order, so the last registered transform draws the result.
	 * Content is keyed by the caller's label, so a channel event of unknown shape
	 * stays an error instead of being silently rendered as an empty block.
	 */
	channel<T extends ModuleWidgetChannelContent>(channel: ModuleWidgetChannel<T>): ModuleWidgetChannelContext<T>;

	/** Set a widget to display above or below the editor. Accepts string array or component factory. */
	setWidget(key: string, content: string[] | undefined, options?: ModuleWidgetOptions): void;
	setWidget(
		key: string,
		content: ((tui: TUI, theme: Theme) => Component & { dispose?(): void }) | undefined,
		options?: ModuleWidgetOptions,
	): void;

	/**
	 * Write a widget that survives the host rebuilding its editor widgets.
	 *
	 * `setWidget` is a write to the host's current widget table, and the host
	 * clears that table whenever the session changes (`/new`, `/resume`, `/fork`,
	 * `/reload`). A module that writes once at session start therefore loses its
	 * widget on the next switch. `redrawWidget` records the write instead: the
	 * host replays the record after each rebuild, so the widget comes back
	 * without the module listening for the rebuild.
	 *
	 * The record is per key and holds the latest value: `undefined` removes the
	 * key rather than hiding it once, so a widget another module cleared mid
	 * session stays cleared. Unloading the recording module drops its keys.
	 */
	redrawWidget(key: string, content: string[] | undefined, options?: ModuleWidgetOptions): void;
	redrawWidget(
		key: string,
		content: ((tui: TUI, theme: Theme) => Component & { dispose?(): void }) | undefined,
		options?: ModuleWidgetOptions,
	): void;

	/** Set a custom footer component, or undefined to restore the built-in footer.
	 *
	 * The factory receives a FooterDataProvider for data not otherwise accessible:
	 * git branch and extension statuses from setStatus(). Context usage is on
	 * ctx.getContextUsage(), token stats on ctx.sessionManager.getEntries(), model info on ctx.model.
	 */
	setFooter(
		factory:
			| ((tui: TUI, theme: Theme, footerData: ReadonlyFooterDataProvider) => Component & { dispose?(): void })
			| undefined,
	): void;

	/** Set a custom header component (shown at startup, above chat), or undefined to restore the built-in header. */
	setHeader(factory: ((tui: TUI, theme: Theme) => Component & { dispose?(): void }) | undefined): void;

	/** Set the terminal window/tab title. */
	setTitle(title: string): void;

	/** Show a custom component with keyboard focus. */
	custom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: {
			overlay?: boolean;
			/** Overlay positioning/sizing options. Can be static or a function for dynamic updates. */
			overlayOptions?: OverlayOptions | (() => OverlayOptions);
			/** Called with the overlay handle after the overlay is shown. Use to control visibility. */
			onHandle?: (handle: OverlayHandle) => void;
		},
	): Promise<T>;

	/** Paste text into the editor, triggering paste handling (collapse for large content). */
	pasteToEditor(text: string): void;

	/** Set the text in the core input editor. */
	setEditorText(text: string): void;

	/** Get the current text from the core input editor. */
	getEditorText(): string;

	/** Show a multi-line editor for text editing. */
	editor(title: string, prefill?: string): Promise<string | undefined>;

	/** Stack additional autocomplete behavior on top of the built-in provider. */
	addAutocompleteProvider(factory: AutocompleteProviderFactory): void;

	/**
	 * Set a custom editor component via factory function.
	 * Pass undefined to restore the default editor.
	 *
	 * The factory receives:
	 * - `theme`: EditorTheme for styling borders and autocomplete
	 * - `keybindings`: KeybindingsManager for app-level keybindings
	 *
	 * For full app keybinding support (escape, ctrl+d, model switching, etc.),
	 * extend `CustomEditor` from `@nanopi/pi-coding-agent` and call
	 * `super.handleInput(data)` for keys you don't handle.
	 *
	 * @example
	 * ```ts
	 * import { CustomEditor } from "@nanopi/pi-coding-agent";
	 *
	 * class VimEditor extends CustomEditor {
	 *   private mode: "normal" | "insert" = "insert";
	 *
	 *   handleInput(data: string): void {
	 *     if (this.mode === "normal") {
	 *       // Handle vim normal mode keys...
	 *       if (data === "i") { this.mode = "insert"; return; }
	 *     }
	 *     super.handleInput(data);  // App keybindings + text editing
	 *   }
	 * }
	 *
	 * ctx.ui.setEditorComponent((tui, theme, keybindings) =>
	 *   new VimEditor(tui, theme, keybindings)
	 * );
	 * ```
	 */
	setEditorComponent(factory: EditorFactory | undefined): void;

	/** Get the currently configured custom editor factory, or undefined when using the default editor. */
	getEditorComponent(): EditorFactory | undefined;

	/** Get the current theme for styling. */
	readonly theme: Theme;

	/** Get current tool output expansion state. */
	getToolsExpanded(): boolean;

	/** Set tool output expansion state. */
	setToolsExpanded(expanded: boolean): void;

	/**
	 * Hide or show thinking blocks in every rendered assistant message.
	 *
	 * This is the core's own "hide thinking" toggle, so a module that replaces
	 * the thinking display can still honour the choice without the core row.
	 * The setting is not persisted; the caller owns what the value means.
	 */
	setThinkingHidden(hidden: boolean): void;
}

// ============================================================================
// Named widget channels
// ============================================================================

/** Where a channel's output is drawn. Mirrors {@link WidgetPlacement}. */
export type ModuleWidgetChannelPlacement = WidgetPlacement;

/** Options for {@link ModuleWidgetChannelContext.update}. */
export interface ModuleWidgetChannelUpdateOptions {
	/** Where the output is drawn. Defaults to "belowEditor". */
	placement?: ModuleWidgetChannelPlacement;
}

/**
 * What a channel carries: a label the reader shows for unknown content, and a
 * `kind` tag the transform owner may key on.
 */
export interface ModuleWidgetChannelContent {
	/** Human-readable name, e.g. "subagent jobs". Used in diagnostics for content a transform ignores. */
	readonly label: string;
	/** Names the producer's payload shape, e.g. "rows". */
	readonly kind: string;
}

/** Identifies one channel. Two modules agree by importing the same constant. */
export interface ModuleWidgetChannel<T extends ModuleWidgetChannelContent = ModuleWidgetChannelContent> {
	/** Channel id, e.g. "subagent". */
	readonly name: string;
	/** Validates a value written to the channel, narrowing it to `T`. */
	is(value: unknown): value is T;
}

/** A transform owns what a channel draws for one session. */
export type ModuleWidgetChannelTransform<T extends ModuleWidgetChannelContent = ModuleWidgetChannelContent> = (
	content: T,
) => { lines: string[] } | { component: (tui: TUI, theme: Theme) => Component & { dispose?(): void } } | undefined;

/** Producer/reader handle for one channel. */
export interface ModuleWidgetChannelContext<T extends ModuleWidgetChannelContent = ModuleWidgetChannelContent> {
	/** Write content, or clear the channel with undefined. */
	update(content: T | undefined, options?: ModuleWidgetChannelUpdateOptions): void;
	/** Register a transform for this ui context. Returns an unsubscribe function. */
	transform(transform: ModuleWidgetChannelTransform<T>): () => void;
	/** Watch the latest content without drawing it. Replays the current value on subscribe. */
	subscribe(listener: (content: T | undefined) => void): () => void;
}

// ============================================================================
// RegisteredModule Context
// ============================================================================

export interface ContextUsage {
	/** Estimated context tokens, or null if unknown (e.g. right after compaction, before next LLM response). */
	tokens: number | null;
	contextWindow: number;
	/** Context usage as percentage of context window, or null if tokens is unknown. */
	percent: number | null;
}

/** A loaded resource with its origin, as reported by {@link ModuleContext.getLoadedResources}. */
export interface LoadedResource {
	/** File path, or synthetic `builtin:` / `<inline:...>` path. */
	path: string;
	/** Origin and scope metadata, when known. */
	sourceInfo?: SourceInfo;
}

/** Snapshot of the context-file, skill, prompt, and extension resources loaded for the session. */
export interface LoadedResources {
	/** Context files merged into the system prompt (SYSTEM.md, AGENTS.md files, appended prompts). */
	contextFiles: LoadedResource[];
	/** Loaded skills. */
	skills: Array<LoadedResource & { name: string }>;
	/** Loaded prompt templates; `name` is the `/command` without the slash. */
	prompts: Array<LoadedResource & { name: string }>;
	/** Loaded extensions; hidden built-in inline extensions are excluded. */
	extensions: LoadedResource[];
}

export interface CompactOptions {
	customInstructions?: string;
	onComplete?: (result: CompactionResult) => void;
	onError?: (error: Error) => void;
}

/**
 * Context passed to extension event handlers.
 */
export type ModuleMode = "tui" | "rpc" | "json" | "print" | "webui";

export interface ModuleContext {
	/** SSH target for worktree access in a remote-host session. */
	remoteHost?: RemoteHost;
	/** UI methods for user interaction */
	ui: ModuleUIContext;
	/** Current run mode. Use "tui" to guard terminal-only UI such as custom components. */
	mode: ModuleMode;
	/** Whether dialog-capable UI is available (true in TUI and RPC modes) */
	hasUI: boolean;
	/** Current working directory */
	cwd: string;
	/**
	 * The user's agent directory (`~/.nanopi/agent`, or `NANOPI_CODING_AGENT_DIR`).
	 * Host config files, caches, and state an extension keeps for the user belong
	 * here: deriving it from `homedir()` picks up neither the env override nor a
	 * renamed config dir, and two modules that each derive it drift apart.
	 */
	getAgentDir(): string;
	/**
	 * The node invocation that runs *this* installation's entry point, for a
	 * module that has to spawn another session (a subagent, a supervisor).
	 *
	 * The contract is "same entry as the parent", not "the package's bin path":
	 * a single-file build, a source checkout, and a global install each answer
	 * differently, and a module that guesses one of them starts the wrong
	 * binary — or none at all — without failing loudly.
	 */
	resolveHostEntry(): { cmd: string; args: string[] };
	/** Session manager (read-only) */
	sessionManager: ReadonlySessionManager;
	/** Model registry for API key resolution */
	modelRegistry: ModelRegistry;
	/** Current model (may be undefined) */
	model: Model<any> | undefined;
	/** Models scoped to this session (resolved from `--models` /
	 *  `enabledModels` settings against the available catalogue). Same set
	 *  the `/scoped-models` command shows. Empty when no scoping is
	 *  configured (all available models are usable). Read-only snapshot. */
	scopedModels: readonly ScopedModel[];
	/** Current thinking level, when provided by the session runtime. */
	thinkingLevel?: ThinkingLevel;
	/** Whether the agent is idle (not streaming) */
	isIdle(): boolean;
	/** Whether project-local trust is active for this context. */
	isProjectTrusted(): boolean;
	/** The current abort signal, or undefined when the agent is not streaming. */
	signal: AbortSignal | undefined;
	/** Abort the current agent operation */
	abort(): void;
	/** Whether there are queued messages waiting */
	hasPendingMessages(): boolean;
	/** Request a runtime reload after the current extension operation settles. */
	requestReload(): void;
	/** Gracefully shutdown nanopi and exit. Available in all contexts. */
	shutdown(): void;
	/** Get current context usage for the active model. */
	getContextUsage(): ContextUsage | undefined;
	/** Trigger compaction without awaiting completion. */
	compact(options?: CompactOptions): void;
	/** Get the current effective system prompt. */
	getSystemPrompt(): string;
	/** Get the resources (context files, skills, prompts, extensions) loaded for the session. */
	getLoadedResources(): LoadedResources;
	/**
	 * Last memory sample of this process, when the runtime keeps one
	 * (`NANOPI_DEBUG=1`). Callers fall back to sampling on demand.
	 */
	getMemorySample?(): MemorySample | undefined;
}

/** Options for {@link ModuleToolContext.executeTool}. */
export interface ExecuteToolOptions {
	/** Defaults to the calling tool's signal. */
	signal?: AbortSignal;
	/** Receives partial results of the nested tool, in addition to `tool_execution_update` events. */
	onUpdate?: AgentToolUpdateCallback;
}

/**
 * Context passed to tool `execute()` in a session: the extension context plus `executeTool()`
 * for running other tools through the same validation, hooks, and permission checks as
 * model-issued calls.
 *
 * A tool wrapped with `wrapToolDefinition()` without a context factory, such as a built-in tool
 * created with `createBashTool()` and run in a plain `Agent` or called directly, gets no context.
 */
export interface ModuleToolContext extends ModuleContext {
	/** Tools {@link executeTool} can call. */
	readonly tools: readonly AgentTool[];
	/**
	 * Run another tool. The call gets the id `<calling id>/<n>`, and the `tool_call`, `tool_result`,
	 * and `tool_execution_*` events carry `parentToolCallId`. It does not appear in the transcript;
	 * a bounded record of it is kept as `nestedCalls` on the calling tool's result message.
	 *
	 * Never rejects for tool failures: unknown tools, validation errors, blocked calls, and thrown
	 * errors come back as `isError: true`.
	 */
	executeTool(name: string, args: unknown, options?: ExecuteToolOptions): Promise<AgentToolCallOutcome>;
}

/**
 * Extended context for command handlers.
 * Includes session control methods only safe in user-initiated commands.
 */
export interface ModuleCommandContext extends ModuleContext {
	/** Get the current base system-prompt construction options. */
	getSystemPromptOptions(): BuildSystemPromptOptions;

	/** Wait for the agent to finish streaming */
	waitForIdle(): Promise<void>;

	/** Start a new session, optionally with initialization. */
	newSession(options?: {
		parentSession?: string;
		setup?: (sessionManager: SessionManager) => Promise<void>;
		withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
	}): Promise<{ cancelled: boolean }>;

	/** Fork from a specific entry, creating a new session file. */
	fork(
		entryId: string,
		options?: { position?: "before" | "at"; withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	): Promise<{ cancelled: boolean }>;

	/** Navigate to a different point in the session tree. */
	navigateTree(
		targetId: string,
		options?: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string },
	): Promise<{ cancelled: boolean }>;

	/** Switch to a different session file. */
	switchSession(
		sessionPath: string,
		options?: { withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	): Promise<{ cancelled: boolean }>;
}

/**
 * Fresh command-capable context bound to the replacement session after a session switch.
 *
 * This is passed to `withSession()` callbacks on `newSession()`, `fork()`, and `switchSession()`.
 */
export interface ReplacedSessionContext extends ModuleCommandContext {
	sendMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void>;

	sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): Promise<void>;
}

// ============================================================================
// Tool Types
// ============================================================================

/** Rendering options for tool results */
export interface ToolRenderResultOptions {
	/** Whether the result view is expanded */
	expanded: boolean;
	/** Whether this is a partial/streaming result */
	isPartial: boolean;
}

/** Context passed to tool renderers. */
export interface ToolRenderContext<TState = any, TArgs = any> {
	/** Current tool call arguments. Shared across call/result renders for the same tool call. */
	args: TArgs;
	/** Unique id for this tool execution. Stable across call/result renders for the same tool call. */
	toolCallId: string;
	/** Invalidate just this tool execution component for redraw. */
	invalidate: () => void;
	/** Previously returned component for this render slot, if any. */
	lastComponent: Component | undefined;
	/** Shared renderer state for this tool row. Initialized by tool-execution.ts. */
	state: TState;
	/** Working directory for this tool execution. */
	cwd: string;
	/** Whether the tool execution has started. */
	executionStarted: boolean;
	/** Whether the tool call arguments are complete. */
	argsComplete: boolean;
	/** Whether the tool result is partial/streaming. */
	isPartial: boolean;
	/** Whether the result view is expanded. */
	expanded: boolean;
	/** Whether inline images are currently shown in the TUI. */
	showImages: boolean;
	/** Whether the current result is an error. */
	isError: boolean;
	/**
	 * Milliseconds the tool's execution took, from the final result; `undefined` while it runs, when it did not run, or
	 * for results stored before durations were recorded.
	 */
	durationMs: number | undefined;
	/** Horizontal padding configured by the outputPad setting. Renderers with `renderShell: "self"` apply it themselves. */
	outputPad: number;
}

/**
 * How the model reaches a tool. "Callable" means callable from other tools through
 * `ctx.executeTool()`.
 *
 * - `direct`: declared to the model while active, and callable while active.
 * - `model-only`: declared to the model while active, never callable. Use it for orchestrating or
 *   interactive tools.
 * - `hidden`: registered but unreachable. Activating it has no effect.
 *
 * `direct` and `model-only` tools are activated when they are registered; `hidden` tools are not.
 * The active tool set (`getActiveTools`/`setActiveTools`) is the set declared to the model.
 */
export type ToolExposure = "direct" | "model-only" | "hidden";

/**
 * Hints about what a tool does. They come from the tool's
 * author and are not verified; permission extensions can use them to decide which calls to confirm.
 */
export interface ToolAnnotations {
	/** The tool does not modify its environment. */
	readOnlyHint?: boolean;
	/** The tool may delete or overwrite data, rather than only add to it. Meaningful when not read-only. */
	destructiveHint?: boolean;
	/** Repeating a call with the same arguments has no further effect. Meaningful when not read-only. */
	idempotentHint?: boolean;
	/** The tool reaches an open world of external entities, such as the web, rather than a closed domain. */
	openWorldHint?: boolean;
}

/** A group of related tools that belong together. */
export interface ToolNamespace {
	/** Namespace name, for example `docs`. */
	name: string;
	/** Short summary shown once with the group in model-facing tool listings. */
	description?: string;
	/**
	 * Longer usage guidance. Not part of tool listings; tools that describe the namespace on
	 * request return it.
	 */
	instructions?: string;
}

/** The tools of a session as {@link ToolDefinition.prepareLoadout} sees them. */
export interface ToolLoadout {
	/** Tools declared to the model (the active tools), in order, with their original descriptions. */
	readonly declared: readonly AgentTool[];
	/** Tools callable through `ctx.executeTool()`. */
	readonly callable: readonly AgentTool[];
	/** Every registered tool. */
	readonly registered: readonly AgentTool[];
	getExposure(name: string): ToolExposure;
	getNamespace(name: string): ToolNamespace | undefined;
	/** A tool's `promptGuidelines`. Hidden declarations leave them out of the system prompt. */
	getPromptGuidelines(name: string): readonly string[];
}

/** Changes {@link ToolDefinition.prepareLoadout} makes to what the model sees. */
export interface ToolLoadoutChanges {
	/** Model-facing descriptions of declared tools, by tool name. */
	descriptions?: Readonly<Record<string, string>>;
	/**
	 * Declared tools whose declarations requests leave out. They stay active and callable, and the
	 * transcript still declares them, so the active set survives `/tree` and resume.
	 */
	hiddenDeclarations?: readonly string[];
}

/**
 * Tool definition for registerTool().
 */
export interface ToolDefinition<TParams extends TSchema = TSchema, TDetails = unknown, TState = any> {
	/** Tool name (used in LLM tool calls) */
	name: string;
	/** Human-readable label for UI */
	label: string;
	/** Description for LLM */
	description: string;
	/** Optional one-line snippet for the Available tools section in the default system prompt. Custom tools are omitted from that section when this is not provided. */
	promptSnippet?: string;
	/** Optional guideline bullets appended to the default system prompt Guidelines section when this tool is active. */
	promptGuidelines?: string[];
	/** Parameter schema (TypeBox) */
	parameters: TParams;
	/** Optional provider-side constrained sampling request for this tool. Set false to explicitly disable it, equivalent to leaving it undefined. */
	constrainedSampling?: false | ConstrainedSamplingConfig;
	/** Controls whether ToolExecutionComponent renders the standard colored shell or the tool renders its own framing. */
	renderShell?: "default" | "self";

	/** Optional compatibility shim to prepare raw tool call arguments before schema validation. Must return an object conforming to TParams. */
	prepareArguments?: (args: unknown) => Static<TParams>;

	/**
	 * JSON Schema of `structuredContent` in successful results. Tools that declare it should always
	 * set `structuredContent`; programmatic callers then receive it instead of the text content.
	 */
	outputSchema?: TSchema;

	/**
	 * How the model reaches the tool. Default: `"direct"`. See {@link ToolExposure}.
	 */
	exposure?: ToolExposure;

	/** Group the tool belongs to. */
	namespace?: ToolNamespace;

	/** Hints about what the tool does. */
	annotations?: ToolAnnotations;

	/**
	 * Whether registering the tool activates it. Default: `true` for `direct` and `model-only` tools;
	 * other exposures are never activated on registration. A tool with `defaultActive: false` is
	 * activated by naming it in `--tools` or the `defaultTools` setting, or with `setActiveTools()`.
	 */
	defaultActive?: boolean;

	/**
	 * Adjust how the loadout is presented to the model while this tool is active. Called whenever
	 * the active tools change. Tools that orchestrate other tools use it, for example to list the
	 * callable tools in their own description.
	 */
	prepareLoadout?: (loadout: ToolLoadout) => ToolLoadoutChanges | undefined;

	/**
	 * Per-tool execution mode override.
	 * - "sequential": this tool must execute one at a time with other tool calls.
	 * - "parallel": this tool can execute concurrently with other tool calls.
	 *
	 * If omitted, the default execution mode applies.
	 */
	executionMode?: ToolExecutionMode;

	/** Execute the tool. */
	execute(
		toolCallId: string,
		params: Static<TParams>,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
		ctx: ModuleToolContext,
	): Promise<AgentToolResult<TDetails>>;

	/** Custom rendering for tool call display */
	renderCall?: (args: Static<TParams>, theme: Theme, context: ToolRenderContext<TState, Static<TParams>>) => Component;

	/** Custom rendering for tool result display */
	renderResult?: (
		result: AgentToolResult<TDetails>,
		options: ToolRenderResultOptions,
		theme: Theme,
		context: ToolRenderContext<TState, Static<TParams>>,
	) => Component;
}

type AnyToolDefinition = ToolDefinition<any, any, any>;

export type ToolRenderers = Pick<AnyToolDefinition, "renderShell" | "renderCall" | "renderResult">;

/**
 * Chooses how calls to a tool are drawn, including tools that are not registered. `next()` returns
 * the renderers the remaining resolvers, then the registered tool, would use.
 */
export type ToolRendererResolver = (
	toolName: string,
	next: () => ToolRenderers | undefined,
) => ToolRenderers | undefined;

/**
 * Chooses how the row of one tool call is drawn. `next()` returns the row that
 * the remaining resolvers, then the tool's own definition, would draw.
 */
export type ToolRowRendererResolver = (
	toolName: string,
	next: () => ToolRowRenderers | undefined,
) => ToolRowRenderers | undefined;

/** Chooses how a `!` shell command row is drawn; `next()` is the default bordered row. */
export type ShellRendererResolver = (
	state: ShellEntryState,
	next: () => Component,
	theme: Theme,
) => Component | undefined;

/**
 * Preserve parameter inference for standalone tool definitions.
 *
 * Use this when assigning a tool to a variable or passing it through arrays such
 * as `customTools`, where contextual typing would otherwise widen params to
 * `unknown`.
 */
export function defineTool<TParams extends TSchema, TDetails = unknown, TState = any>(
	tool: ToolDefinition<TParams, TDetails, TState>,
): ToolDefinition<TParams, TDetails, TState> & AnyToolDefinition {
	return tool as ToolDefinition<TParams, TDetails, TState> & AnyToolDefinition;
}

// ============================================================================
// Startup/Resource Events
// ============================================================================

export interface ProjectTrustEvent {
	type: "project_trust";
	cwd: string;
}

export type ProjectTrustEventDecision = "yes" | "no" | "undecided";

export interface ProjectTrustEventResult {
	trusted: ProjectTrustEventDecision;
	remember?: boolean;
}

export interface ProjectTrustContext {
	cwd: string;
	mode: ModuleMode;
	hasUI: boolean;
	ui: Pick<ModuleUIContext, "select" | "confirm" | "input" | "notify">;
}

export type ProjectTrustHandler = (
	event: ProjectTrustEvent,
	ctx: ProjectTrustContext,
) => Promise<ProjectTrustEventResult> | ProjectTrustEventResult;

// ============================================================================
// Session Events
// ============================================================================

/** Fired when a session is started, loaded, or reloaded */
export interface SessionStartEvent {
	type: "session_start";
	/** Why this session start happened. */
	reason: "startup" | "reload" | "new" | "resume" | "fork";
	/** Previously active session file. Present for "new", "resume", and "fork". */
	previousSessionFile?: string;
}

/** Fired before forking a session (can be cancelled) */
export interface SessionBeforeForkEvent {
	type: "session_before_fork";
	entryId: string;
	position: "before" | "at";
}

/** Fired before context compaction (can be cancelled or customized) */
export interface SessionBeforeCompactEvent {
	type: "session_before_compact";
	preparation: CompactionPreparation;
	branchEntries: SessionEntry[];
	/**
	 * The summary the earlier handlers of this event left behind, so the last handler can
	 * rewrite what actually gets written. Handlers run in module load order and the first
	 * one that returns a `compaction` replaces everything after it, which used to leave the
	 * final handler unable to see the summary it was post-processing.
	 *
	 * Undefined means no handler produced one yet: the default summary generator runs after
	 * the event, and its text is not available here.
	 */
	replacedSummary?: string;
	/** Result from the default summarizer on the rewrite pass, including its actual cut point. */
	replacedCompaction?: Readonly<CompactionResult>;
	customInstructions?: string;
	/** What triggered the compaction: manual /compact, the context threshold, or context overflow recovery */
	reason: "manual" | "threshold" | "overflow";
	/** True when the aborted turn is retried after this compaction (overflow recovery) */
	willRetry: boolean;
	signal: AbortSignal;
}

/** Fired after context compaction succeeds */
export interface SessionCompactEvent {
	type: "session_compact";
	compactionEntry: CompactionEntry;
	fromExtension: boolean;
	/** What triggered the compaction: manual /compact, the context threshold, or context overflow recovery */
	reason: "manual" | "threshold" | "overflow";
	/** True when the aborted turn is retried after this compaction (overflow recovery) */
	willRetry: boolean;
}

/** Fired before an extension runtime is torn down due to quit, reload, or session replacement. */
export interface SessionShutdownEvent {
	type: "session_shutdown";
	/**
	 * `unload` is a module being removed or replaced by a hot reload: the event
	 * goes to that module alone and the session keeps running. Handlers that
	 * release resources should not distinguish it from the other reasons; code
	 * that must not run mid-session (closing a UI the new module inherits) can.
	 */
	reason: "quit" | "reload" | "new" | "resume" | "fork" | "unload";
	/** Destination session file when shutting down due to session replacement. */
	targetSessionFile?: string;
}

/** Preparation data for tree navigation */
export interface TreePreparation {
	targetId: string;
	oldLeafId: string | null;
	commonAncestorId: string | null;
	entriesToSummarize: SessionEntry[];
	userWantsSummary: boolean;
	/** Custom instructions for summarization */
	customInstructions?: string;
	/** If true, customInstructions replaces the default prompt instead of being appended */
	replaceInstructions?: boolean;
	/** Label to attach to the branch summary entry */
	label?: string;
}

/** Fired before navigating in the session tree (can be cancelled) */
export interface SessionBeforeTreeEvent {
	type: "session_before_tree";
	preparation: TreePreparation;
	signal: AbortSignal;
}

/** Fired after navigating in the session tree */
export interface SessionTreeEvent {
	type: "session_tree";
	newLeafId: string | null;
	oldLeafId: string | null;
	summaryEntry?: BranchSummaryEntry;
	fromExtension?: boolean;
}

export type SessionEvent =
	| SessionStartEvent
	| SessionBeforeForkEvent
	| SessionBeforeCompactEvent
	| SessionCompactEvent
	| SessionShutdownEvent
	| SessionBeforeTreeEvent
	| SessionTreeEvent;

// ============================================================================
// Agent Events
// ============================================================================

/** Fired before a provider request is sent. Can replace the payload. */
export interface BeforeProviderRequestEvent {
	type: "before_provider_request";
	payload: unknown;
}

/**
 * Fired after request headers are assembled, before the provider HTTP call.
 * Handlers mutate `headers` in place (e.g. to inject tracing/session headers);
 * the return value is ignored. A `null` value deletes that header.
 */
export interface BeforeProviderHeadersEvent {
	type: "before_provider_headers";
	headers: ProviderHeaders;
}

interface BeforeAgentStartEventBase {
	type: "before_agent_start";
	/** The current system prompt, rendered from systemPromptOptions and earlier handler changes. */
	readonly systemPrompt: string;
	/** Mutable prompt sections. Later handlers observe mutations made by earlier handlers. */
	systemPromptOptions: NormalizedBuildSystemPromptOptions;
}

/** A run started by a submitted prompt, RPC prompt, or `nanopi.sendUserMessage()`. */
export interface BeforeAgentStartUserEvent extends BeforeAgentStartEventBase {
	messageType: "user";
	/** The raw user prompt text (after expansion). */
	prompt: string;
	/** Images attached to the user prompt, if any. */
	images?: ImageContent[];
}

/** A run started by `nanopi.sendMessage(..., { triggerTurn: true })` while idle. */
export interface BeforeAgentStartCustomEvent extends BeforeAgentStartEventBase {
	messageType: "custom";
	/** The custom message that starts the run. */
	message: CustomMessage;
}

/** A run that replays the last turn, started by `/retry`. */
export interface BeforeAgentStartContinueEvent extends BeforeAgentStartEventBase {
	messageType: "continue";
}

/**
 * A run that asks the provider again without replaying a response: `/retry` after auto-retry
 * exhausted its budget, where the failed response stays out of the model projection.
 */
export interface BeforeAgentStartRetryEvent extends BeforeAgentStartEventBase {
	messageType: "retry";
}

/** Fired before a run starts from a user message, an idle custom message with `triggerTurn`, or a replay. */
export type BeforeAgentStartEvent =
	| BeforeAgentStartUserEvent
	| BeforeAgentStartCustomEvent
	| BeforeAgentStartContinueEvent
	| BeforeAgentStartRetryEvent;

/** Fired when an agent loop starts */
export interface AgentStartEvent {
	type: "agent_start";
}

/** Fired when an agent loop ends */
export interface AgentEndEvent {
	type: "agent_end";
	messages: AgentMessage[];
}

export type AgentActivityOutcome = "completed" | "aborted" | "error";

export interface CustomEntryDraft {
	type: "custom";
	customType: string;
	data?: unknown;
}

export interface CustomMessageEntryDraft {
	type: "custom_message";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: unknown;
}

export interface ContextEditEntryDraft {
	type: "context_edit";
	targetId: string;
	replacement: ContextEditEntry["replacement"];
}

export interface CompactionEntryDraft {
	type: "compaction";
	summary: string;
	/** Null creates a self-retaining compaction that keeps no preceding entries. */
	firstKeptEntryId: string | null;
	details?: unknown;
	usage?: Usage;
}

export type SessionBoundaryDraft =
	| CustomEntryDraft
	| CustomMessageEntryDraft
	| ContextEditEntryDraft
	| CompactionEntryDraft;

export interface BoundaryContextPreview {
	contextEntries: ProjectedSessionEntry[];
	contextMessages: AgentMessage[];
	llmMessages: Message[];
	pendingMessages: AgentMessage[];
	canContinue: boolean;
}

export interface BoundaryState {
	entries: SessionBoundaryDraft[];
	continue: boolean;
	context: BoundaryContextPreview;
	outcome: AgentActivityOutcome;
}

export interface BoundaryResult {
	entries?: SessionBoundaryDraft[];
	continue?: boolean;
}

/** Fired after an agent run has fully settled and no automatic retry, compaction, or queued continuation will run. */
export interface AgentSettledEvent {
	type: "agent_settled";
	/** Whether the run ended because it was aborted, for example with Escape. */
	aborted: boolean;
	/**
	 * The session's messages at settle time, read-only. A handler that has to judge
	 * the run (did it end in a question? did it write the file it claimed?) reads
	 * the transcript here instead of keeping its own copy.
	 */
	messages?: readonly AgentMessage[];
}

/** Fired at the end of each turn */
/** Emitted when a turn starts. A turn is one user input plus the full agent run it triggers. */
export interface TurnStartEvent {
	type: "turn_start";
	turnIndex: number;
	timestamp: number;
}

export interface TurnEndEvent extends BoundaryState {
	type: "turn_end";
	turnIndex: number;
	message: AgentMessage;
	toolResults: ToolResultMessage[];
	messageEntryId: string;
	toolResultEntryIds: string[];
}

/** Fired when a message starts (user, assistant, or toolResult) */
export interface MessageStartEvent {
	type: "message_start";
	message: AgentMessage;
}

/** Fired during assistant message streaming with token-by-token updates */
export interface MessageUpdateEvent {
	type: "message_update";
	message: AgentMessage;
	assistantMessageEvent: AssistantMessageEvent;
}

/** Fired when a message ends */
export interface MessageEndEvent {
	type: "message_end";
	message: AgentMessage;
}

/** Fired when a tool starts executing */
export interface ToolExecutionStartEvent {
	type: "tool_execution_start";
	toolCallId: string;
	toolName: string;
	args: any;
	/** Set when another tool made this call. */
	parentToolCallId?: string;
}

/** Fired during tool execution with partial/streaming output */
export interface ToolExecutionUpdateEvent {
	type: "tool_execution_update";
	toolCallId: string;
	toolName: string;
	args: any;
	partialResult: any;
	/** Set when another tool made this call. */
	parentToolCallId?: string;
}

/** Fired when a tool finishes executing */
export interface ToolExecutionEndEvent {
	type: "tool_execution_end";
	toolCallId: string;
	toolName: string;
	result: any;
	isError: boolean;
	/** Milliseconds `execute()` took, measured with a monotonic clock; absent when the tool did not run. */
	durationMs?: number;
	/** Set when another tool made this call. */
	parentToolCallId?: string;
}

// ============================================================================
// Model Events
// ============================================================================

export type ModelSelectSource = "set" | "cycle" | "restore";

/** Fired when a new model is selected */
export interface ModelSelectEvent {
	type: "model_select";
	model: Model<any>;
	previousModel: Model<any> | undefined;
	source: ModelSelectSource;
}

// ============================================================================
// User Bash Events
// ============================================================================

// ============================================================================
// Input Events
// ============================================================================

/** Source of user input */
export type InputSource = "interactive" | "rpc" | "extension" | "webui";

/** Fired when user input is received, before agent processing */
export interface InputEvent {
	type: "input";
	/** The input text */
	text: string;
	/** Attached images, if any */
	images?: ImageContent[];
	/** Where the input came from */
	source: InputSource;
	/** How the input will be delivered during streaming, or undefined when idle */
	streamingBehavior?: "steer" | "followUp";
}

/** Result from input event handler */
export type InputEventResult =
	| { action: "continue" }
	| { action: "transform"; text: string; images?: ImageContent[] }
	| { action: "handled" };

// ============================================================================
// Tool Events
// ============================================================================

interface ToolCallEventBase {
	type: "tool_call";
	/**
	 * The call's id. For calls another tool made (with `parentToolCallId` set), nanopi assigns
	 * `<parent id>/<n>`; such ids never appear as tool calls or tool results in the transcript, only
	 * in the parent result's `nestedCalls` record.
	 */
	toolCallId: string;
	/** Set when another tool issued this call. */
	parentToolCallId?: string;
}

export interface BashToolCallEvent extends ToolCallEventBase {
	toolName: "bash";
	input: BashToolInput;
}

export interface PowerShellToolCallEvent extends ToolCallEventBase {
	toolName: "powershell";
	input: PowerShellToolInput;
}

export interface ReadToolCallEvent extends ToolCallEventBase {
	toolName: "read";
	input: ReadToolInput;
}

export interface EditToolCallEvent extends ToolCallEventBase {
	toolName: "edit";
	input: EditToolInput;
}

export interface WriteToolCallEvent extends ToolCallEventBase {
	toolName: "write";
	input: WriteToolInput;
}

export interface GrepToolCallEvent extends ToolCallEventBase {
	toolName: "grep";
	input: GrepToolInput;
}

export interface FindToolCallEvent extends ToolCallEventBase {
	toolName: "find";
	input: FindToolInput;
}

export interface LsToolCallEvent extends ToolCallEventBase {
	toolName: "ls";
	input: LsToolInput;
}

export interface CustomToolCallEvent extends ToolCallEventBase {
	toolName: string;
	input: Record<string, unknown>;
}

/**
 * Fired before a tool executes. Can block.
 *
 * `event.input` is mutable. Mutate it in place to patch tool arguments before execution.
 * Later `tool_call` handlers see earlier mutations. No re-validation is performed after mutation.
 */
export type ToolCallEvent =
	| BashToolCallEvent
	| PowerShellToolCallEvent
	| ReadToolCallEvent
	| EditToolCallEvent
	| WriteToolCallEvent
	| GrepToolCallEvent
	| FindToolCallEvent
	| LsToolCallEvent
	| CustomToolCallEvent;

interface ToolResultEventBase {
	type: "tool_result";
	/** The call's id; `<parent id>/<n>` for nested calls, see `ToolCallEvent`. */
	toolCallId: string;
	/** Set when another tool issued this call. */
	parentToolCallId?: string;
	input: Record<string, unknown>;
	content: (TextContent | ImageContent)[];
	/**
	 * Machine-readable result for tools that declare an `outputSchema`. Handlers that redact
	 * `content` should also replace this; replacing `content` alone drops it.
	 */
	structuredContent?: JsonValue;
	isError: boolean;
	/** Usage from the tool execution itself, if available. */
	usage?: Usage;
}

export interface BashToolResultEvent extends ToolResultEventBase {
	toolName: "bash";
	details: BashToolDetails | undefined;
}

export interface PowerShellToolResultEvent extends ToolResultEventBase {
	toolName: "powershell";
	details: PowerShellToolDetails | undefined;
}

export interface ReadToolResultEvent extends ToolResultEventBase {
	toolName: "read";
	details: ReadToolDetails | undefined;
}

export interface EditToolResultEvent extends ToolResultEventBase {
	toolName: "edit";
	details: EditToolDetails | undefined;
}

export interface WriteToolResultEvent extends ToolResultEventBase {
	toolName: "write";
	details: WriteToolDetails | undefined;
}

export interface GrepToolResultEvent extends ToolResultEventBase {
	toolName: "grep";
	details: GrepToolDetails | undefined;
}

export interface FindToolResultEvent extends ToolResultEventBase {
	toolName: "find";
	details: FindToolDetails | undefined;
}

export interface LsToolResultEvent extends ToolResultEventBase {
	toolName: "ls";
	details: LsToolDetails | undefined;
}

export interface CustomToolResultEvent extends ToolResultEventBase {
	toolName: string;
	details: unknown;
}

/** Fired after a tool executes. Can modify result. */
export type ToolResultEvent =
	| BashToolResultEvent
	| PowerShellToolResultEvent
	| ReadToolResultEvent
	| EditToolResultEvent
	| WriteToolResultEvent
	| GrepToolResultEvent
	| FindToolResultEvent
	| LsToolResultEvent
	| CustomToolResultEvent;

// Type guards for ToolResultEvent
export function isBashToolResult(e: ToolResultEvent): e is BashToolResultEvent {
	return e.toolName === "bash";
}
export function isPowerShellToolResult(e: ToolResultEvent): e is PowerShellToolResultEvent {
	return e.toolName === "powershell";
}
export function isReadToolResult(e: ToolResultEvent): e is ReadToolResultEvent {
	return e.toolName === "read";
}
export function isEditToolResult(e: ToolResultEvent): e is EditToolResultEvent {
	return e.toolName === "edit";
}
export function isWriteToolResult(e: ToolResultEvent): e is WriteToolResultEvent {
	return e.toolName === "write";
}
export function isGrepToolResult(e: ToolResultEvent): e is GrepToolResultEvent {
	return e.toolName === "grep";
}
export function isFindToolResult(e: ToolResultEvent): e is FindToolResultEvent {
	return e.toolName === "find";
}
export function isLsToolResult(e: ToolResultEvent): e is LsToolResultEvent {
	return e.toolName === "ls";
}

/**
 * Type guard for narrowing ToolCallEvent by tool name.
 *
 * Built-in tools narrow automatically (no type params needed):
 * ```ts
 * if (isToolCallEventType("bash", event)) {
 *   event.input.command;  // string
 * }
 * ```
 *
 * Custom tools require explicit type parameters:
 * ```ts
 * if (isToolCallEventType<"my_tool", MyToolInput>("my_tool", event)) {
 *   event.input.action;  // typed
 * }
 * ```
 *
 * Note: Direct narrowing via `event.toolName === "bash"` doesn't work because
 * CustomToolCallEvent.toolName is `string` which overlaps with all literals.
 */
export function isToolCallEventType(toolName: "bash", event: ToolCallEvent): event is BashToolCallEvent;
export function isToolCallEventType(toolName: "powershell", event: ToolCallEvent): event is PowerShellToolCallEvent;
export function isToolCallEventType(toolName: "read", event: ToolCallEvent): event is ReadToolCallEvent;
export function isToolCallEventType(toolName: "edit", event: ToolCallEvent): event is EditToolCallEvent;
export function isToolCallEventType(toolName: "write", event: ToolCallEvent): event is WriteToolCallEvent;
export function isToolCallEventType(toolName: "grep", event: ToolCallEvent): event is GrepToolCallEvent;
export function isToolCallEventType(toolName: "find", event: ToolCallEvent): event is FindToolCallEvent;
export function isToolCallEventType(toolName: "ls", event: ToolCallEvent): event is LsToolCallEvent;
export function isToolCallEventType<TName extends string, TInput extends Record<string, unknown>>(
	toolName: TName,
	event: ToolCallEvent,
): event is ToolCallEvent & { toolName: TName; input: TInput };
export function isToolCallEventType(toolName: string, event: ToolCallEvent): boolean {
	return event.toolName === toolName;
}

/** Union of all event types */
export type ModuleEvent =
	| ProjectTrustEvent
	| SessionEvent
	| BeforeProviderRequestEvent
	| BeforeProviderHeadersEvent
	| BeforeAgentStartEvent
	| AgentStartEvent
	| AgentEndEvent
	| AgentSettledEvent
	| TurnStartEvent
	| TurnEndEvent
	| MessageStartEvent
	| MessageUpdateEvent
	| MessageEndEvent
	| ToolExecutionStartEvent
	| ToolExecutionUpdateEvent
	| ToolExecutionEndEvent
	| ModelSelectEvent
	| InputEvent
	| ToolCallEvent
	| ToolResultEvent;

// ============================================================================
// Event Results
// ============================================================================

export type BeforeProviderRequestEventResult = unknown;

export type TurnEndEventResult = BoundaryResult;

export interface ToolCallEventResult {
	/** Block tool execution. To modify arguments, mutate `event.input` in place instead. */
	block?: boolean;
	reason?: string;
	/**
	 * Hint that the agent should stop after the current tool batch when this call is blocked.
	 * Early termination only happens when every finalized tool result in the batch sets this to true.
	 */
	terminate?: boolean;
}

/**
 * Changes a `tool_result` handler makes. Omitted fields stay as they are, except that replacing
 * `content` without returning `structuredContent` drops the structured content, because it may no
 * longer match. Return it along with `content` to keep it.
 */
export interface ToolResultEventResult {
	content?: (TextContent | ImageContent)[];
	details?: unknown;
	structuredContent?: JsonValue;
	isError?: boolean;
	usage?: Usage;
}

export interface MessageEndEventResult {
	/** Replace the finalized message. The replacement must keep the original message role. */
	message?: AgentMessage;
}

export interface BeforeAgentStartEventResult {
	message?: Pick<CustomMessage, "customType" | "content" | "display" | "details">;
	/** Replace the complete system prompt for this turn. Later handlers observe this exact override. */
	systemPrompt?: string;
}

export interface SessionBeforeForkResult {
	cancel?: boolean;
	skipConversationRestore?: boolean;
}

export interface SessionBeforeCompactResult {
	cancel?: boolean;
	/**
	 * The summary to write. Fields the handler leaves out inherit the summary it replaced
	 * (`replacedSummary` on the event), so a handler that only rewrites the text does not
	 * have to restate the cut point, the token count, or the usage.
	 */
	compaction?: Partial<CompactionResult>;
}

export interface SessionBeforeTreeResult {
	cancel?: boolean;
	summary?: {
		summary: string;
		details?: unknown;
		usage?: Usage;
	};
	/** Override custom instructions for summarization */
	customInstructions?: string;
	/** Override whether customInstructions replaces the default prompt */
	replaceInstructions?: boolean;
	/** Override label to attach to the branch summary entry */
	label?: string;
}

// ============================================================================
// Message and Entry Rendering
// ============================================================================

export interface MessageRenderOptions {
	expanded: boolean;
	/** Horizontal padding configured by the outputPad setting. */
	outputPad: number;
}

/** What `registerMessageType` accepts. */
export interface MessageTypeRegistration {
	/** Message `role` the codec handles, e.g. "notification". */
	kind: string;
	/** Required when `kind` is "custom": narrows the codec to this custom type. */
	customType?: string;
	/** Project one message into the LLM context. Return [] to keep it out of the request. */
	toLlm: (message: AgentMessage) => Message[];
	/** Rough token estimate used by compaction. Chars/4 is the convention. */
	estimateTokens?: (message: AgentMessage) => number;
	/** Draw the message in the interactive transcript. */
	renderRun?: (message: AgentMessage, options: MessageRunRenderOptions) => Component | undefined;
}

export interface MessageTypeRegistrationHandle {
	/** True when the codec is in the session's table and this registration still owns it. */
	isRegistered(): boolean;
	/** Remove the codec, but only if this registration is the one that installed it. */
	unregister(): void;
}

/**
 * Options a run renderer receives.
 *
 * `MessageCodecRenderOptions` in `core/messages/codec.ts` carries the same two extra fields for the
 * runtime codec table; the two are structurally interchangeable, so a codec renders through either.
 * They used to share this name, which only compiled because a named re-export picked one of them.
 */
export interface MessageRunRenderOptions extends MessageRenderOptions {
	/** Index of the turn the message belongs to. */
	turn: number;
	/** Width available to the transcript, when the caller knows it. */
	availableWidth?: number;
}

/** What one render pass hands a Markdown transformer. */
export interface MarkdownTransformContext {
	/**
	 * Which transcript row is being drawn. A transformer that only wants some rows
	 * returns `markdown` unchanged for the rest: the context is a filter, so no
	 * separate registration parameter selects types.
	 *
	 * `custom`, `summary`, and `changelog` cover the rows that are not a user or
	 * assistant message: a custom message's Markdown body, a compaction or branch
	 * summary, and the startup what's-new block.
	 */
	messageType: "user" | "assistant" | "assistant-thinking" | "custom" | "summary" | "changelog";
	/** True while the row is still being written to by a streaming turn. */
	isStreaming: boolean;
	/** Width the transcript has for this row, in terminal columns. */
	availableWidth: number;
}

/**
 * Rewrites one row's Markdown before it is parsed for display.
 *
 * Contract, because a transformer sees rows it does not own:
 * - Pure and synchronous: depends only on the two arguments (no reads of settings,
 *   session state, or the filesystem at call time) and never throws. A transformer
 *   that throws leaves that row's Markdown untransformed and the next one still runs.
 * - Returning a non-string also leaves the Markdown alone.
 * - Transformers run in registration order and each sees the previous one's output.
 *   A module's transformers come from the module load order; the host's own (Mermaid)
 *   run first. Mermaid turns a diagram block into a run of inline code spans, so a
 *   later transformer parses that, not the fence it remembers.
 * - A module gets one slot: registering twice replaces the first transformer.
 */
export type MarkdownTransformer = (markdown: string, context: MarkdownTransformContext) => string;

export interface EntryRenderOptions {
	expanded: boolean;
}

export type MessageRenderer<T = unknown> = (
	message: CustomMessage<T>,
	options: MessageRenderOptions,
	theme: Theme,
) => Component | undefined;

export type MessageRunRenderer = (message: AgentMessage, options: MessageRunRenderOptions) => Component | undefined;

export type EntryRenderer<T = unknown> = (
	entry: CustomEntry<T>,
	options: EntryRenderOptions,
	theme: Theme,
) => Component | undefined;

// ============================================================================
// Transcript Rendering Hooks
// ============================================================================

/**
 * What `registerToolRenderer` hands a resolver for one tool call.
 *
 * The renderer runs for that row only, so a persona can restyle, flatten, or
 * hide a call it does not own without shipping a replacement tool definition
 * (which would also replace the tool's `execute`).
 */
export interface ToolRowRenderContext<TState = any, TArgs = any> extends ToolRenderContext<TState, TArgs> {
	/** The tool this row draws. */
	readonly toolName: string;
	/**
	 * Hides this row. The component re-evaluates the flag on its next pass, so a
	 * renderer may call it after drawing (a silent todo update, a call that joins
	 * a surrounding group) or before.
	 */
	hide(): void;
}

/**
 * A tool shell chooses how the transcript frames a call: `"default"` adds the
 * pending/success/error background and padding around the renderers, `"self"`
 * leaves the framing to them.
 */
export interface ToolRowRenderers {
	renderShell?: "default" | "self";
	renderCall?: (args: unknown, theme: Theme, context: ToolRowRenderContext) => Component;
	renderResult?: (
		result: AgentToolResult<unknown>,
		options: ToolRenderResultOptions,
		theme: Theme,
		context: ToolRowRenderContext,
	) => Component;
}

/** The shell a `!` command row adopts in the transcript. */
export interface ShellEntryState {
	readonly command: string;
	readonly output: string;
	readonly exitCode: number | undefined;
	readonly status: "running" | "complete" | "error" | "cancelled";
	readonly expanded: boolean;
}

/** One row of the assistant message that some registered block replaces. */
export interface AssistantBlockRow {
	/** Index of this block in `message.content`. */
	readonly index: number;
	/** Runs of consecutive non-empty thinking blocks, merged per run. */
	readonly thinking: readonly string[];
}

/** What an assistant message renderer gets to draw with. */
export interface AssistantMessageRenderContext {
	/** True while the message is still streaming. */
	readonly isStreaming: boolean;
	/** Horizontal padding configured by the outputPad setting. */
	readonly outputPad: number;
	/** Markdown theme to construct block components with. */
	readonly markdownTheme: MarkdownTheme;
	/**
	 * The live theme. It resolves through the same forwarding proxy the rest of
	 * the host uses, so a system-theme refresh mid-session is picked up without
	 * the renderer re-reading anything: only reuse the value for styling, never
	 * as an identity.
	 */
	readonly theme: Theme;
	/** Registered markdown transformers, already applied by the default renderer. */
	readonly transform: (messageType: MarkdownTransformContext["messageType"], markdown: string) => string;
	/** Append a component to the message body. */
	addChild(component: Component): void;
	/**
	 * Draw text blocks the way the default renderer does. A renderer that only
	 * restyles thinking rows calls this for every text block it keeps.
	 */
	renderText(text: string): void;
	/**
	 * A `Markdown` for a block the renderer draws itself, keyed by `key`.
	 *
	 * The same key returns the same component across passes, so a streamed
	 * block calls `setText` and keeps its token cache instead of building a
	 * fresh instance per delta. The component belongs to the message: the next
	 * pass appends it again, and passes that drop the block drop it too.
	 */
	renderMarkdown(key: string, text: string, style?: DefaultTextStyle): Markdown;
	/** Draw the stop-reason and error rows the default renderer appends. */
	renderStopReason(message: {
		stopReason?: string;
		errorMessage?: string;
		content: readonly { type: string }[];
	}): void;
}

/**
 * A registered message renderer decides how a message's content blocks are
 * drawn. Returning false leaves the message to the default renderer.
 */
export type AssistantMessageRenderer = (message: AssistantMessage, context: AssistantMessageRenderContext) => boolean;

/** Where the working indicator draws its one line. */
export type WorkingIndicatorPlacement = "editorFrame" | "statusRow" | "none";

export type WorkingIndicatorKind = "working" | "retry" | "compaction" | "branchSummary";

export interface WorkingIndicatorState {
	/** Milliseconds since the turn started. */
	readonly elapsedMs: number;
	/** Milliseconds since the previous frame. */
	readonly dtMs: number;
	/** Text the host would otherwise show (`setWorkingMessage`, or the default label). */
	readonly message: string;
	/** Where that text would go; "none" means the indicator is hidden. */
	readonly placement: WorkingIndicatorPlacement;
	/** Renderable columns, or 0 when unknown. */
	readonly columns: number;
	/** Which status row is drawing; extensions can serve several with one renderer. */
	readonly kind: WorkingIndicatorKind;
}

/**
 * Draws the working line. Return `undefined` for a frame to keep the host's
 * own text, or `{ hidden }` to suppress the row entirely.
 */
export type WorkingIndicatorRenderer = (
	state: WorkingIndicatorState,
	theme: Theme,
) => { text: string; hidden?: boolean } | undefined;

// ============================================================================
// Settings Rows
// ============================================================================

/**
 * One row a module contributes to the settings list, drawn by
 * `SettingsSelectorComponent`. Rows are plain data: the selector owns input,
 * scrolling, and search.
 */
export interface ModuleSettingsItem {
	id: string;
	label: string;
	description?: string;
	currentValue: string;
	values: readonly string[];
	/** Applies a new value. The selector reports the choice; the module decides what it means. */
	onChange(value: string): void;
}

// ============================================================================
// Command Registration
// ============================================================================

export interface RegisteredCommand {
	name: string;
	sourceInfo: SourceInfo;
	description?: string;
	getArgumentCompletions?: (argumentPrefix: string) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
	handler: (args: string, ctx: ModuleCommandContext) => Promise<void>;
}

export interface ResolvedCommand extends RegisteredCommand {
	invocationName: string;
}

// ============================================================================
// RegisteredModule API
// ============================================================================

/** Handler function type for events */
// biome-ignore lint/suspicious/noConfusingVoidType: void allows bare return statements
export type ModuleHandler<E, R = undefined> = (event: E, ctx: ModuleContext) => Promise<R | void> | R | void;

/**
 * ModuleApi passed to extension factory functions. It is the composition of the
 * surfaces below, so a module that only needs one of them can name it directly
 * (`ModuleSurface<ModuleEventsSurface>`) instead of taking the whole thing.
 */
export interface ModuleApi
	extends ModuleEventsSurface,
		ModuleToolsSurface,
		ModuleCommandsSurface,
		ModuleRenderingSurface,
		ModuleActionsSurface,
		ModuleSessionSurface,
		ModuleSettingsSurface,
		ModuleModelSurface,
		ModuleProvidersSurface {}

/** Cross-module messages on the shared `EventBus`; part of every surface. */
interface ModuleEvents {
	/** Shared event bus for extension communication. */
	events: EventBus;
}

/** Event subscription: the `on()` overload set, one per event the host emits. */
export interface ModuleEventsSurface extends ModuleEvents {
	// =========================================================================
	// Event Subscription
	// =========================================================================

	on(event: "project_trust", handler: ProjectTrustHandler): () => void;
	on(event: "session_start", handler: ModuleHandler<SessionStartEvent>): () => void;
	on(
		event: "session_before_fork",
		handler: ModuleHandler<SessionBeforeForkEvent, SessionBeforeForkResult>,
	): () => void;
	on(
		event: "session_before_compact",
		handler: ModuleHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>,
	): () => void;
	on(event: "session_compact", handler: ModuleHandler<SessionCompactEvent>): () => void;
	on(event: "session_shutdown", handler: ModuleHandler<SessionShutdownEvent>): () => void;
	on(
		event: "session_before_tree",
		handler: ModuleHandler<SessionBeforeTreeEvent, SessionBeforeTreeResult>,
	): () => void;
	on(event: "session_tree", handler: ModuleHandler<SessionTreeEvent>): () => void;
	on(
		event: "before_provider_request",
		handler: ModuleHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>,
	): () => void;
	on(event: "before_provider_headers", handler: ModuleHandler<BeforeProviderHeadersEvent>): () => void;
	on(
		event: "before_agent_start",
		handler: ModuleHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>,
	): () => void;
	on(event: "agent_start", handler: ModuleHandler<AgentStartEvent>): () => void;
	on(event: "agent_end", handler: ModuleHandler<AgentEndEvent>): () => void;
	on(event: "agent_settled", handler: ModuleHandler<AgentSettledEvent>): () => void;
	on(event: "turn_start", handler: ModuleHandler<TurnStartEvent>): () => void;
	on(event: "turn_end", handler: ModuleHandler<TurnEndEvent, TurnEndEventResult>): () => void;
	on(event: "message_start", handler: ModuleHandler<MessageStartEvent>): () => void;
	on(event: "message_update", handler: ModuleHandler<MessageUpdateEvent>): () => void;
	on(event: "message_end", handler: ModuleHandler<MessageEndEvent, MessageEndEventResult>): () => void;
	on(event: "tool_execution_start", handler: ModuleHandler<ToolExecutionStartEvent>): () => void;
	on(event: "tool_execution_update", handler: ModuleHandler<ToolExecutionUpdateEvent>): () => void;
	on(event: "tool_execution_end", handler: ModuleHandler<ToolExecutionEndEvent>): () => void;
	on(event: "model_select", handler: ModuleHandler<ModelSelectEvent>): () => void;
	on(event: "tool_call", handler: ModuleHandler<ToolCallEvent, ToolCallEventResult>): () => void;
	on(event: "tool_result", handler: ModuleHandler<ToolResultEvent, ToolResultEventResult>): () => void;
	on(event: "input", handler: ModuleHandler<InputEvent, InputEventResult>): () => void;
}

/** Tools: what the model can call, and which shell backend those tools run on. */
export interface ModuleToolsSurface extends ModuleEvents {
	// =========================================================================
	// Tool Registration
	// =========================================================================

	/** Register a tool that the LLM can call. */
	registerTool<TParams extends TSchema = TSchema, TDetails = unknown, TState = any>(
		tool: ToolDefinition<TParams, TDetails, TState>,
	): void;

	/**
	 * Register a backend that the built-in `bash` tool can route command
	 * execution through, for example a sandbox. Optional `powershell` operations
	 * share the same backend id. User `!` commands use a separate runner. The backend wraps `exec()` and the
	 * caller keeps the tool description, output truncation, renderers, and
	 * permission gating.
	 *
	 * Registering the same id again replaces it. Undefined removes it. The
	 * `bash` tool keeps running locally until a backend is activated with
	 * `setActiveBashOperations()`. A backend may return a non-zero exit code
	 * without running the command (for example a fail-closed sandbox); reporting
	 * exit code 0 without running it makes the model believe work was done.
	 */
	registerBashOperations(id: string, operations: BashOperations | undefined, powershell?: BashOperations): void;

	/**
	 * Select the registered backend that runs `bash` commands, or undefined to
	 * run locally. Takes effect on the next command, so a session can switch at
	 * runtime; the id is reported back by `getActiveBashOperations()`.
	 */
	setActiveBashOperations(id: string | undefined): void;

	/** Id of the backend selected with `setActiveBashOperations()`. */
	getActiveBashOperations(): string | undefined;
}

/** Slash commands, keyboard shortcuts, and CLI flags the module contributes. */
export interface ModuleCommandsSurface extends ModuleEvents {
	// =========================================================================
	// Command, Shortcut, Flag Registration
	// =========================================================================

	/** Register a custom command. */
	registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void;

	/** Register a keyboard shortcut. */
	registerShortcut(
		shortcut: KeyId,
		options: {
			description?: string;
			handler: (ctx: ModuleContext) => Promise<void> | void;
		},
	): void;

	/** Register a CLI flag. */
	registerFlag(
		name: string,
		options:
			| {
					description?: string;
					type: "boolean";
					default?: boolean;
			  }
			| {
					description?: string;
					type: "string";
					default?: string;
			  },
	): void;

	/** Get the value of a registered CLI flag. */
	getFlag(name: string): boolean | string | undefined;
}

/** Renderers: how a module's messages, entries, and tool calls are drawn. */
export interface ModuleRenderingSurface extends ModuleEvents {
	// =========================================================================
	// Message Rendering
	// =========================================================================

	/**
	 * Register a message type: how a message with this `role` reaches the LLM, how many
	 * tokens it costs, and how the transcript draws it.
	 *
	 * `role` is a message `role` string. The app's own kinds (system, user, assistant,
	 * toolResult, bashExecution, branchSummary, compactionSummary, custom) are already
	 * there; re-registering one replaces its projection for this session, which also
	 * stops it from being written into the LLM context the old way.
	 *
	 * A message whose kind nobody registered is dropped from the LLM context. That is
	 * deliberate: guessing a projection would put module payloads in front of the model
	 * without anyone deciding they belong there.
	 *
	 * `kind: "custom"` with a `customType` narrows one custom message type instead of
	 * the whole `custom` role.
	 */
	registerMessageType(options: MessageTypeRegistration): MessageTypeRegistrationHandle;

	/** Register a custom renderer for CustomMessageEntry. */
	registerMessageRenderer<T = unknown>(customType: string, renderer: MessageRenderer<T>): void;

	/**
	 * Rewrite Markdown before the interactive transcript parses it: user messages,
	 * assistant text and thinking, custom message bodies, compaction and branch
	 * summaries, and the startup what's-new block.
	 *
	 * The transformer gets `context.messageType` and returns the Markdown unchanged
	 * for rows it does not own; that is the filtering mechanism, there is no list of
	 * types to declare. See `MarkdownTransformer` for the purity and ordering rules.
	 */
	registerMarkdownTransformer(transformer: MarkdownTransformer): void;

	/** Register a custom renderer for CustomEntry. Custom entries do not participate in LLM context. */
	registerEntryRenderer<T = unknown>(customType: string, renderer: EntryRenderer<T>): void;

	/** Choose how tool calls are drawn. Resolvers run in extension load order. */
	registerToolRenderer(resolver: ToolRendererResolver): void;

	/**
	 * Restyle the rows of tools the module does not register itself — including
	 * tools the model can still call but no module shipped a definition for.
	 *
	 * Resolvers run in module load order and get `next()`: the row the remaining
	 * resolvers, then the tool's own definition, would draw. Returning a value
	 * replaces the row for that call only; the tool's `execute`, schema, and
	 * prompt text are untouched. Use `context.hide()` from a renderer to fold the
	 * row into a surrounding group.
	 */
	registerToolRowRenderer(resolver: ToolRowRendererResolver): void;

	/** Draw `!` shell command rows. Resolvers run in module load order; the last one that returns a component owns the row. */
	registerShellRenderer(resolver: ShellRendererResolver): void;

	/**
	 * Draw assistant messages that carry thinking, custom blocks, or anything the
	 * default renderer would otherwise render on its own.
	 *
	 * Resolvers run in module load order; the first one that returns true owns
	 * the message body for that pass. Returning false (or throwing) leaves the
	 * message to the default renderer, so a renderer that only restyles thinking
	 * rows must return false for messages it does not handle.
	 */
	registerAssistantMessageRenderer(renderer: AssistantMessageRenderer): void;

	/**
	 * Draw a status-indicator row — the working line while a turn streams, or
	 * the retry/compaction row while those settle. A renderer receives `kind`
	 * in its state and can serve several rows with one registration. The last
	 * renderer that accepts a kind wins; returning undefined for a frame keeps
	 * the host text, and `{ hidden: true }` suppresses the row.
	 */
	registerWorkingIndicator(renderer: WorkingIndicatorRenderer, kinds?: readonly WorkingIndicatorKind[]): void;

	/**
	 * Draw one message kind in the interactive transcript. This is `registerMessageType`
	 * without the projection, for a kind whose LLM context the app already defines, such
	 * as `bashExecution`.
	 */
	registerMessageRunRenderer(kind: string, renderer: MessageRunRenderer): void;
}

/** Settings rows: what a module contributes to the settings list, and what it retires from it. */
export interface ModuleSettingsSurface extends ModuleEvents {
	/**
	 * Contribute rows to the settings list. `id` must be unique across modules;
	 * registering the same id again replaces the row. The row is drawn by the
	 * core selector, so modules never build or receive a component.
	 */
	registerSettingsItem(item: ModuleSettingsItem): void;

	/**
	 * Remove a settings row by id. It also removes a built-in row: the settings
	 * list reads its rows through this registry, so a module that supersedes a
	 * core setting retires it here instead of patching the selector.
	 */
	unregisterSettingsItem(id: string): void;
}

/** Actions: everything a module does to a live session rather than registering. */
export interface ModuleActionsSurface extends ModuleEvents {
	// =========================================================================
	// Actions
	// =========================================================================

	/** Send a custom message to the session. */
	sendMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): void;

	/**
	 * Hand a custom message to the session and report where it landed: "started" (this
	 * call started a turn), "queued" (a run in flight will carry it), or "pending" (it
	 * waits in the transcript for the next prompt). Use it instead of `sendMessage` when
	 * the message is the only thing a background job produces and starting a turn with
	 * no reader attached would lose it.
	 */
	deliverMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { startTurn?: boolean; deliverAs?: "steer" | "followUp" },
	): Promise<"started" | "queued" | "pending">;

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 * Set expandPromptTemplates to dispatch extension commands and expand skill commands and prompt templates.
	 */
	sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): void;

	/** Append a custom entry to the session for state persistence (not sent to LLM). */
	appendEntry: AppendEntryHandler;
}

/** Session reads: name, current tools, settings, commands, and the module list. */
export interface ModuleSessionSurface extends ModuleEvents {
	// =========================================================================
	// Session Metadata
	// =========================================================================

	/** Set the session display name (shown in session selector). */
	setSessionName(name: string): void;

	/** Get the current session name, if set. */
	getSessionName(): string | undefined;

	/** Set or clear a label on an entry. Labels are user-defined markers for bookmarking/navigation. */
	setLabel(entryId: string, label: string | undefined): void;

	/** Execute a shell command. */
	exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;

	/** Get the names of the active tools, which are the tools declared to the model. */
	getActiveTools(): string[];

	/** Get all configured tools with parameter schema, prompt guidelines, exposure, and source metadata. */
	getAllTools(): ToolInfo[];

	/** Get a copy of the effective settings (global and project settings merged, with overrides). */
	getSettings(): Settings;

	/**
	 * Set the active tools by name. Unknown and `hidden` tools are ignored.
	 */
	setActiveTools(toolNames: string[]): void;

	/** Get available slash commands in the current session. */
	getCommands(): SlashCommandInfo[];

	/**
	 * Get the names of every module registered in this process, in registration
	 * order. A module that wants a child session to run with the same functionality
	 * as this one needs these names: extension discovery is gone, so a child can
	 * only be handed modules this build already compiled in.
	 */
	getModuleNames(): string[];
}

/** Model selection and thinking level for the running session. */
export interface ModuleModelSurface extends ModuleEvents {
	// =========================================================================
	// Model and Thinking Level
	// =========================================================================

	/**
	 * Set the model for the current session without changing the configured default for new sessions.
	 * Returns false if authentication is not configured for the model's provider.
	 */
	setModel(model: Model<any>): Promise<boolean>;

	/** Get current thinking level. */
	getThinkingLevel(): ThinkingLevel;

	/**
	 * Set the thinking level (clamped to model capabilities) for the current session without changing the configured default
	 * for new sessions.
	 */
	setThinkingLevel(level: ThinkingLevel): void;
}

/** Provider, virtual-model, and event-bus registration. */
export interface ModuleProvidersSurface extends ModuleEvents {
	// =========================================================================
	// Provider Registration
	// =========================================================================

	/**
	 * Register or override a model provider.
	 *
	 * If `models` is provided: replaces all existing models for this provider.
	 * If only `baseUrl` is provided: overrides the URL for existing models.
	 * If `oauth` is provided: registers OAuth provider for /login support.
	 * If `streamSimple` is provided: registers a custom API stream handler.
	 *
	 * During initial extension load this call is queued and applied once the
	 * runner has bound its context. After that it takes effect immediately, so
	 * it is safe to call from command handlers or event callbacks without
	 * requiring a `/reload`.
	 *
	 * @example
	 * // Register a new provider with custom models
	 * nanopi.registerProvider("my-proxy", {
	 *   baseUrl: "https://proxy.example.com",
	 *   apiKey: "$PROXY_API_KEY",
	 *   api: "anthropic-messages",
	 *   models: [
	 *     {
	 *       id: "claude-sonnet-4-20250514",
	 *       name: "Claude 4 Sonnet (proxy)",
	 *       reasoning: false,
	 *       input: ["text", "image"],
	 *       cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	 *       contextWindow: 200000,
	 *       maxTokens: 16384
	 *     }
	 *   ]
	 * });
	 *
	 * @example
	 * // Override baseUrl for an existing provider
	 * nanopi.registerProvider("anthropic", {
	 *   baseUrl: "https://proxy.example.com"
	 * });
	 *
	 * @example
	 * // Register provider with OAuth support
	 * nanopi.registerProvider("corporate-ai", {
	 *   baseUrl: "https://ai.corp.com",
	 *   api: "openai-responses",
	 *   models: [...],
	 *   oauth: {
	 *     name: "Corporate AI (SSO)",
	 *     async login(callbacks) { ... },
	 *     async refreshToken(credentials) { ... },
	 *     getApiKey(credentials) { return credentials.access; }
	 *   }
	 * });
	 */
	registerProvider(provider: Provider): void;
	registerProvider(name: string, config: ProviderConfig): void;

	/**
	 * Unregister a previously registered provider.
	 *
	 * Removes all models belonging to the named provider and restores any
	 * built-in models that were overridden by it. Has no effect if the provider
	 * is not currently registered.
	 *
	 * Like `registerProvider`, this takes effect immediately when called after
	 * the initial load phase.
	 *
	 * @example
	 * nanopi.unregisterProvider("my-proxy");
	 */
	unregisterProvider(name: string): void;

	/**
	 * Register a virtual model: a selectable catalog entry that routes each request to a physical
	 * model. The selection (`ctx.model`, `model_change` entries) names the virtual model; assistant
	 * messages record the physical model and thinking level the router picked.
	 *
	 * `provider` may be any provider id, including one with physical models, and may list several
	 * virtual models. Registering the same provider and id again replaces the virtual model. See
	 * docs/virtual-models.md.
	 */
	registerVirtualModel<TState = unknown>(model: ModuleVirtualModel<TState>): void;

	/** Remove a virtual model registered with `registerVirtualModel()`. */
	unregisterVirtualModel(provider: string, id: string): void;
}

/**
 * The API a module factory receives, narrowed to the surfaces it declares.
 *
 * `SessionModule.factory` is typed against `ModuleApi` in full, but a module
 * that only registers a command does not need provider registration. Declare
 * what you use and the compiler holds you to it:
 *
 * ```typescript
 * const myModule: SessionModule<ModuleCommandsSurface> = {
 *   name: "my-module",
 *   factory: (nanopi) => { ... }  // no `registerProvider` here
 * };
 * ```
 *
 * The runtime object is the whole `ModuleApi`; the parameter type is the
 * promise, and it is checked when the module is written, not when it loads.
 */
export type ModuleSurface<TSurface extends object = ModuleApi> = TSurface;

// ============================================================================
// Provider Registration Types
// ============================================================================

/** Virtual model registered via nanopi.registerVirtualModel(). */
export interface ModuleVirtualModel<TState = unknown> extends Omit<VirtualModelDefinition<TState>, "route"> {
	/** Like `VirtualModelDefinition.route`, with an extension context. */
	route(request: ModelRouteRequest<TState>, ctx: ModuleContext): ModelRoute<TState> | Promise<ModelRoute<TState>>;
}

/** Configuration for registering a provider via nanopi.registerProvider(). */
export interface ProviderConfig {
	/** Display name for the provider in UI. */
	name?: string;
	/** Base URL for the API endpoint. Required when defining models. */
	baseUrl?: string;
	/** API key literal, env interpolation ($ENV_VAR or ${ENV_VAR}), or leading !command. Required when defining models (unless oauth provided). */
	apiKey?: string;
	/** API type. Required at provider or model level when defining models. */
	api?: Api;
	/**
	 * Optional streamSimple handler for custom APIs.
	 * The context is a normalized transcript: read the prompt and tools from its system messages
	 * (`getCurrentSystemPrompt(context.messages)`, `getCurrentTools(context.messages)`).
	 * Implementations must invoke `options.onPayload` before sending the provider request and use any
	 * returned replacement payload. They must invoke `options.onResponse` after receiving the response
	 * and before consuming its body, matching built-in providers. Implementations may invoke
	 * `options.onProviderStreamEvent(data, model)` with parsed stream events before normalization.
	 * Event data is adapter-owned and must be treated as read-only.
	 */
	streamSimple?: (
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	) => AssistantMessageEventStream;
	/** Image-generation implementations keyed by image API. */
	images?: Partial<Record<ImageApi, ProviderImages>>;
	/** Classifier implementations keyed by classifier API. */
	classifiers?: Partial<Record<ClassifierApi, ProviderClassifier>>;
	/** Custom headers to include in requests. */
	headers?: Record<string, string>;
	/** If true, adds Authorization: Bearer header with the resolved API key. */
	authHeader?: boolean;
	/** Models to register. If provided, replaces all existing models for this provider. */
	models?: ProviderModelConfig[];
	/**
	 * Refresh this provider's model list. The returned list replaces extension-provided models.
	 * Use context.publish({ persist: entry }) when the catalog should persist across sessions.
	 */
	refreshModels?(context: RefreshModelsContext): Promise<ProviderModelConfig[]>;
	/** OAuth provider for /login support. The `id` is set automatically from the provider name. */
	oauth?: {
		/** Display name for the provider in login UI. */
		name: string;
		/** Whether access through this auth method is backed by a provider subscription. */
		isSubscription?: boolean;
		/** @deprecated Retained for source compatibility; canonical auth flows ignore it. */
		usesCallbackServer?: boolean;
		/** Run the login flow, return credentials to persist. */
		login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials>;
		/** Refresh expired credentials, return updated credentials to persist. */
		refreshToken(credentials: OAuthCredentials, signal: AbortSignal): Promise<OAuthCredentials>;
		/** Convert credentials to API key string for the provider. */
		getApiKey(credentials: OAuthCredentials): string;
		/** Legacy synchronous credential-dependent model projection. */
		modifyModels?(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[];
	};
}

interface ProviderModelConfigBase {
	/** Model ID. */
	id: string;
	/** Display name. */
	name: string;
	/** API type override for this model. */
	api?: string;
	/** API endpoint URL override for this model. */
	baseUrl?: string;
	/** Supported input types. */
	input: ("text" | "image")[];
	/** Provider input limits and cache-safe image preprocessing metadata. */
	inputLimits?: AnyModel["inputLimits"];
	/** Per-million-token cost rates and optional request-wide input pricing tiers. */
	cost: AnyModel["cost"];
	/** Custom headers for this model. */
	headers?: Record<string, string>;
}

/** Chat model configuration. Omitted `type` is normalized to `"chat"`. */
export interface ProviderChatModelConfig extends ProviderModelConfigBase {
	type?: "chat";
	api?: Api;
	/** Whether the model supports extended thinking. */
	reasoning: boolean;
	/** Maps nanopi thinking levels to provider/model-specific values; null marks a level unsupported. */
	thinkingLevelMap?: Model<Api>["thinkingLevelMap"];
	/** Best-effort prompt cache lifetime in seconds per retention tier. Unset disables cache warming. */
	promptCache?: Model<Api>["promptCache"];
	/** Maximum context window size in tokens. */
	contextWindow: number;
	/** Maximum output tokens. */
	maxTokens: number;
	samplingParams?: Record<string, unknown>;
	/** OpenAI compatibility settings. */
	compat?: Model<Api>["compat"];
}

/** Image-generation model configuration. */
export interface ProviderImageModelConfig extends ProviderModelConfigBase {
	type: "image";
	api?: ImageApi;
	output: ("text" | "image")[];
}

/** Structured classifier model configuration. */
export interface ProviderClassifierModelConfig extends ProviderModelConfigBase {
	type: "classifier";
	api?: ClassifierApi;
	contextWindow: number;
}

/** Configuration for a model within a provider. */
export type ProviderModelConfig = ProviderChatModelConfig | ProviderImageModelConfig | ProviderClassifierModelConfig;

/** RegisteredModule factory function type. Supports both sync and async initialization. */
export type ModuleFactory<TSurface extends object = ModuleApi> = (nanopi: TSurface) => void | Promise<void>;

/** A programmatic module: registers tools, commands, flags, and event handlers
 * through a `ModuleApi` when the session loads it. Modules are the replacement
 * for extension files: they are composed in code (see `createAgentSession({
 * modules })`) instead of being discovered from disk.
 *
 * The type parameter narrows what the factory may touch. It defaults to the
 * full `ModuleApi`, so an unparameterized module keeps the whole surface; a
 * module that names the surfaces it uses (`SessionModule<ModuleCommandsSurface>`)
 * is checked against only those.
 */
export interface SessionModule<TSurface extends object = ModuleApi> {
	/** Module name used in diagnostics, error reports, and the /status listing. */
	name: string;
	factory: ModuleFactory<TSurface>;
	/** Omit this module from the loaded-modules listing. */
	hidden?: boolean;
	/**
	 * Release what the factory acquired outside the registration API: sockets,
	 * child processes, temporary directories, timers.
	 *
	 * Registrations (handlers, tools, commands, flags, renderers) are undone by
	 * the registry; this is only for state the module owns itself. It runs when
	 * the module is replaced or removed by a hot reload, and after
	 * `session_shutdown` when the session ends.
	 */
	dispose?: () => void | Promise<void>;
}

// ============================================================================
// Loaded RegisteredModule Types
// ============================================================================

export interface RegisteredTool {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

export interface ModuleFlag {
	name: string;
	description?: string;
	type: "boolean" | "string";
	default?: boolean | string;
	moduleName: string;
}

export interface ModuleShortcut {
	shortcut: KeyId;
	description?: string;
	handler: (ctx: ModuleContext) => Promise<void> | void;
	moduleName: string;
}

export type HandlerFn = (...args: unknown[]) => Promise<unknown>;

export type SendMessageHandler = <T = unknown>(
	message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
	options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
) => void;

export type DeliverMessageHandler = <T = unknown>(
	message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
	options?: { startTurn?: boolean; deliverAs?: "steer" | "followUp" },
) => Promise<"started" | "queued" | "pending">;

export type SendUserMessageHandler = (
	content: string | (TextContent | ImageContent)[],
	options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
) => void;

export type AppendEntryHandler = <T = unknown>(
	customType: string,
	data?: T,
	options?: AppendCustomEntryOptions,
) => void;

export type SetSessionNameHandler = (name: string) => void;

export type GetSessionNameHandler = () => string | undefined;

export type GetActiveToolsHandler = () => string[];

export type RegisterBashOperationsHandler = ModuleToolsSurface["registerBashOperations"];

export type SetActiveBashOperationsHandler = (id: string | undefined) => void;

export type GetActiveBashOperationsHandler = () => string | undefined;

/** Tool info with name, description, parameter and output schemas, prompt guidelines, and source metadata. */
export type ToolInfo = Pick<
	ToolDefinition,
	"name" | "description" | "parameters" | "outputSchema" | "promptGuidelines"
> & {
	exposure: ToolExposure;
	namespace?: ToolNamespace;
	annotations?: ToolAnnotations;
	sourceInfo: SourceInfo;
};

export type GetAllToolsHandler = () => ToolInfo[];

export type GetSettingsHandler = () => Settings;

export type GetCommandsHandler = () => SlashCommandInfo[];

export type SetActiveToolsHandler = (toolNames: string[]) => void;

export type RefreshToolsHandler = () => void;

export type SetModelHandler = (model: Model<any>) => Promise<boolean>;

export type GetThinkingLevelHandler = () => ThinkingLevel;

export type SetThinkingLevelHandler = (level: ThinkingLevel) => void;

export type SetLabelHandler = (entryId: string, label: string | undefined) => void;

/**
 * Shared registration state used while module factories run and afterwards.
 * Contains flag values (defaults set during registration, CLI values set after).
 */
export interface ModuleRuntimeState {
	flagValues: Map<string, boolean | string>;
	/** Provider-config registrations queued during module loading, processed when the registry binds. */
	pendingProviderRegistrations: Array<{ name: string; config: ProviderConfig; moduleName: string }>;
	/** Native pi-ai provider registrations queued during module loading, processed when the registry binds. */
	pendingNativeProviderRegistrations: Array<{ provider: Provider; moduleName: string }>;
	/** Virtual model registrations queued during module loading, processed when the registry binds. */
	pendingVirtualModelRegistrations: Array<{ definition: VirtualModelDefinition; moduleName: string }>;
	/**
	 * Widget writes recorded through `redrawWidget`, keyed by widget key. They
	 * outlive a module runtime swap, so a reload keeps the widgets of modules
	 * that are still loaded.
	 */
	widgetDraws?: Map<string, ModuleWidgetDraw>;
	/** Create a module context. Throws before the registry binds. */
	createContext: () => ModuleContext;
	/**
	 * Register or unregister a provider.
	 *
	 * Before bindCore(): queues registrations / removes from queue.
	 * After bindCore(): calls ModelRegistry directly for immediate effect.
	 */
	registerProvider: (name: string, config: ProviderConfig, moduleName?: string) => void;
	registerNativeProvider: (provider: Provider, moduleName?: string) => void;
	unregisterProvider: (name: string, moduleName?: string) => void;
	registerVirtualModel: (definition: VirtualModelDefinition, moduleName?: string) => void;
	unregisterVirtualModel: (provider: string, id: string) => void;
}

/**
 * Action implementations for nanopi.* API methods.
 * Provided to runner.initialize(), copied into the shared runtime.
 */
export interface ModuleActions {
	sendMessage: SendMessageHandler;
	deliverMessage: DeliverMessageHandler;
	sendUserMessage: SendUserMessageHandler;
	appendEntry: AppendEntryHandler;
	setSessionName: SetSessionNameHandler;
	getSessionName: GetSessionNameHandler;
	setLabel: SetLabelHandler;
	getActiveTools: GetActiveToolsHandler;
	getAllTools: GetAllToolsHandler;
	getSettings: GetSettingsHandler;
	setActiveTools: SetActiveToolsHandler;
	refreshTools: RefreshToolsHandler;
	getCommands: GetCommandsHandler;
	setModel: SetModelHandler;
	getThinkingLevel: GetThinkingLevelHandler;
	setThinkingLevel: SetThinkingLevelHandler;
	registerBashOperations: RegisterBashOperationsHandler;
	setActiveBashOperations: SetActiveBashOperationsHandler;
	getActiveBashOperations: GetActiveBashOperationsHandler;
}

/**
 * Actions for ModuleContext (ctx.* in event handlers).
 * Required by all modes.
 */
export interface ModuleContextActions {
	getModel: () => Model<any> | undefined;
	getScopedModels: () => readonly ScopedModel[];
	isIdle: () => boolean;
	isProjectTrusted: () => boolean;
	getSignal: () => AbortSignal | undefined;
	abort: () => void;
	hasPendingMessages: () => boolean;
	requestReload: () => void;
	onOperationComplete: () => Promise<void>;
	shutdown: () => void;
	getContextUsage: () => ContextUsage | undefined;
	compact: (options?: CompactOptions) => void;
	getSystemPrompt: () => string;
	getSystemPromptOptions?: () => BuildSystemPromptOptions;
	getLoadedResources?: () => LoadedResources;
	/** Last memory sample of the process, when the mode keeps one. */
	getMemorySample?: () => MemorySample | undefined;
	/** Backs `ModuleToolContext.executeTool()`. Without it, nested calls fail. */
	executeTool?: (
		callerId: string,
		name: string,
		args: unknown,
		options: ExecuteToolOptions,
	) => Promise<AgentToolCallOutcome>;
	/** Backs `ModuleToolContext.tools`. */
	getCallableTools?: () => readonly AgentTool[];
}

/**
 * Actions for ModuleCommandContext (ctx.* in command handlers).
 * Only needed for interactive mode where extension commands are invokable.
 */
export interface ModuleCommandContextActions {
	waitForIdle: () => Promise<void>;
	newSession: (options?: {
		parentSession?: string;
		setup?: (sessionManager: SessionManager) => Promise<void>;
		withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
	}) => Promise<{ cancelled: boolean }>;
	fork: (
		entryId: string,
		options?: { position?: "before" | "at"; withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	) => Promise<{ cancelled: boolean }>;
	navigateTree: (
		targetId: string,
		options?: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string },
	) => Promise<{ cancelled: boolean }>;
	switchSession: (
		sessionPath: string,
		options?: { withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	) => Promise<{ cancelled: boolean }>;
}

/**
 * Full runtime = state + actions.
 * Created by loader with throwing action stubs, completed by runner.initialize().
 */
export interface ModuleRuntime extends ModuleRuntimeState, ModuleActions {}

/** Loaded extension with all registered items. */
export interface RegisteredModule {
	name: string;
	hidden?: boolean;
	sourceInfo: SourceInfo;
	handlers: Map<string, HandlerFn[]>;
	tools: Map<string, RegisteredTool>;
	messageRenderers: Map<string, MessageRenderer>;
	toolRenderers?: ToolRendererResolver[];
	markdownTransformer?: MarkdownTransformer;
	entryRenderers?: Map<string, EntryRenderer>;
	commands: Map<string, RegisteredCommand>;
	flags: Map<string, ModuleFlag>;
	shortcuts: Map<KeyId, ModuleShortcut>;
	toolRowRenderers?: ToolRowRendererResolver[];
	shellRenderers?: ShellRendererResolver[];
	assistantMessageRenderers?: AssistantMessageRenderer[];
	settingsItems?: Map<string, ModuleSettingsItem>;
	/** Ids removed with `unregisterSettingsItem()`, including built-in rows. */
	removedSettingsItems?: Set<string>;
	/** Widget keys the module recorded with `redrawWidget()`, dropped when it unloads. */
	widgetKeys?: Set<string>;
	workingIndicatorRenderers?: Map<WorkingIndicatorKind, WorkingIndicatorRenderer>;
	/**
	 * The file this module was loaded from, when it came from disk. A hot reload
	 * matches records by path, so an in-memory module has no record and is never
	 * reloaded that way.
	 */
	diskPath?: string;
	/**
	 * Tear the module down: run its `SessionModule.dispose` hook, then undo every
	 * registration it made. Set for modules that came through `loadModules` /
	 * `loadModule`; absent for hand-built objects.
	 */
	dispose?: () => Promise<void>;
}

/** Result of loading extensions. */
export interface LoadModulesResult {
	modules: RegisteredModule[];
	errors: Array<{ path: string; error: string }>;
	warnings?: Array<{ path: string; warning: string }>;
	/** Shared runtime - actions are throwing stubs until runner.initialize() */
	runtime: ModuleRuntime;
	/** Message kinds registered while the factories ran; feeds `convertToLlm` and drawing. */
	messageTypes: MessageTypeRegistry;
}

// ============================================================================
// RegisteredModule Error
// ============================================================================

export interface ModuleError {
	moduleName: string;
	event: string;
	error: string;
	stack?: string;
}
