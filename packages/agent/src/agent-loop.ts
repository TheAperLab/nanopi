/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */

import {
	type AssistantMessage,
	contentText,
	EventStream,
	getCurrentTools,
	getToolStateChanges,
	normalizeContext,
	type ProviderHeaders,
	type SystemMessage,
	type ToolResultMessage,
	type ToolStateChanges,
	toToolDeclaration,
	validateToolArguments,
} from "@nanopi/pi-ai";
import { rotateAgentRequestIdentity } from "./request-metadata.ts";
import { getDefaultStreamFn } from "./stream-fn.ts";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolCall,
	AgentToolCallOutcome,
	AgentToolResult,
	InterruptingSteerQueue,
	PreparedRequestObserver,
	PrepareNextTurnContext,
	SteeringPollResult,
	StreamFn,
} from "./types.ts";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

/**
 * The messages one run has produced so far, filled in as the run goes.
 *
 * `agentLoop()` hands the stream to a caller that may only read `result()`, so a run that
 * rejects has to settle it with something. The loop's own array is created inside the run and
 * is gone by the time the rejection handler sees it; this one lives outside.
 */
export interface ProducedMessages {
	messages: AgentMessage[];
}

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = createAgentStream();
	// The messages the run has emitted so far, kept outside the loop so a rejection can
	// still resolve `result()` with what the transcript already holds.
	const produced: ProducedMessages = { messages: [] };

	void runAgentLoop(
		prompts,
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
		produced,
	).then(
		(messages) => stream.end(messages),
		// A run that rejects is a run that ends: without this the consumer waits
		// on a stream nobody closes, and the rejection surfaces as an unhandled
		// one at process level. The messages the run did produce are what
		// `result()` resolves with; ending without them leaves it unsettled.
		() => stream.end(produced.messages),
	);

	return stream;
}

