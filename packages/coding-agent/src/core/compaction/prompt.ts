/**
 * Compaction prompts for nanopi's built-in structured summary.
 *
 * The summarization instruction and the stored-summary prefix both use first
 * person: the model that resumes after compaction is the same model that did
 * the work. The older handoff text ("another language model", "next LLM")
 * framed the summary as a different agent's notes, which made compaction look
 * like a handoff instead of a checkpoint in the same conversation.
 */

/** Instructions for the summarization turn. */
export const SUMMARIZATION_PROMPT = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a checkpoint summary of the work you have done so far, so that you can continue the same task after the earlier conversation is replaced.

Include:
- Current progress and key decisions made
- Important context, constraints, or user preferences
- What remains to be done (clear next steps)
- Any critical data, examples, or references needed to continue

Be concise, structured, and focused on helping yourself resume the work without repeating it.`;

/** Prepended to the stored summary, framing it as this model's own checkpoint. */
export const SUMMARY_PREFIX = `This is a checkpoint of your own work in this conversation. The earlier messages were compacted, but the task, decisions, and progress below are yours. Continue from this checkpoint instead of starting over or duplicating work. Use the retained user messages and the summary together as the state of your task.`;

/** Legacy Codex handoff prefix kept only so old sessions can be recognized. */
const LEGACY_HANDOFF_PREFIX = `Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has been already done and avoid duplicating work. This is the summary produced by the other language model, use the information in this summary to assist with your own analysis.`;

/** True when `text` is a summary nanopi checkpoint-framed. */
export function isCodexSummary(text: string | undefined): boolean {
	return !!text && text.startsWith(`${SUMMARY_PREFIX}\n`);
}

/** Remove a checkpoint prefix (current or legacy handoff) so re-summarization starts from the bare summary. */
export function stripCodexPrefix(text: string | undefined): string | undefined {
	if (!text) return undefined;
	if (isCodexSummary(text)) return text.slice(SUMMARY_PREFIX.length + 1);
	if (text.startsWith(`${LEGACY_HANDOFF_PREFIX}\n`)) return text.slice(LEGACY_HANDOFF_PREFIX.length + 1);
	return text;
}

/** Assemble the stored summary as `{SUMMARY_PREFIX}\n{suffix}`. */
export function assembleCodexSummary(suffix: string): string {
	return `${SUMMARY_PREFIX}\n${suffix}`;
}
