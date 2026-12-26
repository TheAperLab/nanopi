import { registerSessionResourceCleanup } from "../session-resources.ts";
import type { Api, Model } from "../types.ts";

export const SCHEMA_ENFORCEMENT_FAILED = "schema_enforcement_failed";

const STRICT_TOOL_LIMIT_ERRORS = [
	"The compiled grammar is too large",
	"Too many strict tools (",
	"Schemas contains too many parameters with union types (",
];

export function strictToolRejectionReason(message: string): string | undefined {
	if (STRICT_TOOL_LIMIT_ERRORS.some((text) => message.includes(text))) return "strict_tool_limits_exceeded";
	if (message.includes("is not supported, because it is not a JSON Schema keyword")) {
		return "strict_tool_schema_unsupported";
	}
	return undefined;
}

const MAX_REJECTIONS = 10_000;
const schemaFailures = new Map<string, string>();

function requestKey(sessionId: string, model: Model<Api>, region: string | undefined): string {
	return JSON.stringify([sessionId, model.api, model.provider, model.baseUrl, model.id, region]);
}

export function hasStrictToolSchemaFailure(sessionId: string | undefined, model: Model<Api>, region?: string): boolean {
	return sessionId !== undefined && schemaFailures.has(requestKey(sessionId, model, region));
}

/** A retry of a failed streamed turn should send its preferred tools non-strict. */
export function recordStrictToolSchemaFailure(sessionId: string | undefined, model: Model<Api>, region?: string): void {
	if (sessionId === undefined) return;
	schemaFailures.set(requestKey(sessionId, model, region), sessionId);
	if (schemaFailures.size > MAX_REJECTIONS) {
		const oldest = schemaFailures.keys().next().value;
		if (oldest !== undefined) schemaFailures.delete(oldest);
	}
}

registerSessionResourceCleanup((sessionId) => {
	if (sessionId === undefined) schemaFailures.clear();
	else for (const [key, id] of schemaFailures) if (id === sessionId) schemaFailures.delete(key);
});