/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm`. If it doesn't, the LLM provider will reject the request.
 * This cannot be validated here since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	const produced: ProducedMessages = { messages: [] };
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const stream = createAgentStream();

	void runAgentLoopContinue(
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
		produced,
	).then(
		(messages) => stream.end(messages),
		// See agentLoop(): a rejection still has to close the stream, and the
		// messages it produced are its result.
		() => stream.end(produced.messages),
	);

	return stream;
}

export async function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
	produced?: ProducedMessages,
): Promise<AgentMessage[]> {
	let currentContext: AgentContext = { ...context, messages: [...context.messages] };
	const newMessages: AgentMessage[] = [];
	if (produced) produced.messages = newMessages;

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });
	const prepared = await prepareInput(
		currentContext,
		declareToolChanges(currentContext, prompts),
		config,
		signal,
		newMessages,
		emit,
	);
	currentContext = prepared.context;
	config = prepared.config;

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

export async function runAgentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
	produced?: ProducedMessages,
): Promise<AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const newMessages: AgentMessage[] = [];
	if (produced) produced.messages = newMessages;
	const currentContext: AgentContext = { ...context };

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

function createAgentStream(): EventStream<AgentEvent, AgentMessage[]> {
	return new EventStream<AgentEvent, AgentMessage[]>(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
}

/**
 * Take over replacement context from a preparation hook while keeping this run's live
 * message array. The loop keeps appending to it, so adopting a hook's snapshot array would
 * drop the rest of the run into a stale copy.
 */
function mergeContext(current: AgentContext, replacement: AgentContext | undefined): AgentContext {
	if (!replacement) return current;
	return { ...replacement, messages: replacement.messages ?? current.messages };
}

/**
 * Prepare one input batch, then deliver it: `prepareInput` sees the batch before any
 * `message_start`/`message_end` or context append, so preparation that depends on the
 * pending input (threshold compaction) runs before the input becomes history.
 *
 * A preparation failure or abort still delivers the batch: persistence and retries must
 * see the same input tail a `prepareRequest` failure would leave behind.
 */
async function prepareInput(
	context: AgentContext,
	messages: AgentMessage[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	newMessages: AgentMessage[],
	emit: AgentEventSink,
): Promise<{ context: AgentContext; config: AgentLoopConfig }> {
	let preparationFailure: { error: unknown } | undefined;
	try {
		// An aborted run still commits accepted input: it is already queued as delivered, and
		// dropping it would lose the caller's message instead of the request it belonged to.
		if (messages.length > 0 && config.prepareInput && !signal?.aborted) {
			const update = await config.prepareInput(
				{ context, messages, model: config.model, thinkingLevel: config.reasoning ?? "off" },
				signal,
			);
			signal?.throwIfAborted();
			context = update?.context ?? context;
			config = {
				...config,
				model: update?.model ?? config.model,
				reasoning:
					update?.thinkingLevel === undefined
						? config.reasoning
						: update.thinkingLevel === "off"
							? undefined
							: update.thinkingLevel,
			};
		}
	} catch (error) {
		preparationFailure = { error };
	}
	// Deliver outside the preparation try: a listener failure must never replay input. An
	// input-preparation abort still delivers, like terminal tool results.
	for (const message of messages) {
		await emit({ type: "message_start", message });
		await emit({ type: "message_end", message });
		context.messages.push(message);
		newMessages.push(message);
	}
	if (preparationFailure) throw preparationFailure.error;
	return { context, config };
}

/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(
	initialContext: AgentContext,
	newMessages: AgentMessage[],
	initialConfig: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<void> {
	let currentContext = initialContext;
	let config = initialConfig;
	let requestHeaders: ProviderHeaders | undefined;
	let lastCompletedTurn: PrepareNextTurnContext | undefined;
	let explicitContinuation = false;
	// Check for steering messages at start (user may have typed while waiting)
	let poll = readSteeringPoll(await config.getSteeringMessages?.());
	let pendingMessages: AgentMessage[] = poll.messages;
	// Set when the batch itself polled and found interrupting steering: the trailing poll is skipped.
	let interruptDelivered = false;
	// An interrupting poll skipped calls of an earlier batch. Those calls are still unanswered, so
	// the transcript cannot take an input batch until a tool result fills the hole. Loop straight
	// back to the provider instead.
	let resumeToolBatch = poll.interrupted ? poll.interrupted : undefined;

	// Outer loop: continues when queued follow-up messages arrive after agent would stop
	while (true) {
		let hasMoreToolCalls = true;

		// Inner loop: process tool calls and steering messages
		while (hasMoreToolCalls || pendingMessages.length > 0) {
			let preparedMessages: AgentMessage[] = [];
			if (lastCompletedTurn) {
				const nextTurnSnapshot = await config.prepareNextTurn?.(lastCompletedTurn);
				if (nextTurnSnapshot) {
					currentContext = mergeContext(currentContext, nextTurnSnapshot.context);
					preparedMessages = nextTurnSnapshot.messages ?? [];
					config = {
						...config,
						model: nextTurnSnapshot.model ?? config.model,
						reasoning:
							nextTurnSnapshot.thinkingLevel === undefined
								? config.reasoning
								: nextTurnSnapshot.thinkingLevel === "off"
									? undefined
									: nextTurnSnapshot.thinkingLevel,
					};
				}
				// Preparation can be long-running (for example, compaction). Pick up steering
				// queued while it ran. Only poll again if the earlier poll returned nothing;
				// otherwise one-at-a-time mode would deliver two messages in this turn.
				if (pendingMessages.length === 0) {
					poll = readSteeringPoll(await config.getSteeringMessages?.());
					pendingMessages = poll.messages;
					resumeToolBatch = poll.interrupted ? poll.interrupted : undefined;
				}
				await emit({ type: "turn_start" });
			}

			// A skipped tool call leaves a hole in the transcript that only a tool result can fill,
			// so wait for the next provider response instead of appending an input batch.
			if (resumeToolBatch === undefined) {
				// Process prepared and queued messages before the next assistant response.
				const input = declareToolChanges(currentContext, [...preparedMessages, ...pendingMessages]);
				const prepared = await prepareInput(currentContext, input, config, signal, newMessages, emit);
				currentContext = prepared.context;
				config = prepared.config;
				pendingMessages = [];
			}

			const requestUpdate = await config.prepareRequest?.(
				{
					context: currentContext,
					model: config.model,
					thinkingLevel: config.reasoning ?? "off",
				},
				signal,
			);
			if (requestUpdate) {
				if (requestUpdate.context) {
					// A hook may rebuild the transcript for this request. The loop keeps appending to
					// its own array, so take the rebuilt transcript for this request only.
					const rebuilt = requestUpdate.context.messages;
					currentContext = {
						...currentContext,
						...requestUpdate.context,
						messages:
							rebuilt === undefined || rebuilt === currentContext.messages
								? currentContext.messages
								: [...rebuilt],
					};
				}
				requestHeaders = requestUpdate.headers;
				config = {
					...config,
					model: requestUpdate.model ?? config.model,
					reasoning:
						requestUpdate.thinkingLevel === undefined
							? config.reasoning
							: requestUpdate.thinkingLevel === "off"
								? undefined
								: requestUpdate.thinkingLevel,
				};
			}

			// Stream assistant response. Route headers apply to this request only; a
			// request without them resets any previous ones.
			const requestConfig =
				requestHeaders === undefined ? config : { ...config, headers: { ...config.headers, ...requestHeaders } };
			const message = await streamAssistantResponse(currentContext, requestConfig, signal, emit, streamFunction);
			newMessages.push(message);

			if (message.stopReason === "error" || message.stopReason === "aborted") {
				lastCompletedTurn = {
					message,
					toolResults: [],
					context: currentContext,
					newMessages,
				};
				await config.finishTurn?.(lastCompletedTurn, signal);
				await emit({ type: "turn_end", message, toolResults: [] });
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			// Check for tool calls
			const toolCalls = message.content.filter((c) => c.type === "toolCall");

			const toolResults: ToolResultMessage[] = [];
			hasMoreToolCalls = false;
			if (toolCalls.length > 0) {
				// A "length" stop means the output was cut off by the token limit, so
				// every tool call in the message may carry truncated arguments. Fail
				// them all instead of executing potentially borked calls.
				const executedToolBatch =
					message.stopReason === "length"
						? await failToolCallsFromTruncatedMessage(toolCalls, emit)
						: await executeToolCalls(currentContext, message, config, signal, emit);
				toolResults.push(...executedToolBatch.messages);
				hasMoreToolCalls = !executedToolBatch.terminate;
				if (executedToolBatch.interrupted) {
					// The batch stopped early, so these messages must not ride on the trailing poll
					// below: that poll has already consumed them.
					poll = readSteeringPoll(executedToolBatch.interrupted);
					interruptDelivered = true;
				} else if (executedToolBatch.steeringConsumed) {
					// Drained at a call boundary, so it is no longer in the queue for the next poll.
					poll = { messages: executedToolBatch.steeringConsumed };
					interruptDelivered = true;
				}

				for (const result of toolResults) {
					currentContext.messages.push(result);
					newMessages.push(result);
				}
			}

			lastCompletedTurn = {
				message,
				toolResults,
				context: currentContext,
				newMessages,
			};
			const decision = await config.finishTurn?.(lastCompletedTurn, signal);
			await emit({ type: "turn_end", message, toolResults });

			// An aborted run stops here even when finishTurn asks to continue: the tool batch
			// stopped early, so continuing would send a transcript with unanswered calls.
			if (signal?.aborted || decision?.action === "end") {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			explicitContinuation = decision?.action === "continue";
			if (!interruptDelivered) {
				poll = readSteeringPoll(await config.getSteeringMessages?.());
			}
			interruptDelivered = false;
			pendingMessages = poll.messages;
			resumeToolBatch = poll.interrupted;
			if (hasMoreToolCalls || pendingMessages.length > 0) {
				explicitContinuation = false;
			}
		}

		// Agent would stop here. Check for follow-up messages.
		const followUpMessages = (await config.getFollowUpMessages?.()) || [];
		if (followUpMessages.length > 0) {
			// A follow-up is a new top-level turn, unlike tool and steering continuations.
			rotateAgentRequestIdentity(config.metadata);
			explicitContinuation = false;
			pendingMessages = followUpMessages;
			continue;
		}

		// No natural request was selected, so fulfill the continuation decision with one context-only turn.
		if (explicitContinuation) {
			explicitContinuation = false;
			continue;
		}

		// No more messages, exit
		break;
	}

	await emit({ type: "agent_end", messages: newMessages });
}

/**
 * Declare tool loadout changes to the model.
 *
 * `context.tools` is what the runtime can execute; the transcript's system messages declare
 * what the model may call. Before each request the difference becomes `toolsAdded` and
 * `toolsRemoved` on a system message. When a pending system message exists, its tool fields
 * are treated as intent and replaced with the delta between the committed transcript and
 * the executable set, so replay always yields exactly `context.tools`. Otherwise a new
 * system message is inserted before the first non-system pending message.
 */
function declareToolChanges(context: AgentContext, pendingMessages: AgentMessage[]): AgentMessage[] {
	let systemIndex = -1;
	for (let i = pendingMessages.length - 1; i >= 0; i--) {
		if (pendingMessages[i].role === "system") {
			systemIndex = i;
			break;
		}
	}
	const pending = pendingMessages[systemIndex] as SystemMessage | undefined;
	const baseline = pending
		? pendingMessages.map((message, index) =>
				index === systemIndex ? withToolChanges(pending, NO_CHANGES) : message,
			)
		: pendingMessages;
	const changes = getToolStateChanges(
		getCurrentTools([...context.messages, ...baseline]),
		(context.tools ?? []).map(toToolDeclaration),
	);
	const unchanged = changes.toolsAdded.length === 0 && changes.toolsRemoved.length === 0;

	if (pending) {
		// Keep the caller's message object when it already declares no tool changes.
		if (unchanged && !pending.toolsAdded?.length && !pending.toolsRemoved?.length) return pendingMessages;
		return baseline.map((message, index) => (index === systemIndex ? withToolChanges(pending, changes) : message));
	}
	if (unchanged) return pendingMessages;
	const update = withToolChanges({ role: "system", content: "", timestamp: Date.now() }, changes);
	const insertIndex = pendingMessages.findIndex((message) => message.role !== "system");
	const index = insertIndex === -1 ? pendingMessages.length : insertIndex;
	return [...pendingMessages.slice(0, index), update, ...pendingMessages.slice(index)];
}

const NO_CHANGES: ToolStateChanges = { toolsAdded: [], toolsRemoved: [] };

/** Copy a system message with its tool fields replaced by `changes`; empty lists omit the field. */
function withToolChanges(message: SystemMessage, { toolsAdded, toolsRemoved }: ToolStateChanges): SystemMessage {
	const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
	return {
		...rest,
		...(toolsAdded.length > 0 ? { toolsAdded } : {}),
		...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
	};
}

/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
async function streamAssistantResponse(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<AssistantMessage> {
	// Apply context transform if configured (AgentMessage[] → AgentMessage[])
	let messages = context.messages;
	if (config.transformContext) {
		messages = await config.transformContext(messages, signal);
	}

	// Convert to LLM-compatible messages (AgentMessage[] → Message[])
	const llmMessages = await config.convertToLlm(messages);

	const llmContext = normalizeContext({ messages: llmMessages });

	// Resolve API key (important for expiring tokens)
	const resolvedApiKey =
		(config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;

	const { observeRequest, ...streamConfig } = config;
	const options = { ...streamConfig, apiKey: resolvedApiKey, signal };
	let observeResponse: ReturnType<NonNullable<AgentLoopConfig["observeRequest"]>>;
	let observeFallback: (() => void) | undefined;
	let onRequestPrepared: PreparedRequestObserver | undefined;
	if (observeRequest) {
		const startedAt = Date.now();
		observeFallback = () => {
			observeFallback = undefined;
			observeResponse = observeRequest(config.model, llmContext, options, startedAt);
		};
		onRequestPrepared = (model, context, preparedOptions) => {
			if (!observeFallback) return;
			observeFallback = undefined;
			observeResponse = observeRequest(model, context, preparedOptions, Date.now());
		};
	}
	const response = await streamFunction(config.model, llmContext, options, onRequestPrepared);
	// Record the requested level, whichever stream function answered.
	const result = async () => {
		observeFallback?.();
		const message = Object.assign(await response.result(), { thinkingLevel: config.reasoning ?? "off" });
		observeResponse?.(message);
		return message;
	};

	let partialMessage: AssistantMessage | null = null;
	let addedPartial = false;

	for await (const event of response) {
		// A custom stream may not report preparation. Observe before adding its reply to context.
		observeFallback?.();
		switch (event.type) {
			case "start":
				partialMessage = event.partial;
				context.messages.push(partialMessage);
				addedPartial = true;
				await emit({ type: "message_start", message: { ...partialMessage } });
				break;

			case "text_start":
			case "text_delta":
			case "text_end":
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
				if (partialMessage) {
					partialMessage = event.partial;
					context.messages[context.messages.length - 1] = partialMessage;
					await emit({
						type: "message_update",
						assistantMessageEvent: event,
						message: { ...partialMessage },
					});
				}
				break;

			case "done":
			case "error": {
				const finalMessage = await result();
				if (addedPartial) {
					context.messages[context.messages.length - 1] = finalMessage;
				} else {
					context.messages.push(finalMessage);
				}
				if (!addedPartial) {
					await emit({ type: "message_start", message: { ...finalMessage } });
				}
				await emit({ type: "message_end", message: finalMessage });
				return finalMessage;
			}
		}
	}

	const finalMessage = await result();
	if (addedPartial) {
		context.messages[context.messages.length - 1] = finalMessage;
	} else {
		context.messages.push(finalMessage);
		await emit({ type: "message_start", message: { ...finalMessage } });
	}
	await emit({ type: "message_end", message: finalMessage });
	return finalMessage;
}

/**
 * Fail all tool calls from an assistant message that was truncated by the
 * output token limit. Streamed tool-call arguments are finalized with a
 * best-effort JSON salvage parser, so a truncated message can yield tool calls
 * whose arguments parse and validate but are silently incomplete. None of them
 * are safe to execute; report each as an error so the model can re-issue them.
 */
async function failToolCallsFromTruncatedMessage(
	toolCalls: AgentToolCall[],
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const messages: ToolResultMessage[] = [];
	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const finalized: FinalizedToolCallOutcome = {
			toolCall,
			result: createErrorToolResult(
				`Tool call "${toolCall.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
			),
			isError: true,
		};
		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}
	return { messages, terminate: false };
}

