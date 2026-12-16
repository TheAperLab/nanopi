/**
 * Reading a suggestion out of the answer. Two shapes exist here: the
 * OpenAI-style completions answer (an SSE stream of `choices[0].text` deltas or
 * one JSON body) and the CodeWhisperer answer Kiro gives.
 */

/** Append every `choices[0].text` delta of an OpenAI-style completions stream. */
export function parseCompletionStream(body: string): string {
	let text = "";
	for (const line of body.split(/\r?\n/u)) {
		const payload = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
		if (!payload || payload === "[DONE]" || !payload.startsWith("{")) continue;
		try {
			const chunk = JSON.parse(payload) as { choices?: Array<{ text?: unknown }> };
			const delta = chunk.choices?.[0]?.text;
			if (typeof delta === "string") text += delta;
		} catch {
			// A non-JSON keepalive line; skip it.
		}
	}
	return text;
}

/** A completions answer is either an SSE stream of `choices[0].text` deltas or one JSON body. */
export function parseOpenAiCompletion(raw: string, contentType: string): string {
	return contentType.includes("text/event-stream") || raw.startsWith("data:")
		? parseCompletionStream(raw)
		: parseCompletionBody(raw);
}

function parseCompletionBody(raw: string): string {
	try {
		const data = JSON.parse(raw) as { choices?: Array<{ text?: unknown }> };
		return typeof data.choices?.[0]?.text === "string" ? data.choices[0].text : "";
	} catch {
		return "";
	}
}

/** `{ completions: [{ content }] }` or `{ predictions: [{ completion: { content } }] }`. */
export function parseCodeWhispererCompletion(raw: string): string {
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return "";
	}
	if (typeof data !== "object" || data === null) return "";
	const body = data as {
		completions?: Array<{ content?: unknown }>;
		predictions?: Array<{ completion?: { content?: unknown } }>;
	};
	for (const prediction of body.predictions ?? []) {
		const content = prediction?.completion?.content;
		if (typeof content === "string") return content;
	}
	for (const completion of body.completions ?? []) {
		if (typeof completion?.content === "string") return completion.content;
	}
	return "";
}