/**
 * Execute tool calls from an assistant message.
 */
async function executeToolCalls(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const toolCalls = assistantMessage.content.filter((c) => c.type === "toolCall");
	const hasSequentialToolCall = toolCalls.some(
		(tc) => currentContext.tools?.find((t) => t.name === tc.name)?.executionMode === "sequential",
	);
	if (config.toolExecution === "sequential" || hasSequentialToolCall) {
		return executeToolCallsSequential(currentContext, assistantMessage, toolCalls, config, signal, emit);
	}
	return executeToolCallsParallel(currentContext, assistantMessage, toolCalls, config, signal, emit);
}

/**
 * Stop a sequential batch at call `nextIndex` because interrupting steering arrived.
 *
 * The provider requires one result per requested call, so the batch cannot simply stop: every
 * skipped call gets an error result naming the interruption, and the message that follows them is
 * the steering text.
 *
 * The calls that already ran keep their results in the transcript: dropping them would corrupt the
 * record of work that happened and break every tool call / result pairing on replay. The model
 * still learns why the batch stopped, because each skipped result says so.
 */
async function interruptToolBatch(
	toolCalls: AgentToolCall[],
	nextIndex: number,
	queue: InterruptingSteerQueue,
	emit: AgentEventSink,
): Promise<{ messages: ToolResultMessage[]; interrupted: InterruptingSteerQueue }> {
	const dropped = toolCalls.slice(nextIndex);
	for (const toolCall of dropped) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
	}
	const reasonText = steeringText(queue.messages, "the user interrupted the run");
	const reason = `Operation interrupted by the user before the tool ran: "${reasonText}"`;
	const messages: ToolResultMessage[] = [];
	for (const toolCall of dropped) {
		const finalized: FinalizedToolCallOutcome = { toolCall, result: createErrorToolResult(reason), isError: true };
		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}
	return {
		messages,
		interrupted: {
			messages: queue.messages,
			interrupt: true,
			interruptedToolCallId: queue.interruptedToolCallId,
		},
	};
}

/** Text of the steering messages, for the tool results that report the interruption. */
function steeringText(messages: AgentMessage[], fallback: string): string {
	const text = messages
		.filter((message) => message.role === "user")
		.map((message) => contentText(message.content))
		.join("\n")
		.trim();
	return text || fallback;
}

/** The messages a poll returned, whether it named the message they interrupt or not. */
function steerMessages(result: SteeringPollResult | undefined): AgentMessage[] {
	if (!result) return [];
	return Array.isArray(result) ? result : result.messages;
}

/** Normalize a steering poll: its messages, plus the skipped call when the poll interrupts. */
function readSteeringPoll(result: SteeringPollResult | undefined): {
	messages: AgentMessage[];
	interrupted?: string;
} {
	if (!result) return { messages: [] };
	if (Array.isArray(result)) return { messages: result };
	if (!result.interrupt) return { messages: result.messages };
	return { messages: result.messages, interrupted: result.interruptedToolCallId };
}

/**
 * Steering that arrived before a call starts cannot preempt anything: the calls before it already
 * ran. Only the messages the model has not seen yet can interrupt, so the batch ignores the poll
 * once they have been delivered.
 */
function interruptingSteerQueue(result: SteeringPollResult | undefined): InterruptingSteerQueue | undefined {
	if (!result || Array.isArray(result) || !result.interrupt || result.messages.length === 0) return undefined;
	return result;
}

type ExecutedToolCallBatch = {
	messages: ToolResultMessage[];
	terminate: boolean;
	/** Interrupting steering found between calls; the loop delivers it instead of polling again. */
	interrupted?: InterruptingSteerQueue;
	/** Plain steering drained at the calls' boundaries, which the loop would otherwise lose. */
	steeringConsumed?: AgentMessage[];
};

async function executeToolCallsSequential(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallOutcome[] = [];
	const messages: ToolResultMessage[] = [];
	let interrupted: InterruptingSteerQueue | undefined;
	let consumed: AgentMessage[] | undefined;

	for (const [index, toolCall] of toolCalls.entries()) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		// Between calls the transcript holds results for the calls that already ran, so steering can
		// be delivered here instead of waiting for the batch to finish.
		const lastFinalized = finalizedCalls[finalizedCalls.length - 1];
		if (index > 0 && lastFinalized && !signal?.aborted) {
			const polled = await config.getSteeringMessages?.();
			const queue = interruptingSteerQueue(polled);
			if (queue) {
				const skipped = await interruptToolBatch(toolCalls, index, queue, emit);
				messages.push(...skipped.messages);
				return { messages, terminate: true, interrupted: skipped.interrupted };
			}
			// The poll consumed what it returned. Hand non-interrupting messages to the loop so they
			// are delivered at the next turn boundary instead of being dropped. A batch with two
			// gaps polls twice, so collect rather than overwrite: the second poll's messages used to
			// replace the first gap's, and those never reached the model.
			const drained = steerMessages(polled);
			if (drained.length > 0) consumed = [...(consumed ?? []), ...drained];
		}

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		let finalized: FinalizedToolCallOutcome;
		if (preparation.kind === "immediate") {
			finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			};
		} else {
			const executed = await executePreparedToolCall(preparation, signal, emitToolExecutionUpdate(toolCall, emit));
			finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
		}

		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		finalizedCalls.push(finalized);
		messages.push(toolResultMessage);

		if (signal?.aborted) {
			break;
		}
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(finalizedCalls),
		...(interrupted === undefined ? {} : { interrupted }),
		...(consumed === undefined ? {} : { steeringConsumed: consumed }),
	};
}

async function executeToolCallsParallel(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallEntry[] = [];

	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		if (preparation.kind === "immediate") {
			const finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			} satisfies FinalizedToolCallOutcome;
			await emitToolExecutionEnd(finalized, emit);
			finalizedCalls.push(finalized);
			if (signal?.aborted) {
				break;
			}
			continue;
		}

		finalizedCalls.push(async () => {
			if (signal?.aborted) {
				const finalized = {
					toolCall,
					result: createAbortedToolResult(signal),
					isError: true,
				} satisfies FinalizedToolCallOutcome;
				await emitToolExecutionEnd(finalized, emit);
				return finalized;
			}
			const executed = await executePreparedToolCall(preparation, signal, emitToolExecutionUpdate(toolCall, emit));
			const finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
			await emitToolExecutionEnd(finalized, emit);
			return finalized;
		});
		if (signal?.aborted) {
			break;
		}
	}

	const orderedFinalizedCalls = await Promise.all(
		finalizedCalls.map((entry) => (typeof entry === "function" ? entry() : Promise.resolve(entry))),
	);
	const messages: ToolResultMessage[] = [];
	for (const finalized of orderedFinalizedCalls) {
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(orderedFinalizedCalls),
	};
}

type PreparedToolCall = {
	kind: "prepared";
	toolCall: AgentToolCall;
	tool: AgentTool<any>;
	args: unknown;
};

type ImmediateToolCallOutcome = {
	kind: "immediate";
	result: AgentToolResult<any>;
	isError: boolean;
};

type ExecutedToolCallOutcome = {
	result: AgentToolResult<any>;
	isError: boolean;
	durationMs: number;
};

type FinalizedToolCallOutcome = AgentToolCallOutcome;

/** The `beforeToolCall` and `afterToolCall` hooks of {@link AgentLoopConfig}. */
export type ToolCallHooks = Pick<AgentLoopConfig, "beforeToolCall" | "afterToolCall">;

type ToolUpdateSink = (partialResult: AgentToolResult<any>) => Promise<void> | void;

type FinalizedToolCallEntry = FinalizedToolCallOutcome | (() => Promise<FinalizedToolCallOutcome>);

function shouldTerminateToolBatch(finalizedCalls: FinalizedToolCallOutcome[]): boolean {
	return finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.terminate === true);
}

function prepareToolCallArguments(tool: AgentTool<any>, toolCall: AgentToolCall): AgentToolCall {
	if (!tool.prepareArguments) {
		return toolCall;
	}
	const preparedArguments = tool.prepareArguments(toolCall.arguments);
	if (preparedArguments === toolCall.arguments) {
		return toolCall;
	}
	return {
		...toolCall,
		arguments: preparedArguments as Record<string, any>,
	};
}

async function prepareToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCall: AgentToolCall,
	config: ToolCallHooks,
	signal: AbortSignal | undefined,
	tools: readonly AgentTool<any>[] = currentContext.tools ?? [],
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
	const tool = tools.find((t) => t.name === toolCall.name);
	if (!tool) {
		return {
			kind: "immediate",
			result: createErrorToolResult(`Tool ${toolCall.name} not found`),
			isError: true,
		};
	}

	try {
		const preparedToolCall = prepareToolCallArguments(tool, toolCall);
		const validatedArgs = validateToolArguments(tool, preparedToolCall);
		if (config.beforeToolCall) {
			const beforeResult = await config.beforeToolCall(
				{
					assistantMessage,
					toolCall,
					args: validatedArgs,
					context: currentContext,
				},
				signal,
			);
			if (signal?.aborted) {
				return {
					kind: "immediate",
					result: createAbortedToolResult(signal),
					isError: true,
				};
			}
			if (beforeResult?.block) {
				const result = createErrorToolResult(beforeResult.reason || "Tool execution was blocked");
				if (beforeResult.terminate === true) {
					result.terminate = true;
				}
				return {
					kind: "immediate",
					result,
					isError: true,
				};
			}
		}
		if (signal?.aborted) {
			return {
				kind: "immediate",
				result: createAbortedToolResult(signal),
				isError: true,
			};
		}
		return {
			kind: "prepared",
			toolCall,
			tool,
			args: validatedArgs,
		};
	} catch (error) {
		return {
			kind: "immediate",
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	}
}

function emitToolExecutionUpdate(toolCall: AgentToolCall, emit: AgentEventSink): ToolUpdateSink {
	return (partialResult) =>
		emit({
			type: "tool_execution_update",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
			partialResult,
		});
}

/** Options for {@link runToolCall}. */
export interface RunToolCallOptions extends ToolCallHooks {
	/** Tools the call resolves against. */
	tools: readonly AgentTool<any>[];
	/** Passed to the hooks as the message that issued the call. */
	assistantMessage: AssistantMessage;
	/** Passed to the hooks as the current agent context. */
	context: AgentContext;
	signal?: AbortSignal;
	onUpdate?: ToolUpdateSink;
}

/**
 * Run one tool call through the same steps as a model-issued call: argument preparation, schema
 * validation, `beforeToolCall`, execution, and `afterToolCall`. Emits no events and adds no
 * messages. Tools that call other tools use this so the hooks (for example permission checks)
 * apply to those calls too.
 *
 * Never rejects for tool failures: unknown tools, validation errors, blocked calls, and thrown
 * errors come back as `isError: true`.
 */
export async function runToolCall(toolCall: AgentToolCall, options: RunToolCallOptions): Promise<AgentToolCallOutcome> {
	const { assistantMessage, context, signal } = options;
	const preparation = await prepareToolCall(context, assistantMessage, toolCall, options, signal, options.tools);
	if (preparation.kind === "immediate") {
		return { toolCall, result: preparation.result, isError: preparation.isError };
	}
	const executed = await executePreparedToolCall(preparation, signal, options.onUpdate ?? (() => {}));
	return finalizeExecutedToolCall(context, assistantMessage, preparation, executed, options, signal);
}

async function executePreparedToolCall(
	prepared: PreparedToolCall,
	signal: AbortSignal | undefined,
	onUpdate: ToolUpdateSink,
): Promise<ExecutedToolCallOutcome> {
	const updateEvents: Promise<void>[] = [];
	let acceptingUpdates = true;
	const startedAt = performance.now();
	const elapsed = () => Math.round(performance.now() - startedAt);

	try {
		const result = await prepared.tool.execute(
			prepared.toolCall.id,
			prepared.args as never,
			signal,
			(partialResult) => {
				if (!acceptingUpdates) return;
				updateEvents.push(Promise.resolve(onUpdate(partialResult)));
			},
		);
		const durationMs = elapsed();
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return { result, isError: result.isError === true, durationMs };
	} catch (error) {
		const durationMs = elapsed();
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return {
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
			durationMs,
		};
	} finally {
		acceptingUpdates = false;
	}
}

async function finalizeExecutedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	executed: ExecutedToolCallOutcome,
	config: ToolCallHooks,
	signal: AbortSignal | undefined,
): Promise<FinalizedToolCallOutcome> {
	let result = executed.result;
	let isError = executed.isError;

	if (config.afterToolCall) {
		try {
			const afterResult = await config.afterToolCall(
				{
					assistantMessage,
					toolCall: prepared.toolCall,
					args: prepared.args,
					result,
					isError,
					context: currentContext,
				},
				signal,
			);
			if (afterResult) {
				// Structured content not replaced along with the content may no longer match it.
				const structuredContent =
					afterResult.structuredContent ?? (afterResult.content ? undefined : result.structuredContent);
				result = {
					...result,
					content: afterResult.content ?? result.content,
					details: afterResult.details ?? result.details,
					usage: afterResult.usage ?? result.usage,
					terminate: afterResult.terminate ?? result.terminate,
				};
				if (structuredContent === undefined) delete result.structuredContent;
				else result.structuredContent = structuredContent;
				isError = afterResult.isError ?? isError;
			}
		} catch (error) {
			result = createErrorToolResult(error instanceof Error ? error.message : String(error));
			isError = true;
		}
	}

	return {
		toolCall: prepared.toolCall,
		result,
		isError,
		durationMs: executed.durationMs,
	};
}

/**
 * Message for a call that never ran because the run was aborted. Carrying the abort reason
 * tells the model whether a retry is reasonable: a user interrupt will not get better, a
 * replaced turn might.
 */
function createAbortedToolResult(signal: AbortSignal | undefined): AgentToolResult<any> {
	const reason = signal?.reason;
	const detail = typeof reason === "string" ? reason.trim() : "";
	return createErrorToolResult(
		detail
			? `Operation aborted before the tool ran: ${detail}`
			: "Operation aborted before the tool ran: the run was cancelled from outside",
	);
}

function createErrorToolResult(message: string): AgentToolResult<any> {
	return {
		content: [{ type: "text", text: message }],
		details: {},
	};
}

async function emitToolExecutionEnd(finalized: FinalizedToolCallOutcome, emit: AgentEventSink): Promise<void> {
	await emit({
		type: "tool_execution_end",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		result: finalized.result,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
	});
}

function createToolResultMessage(finalized: FinalizedToolCallOutcome): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		// Untyped tools (JS extensions) can return results without content; normalize
		// so the null never enters session history or provider payloads.
		content: finalized.result.content ?? [],
		details: finalized.result.details,
		usage: finalized.result.usage,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
		timestamp: Date.now(),
	};
}

async function emitToolResultMessage(toolResultMessage: ToolResultMessage, emit: AgentEventSink): Promise<void> {
	await emit({ type: "message_start", message: toolResultMessage });
	await emit({ type: "message_end", message: toolResultMessage });
}
