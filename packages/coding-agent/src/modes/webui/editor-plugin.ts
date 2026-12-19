/**
 * Editor plugin integration for the webui server: permission change snapshots,
 * the editor's diff/approval endpoints, editable draft corrections, and inline
 * completion. A full build swaps this module for the inert stand-in beside it,
 * so none of this code or its dependencies enter the full SKU.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { extraBridge, type PermissionCallInfo } from "@nanopi/pi-extra";
import { isBuildComponentEnabled } from "../../build-components.ts";
import type { AgentSession } from "../../core/agent-session.ts";
import type { AgentSessionServices } from "../../core/agent-session-services.ts";
import { type ChangePreview, captureFileChange, type FileChangeSnapshot } from "../../core/tools/change-preview.ts";
import { completeInline } from "../../inline-completion/index.ts";

export interface EditorPluginRouteContext {
	path: string;
	url: URL;
	req: IncomingMessage;
	res: ServerResponse;
	readBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
	json: (res: ServerResponse, status: number, body: unknown) => void;
	services: AgentSessionServices;
	session: AgentSession;
}

export interface EditorPluginAnswerInput {
	sessionId: string;
	requestId: number;
	decision: unknown;
	content: unknown;
	pending?: { requestId: number; info: PermissionCallInfo };
}

export interface PreparedPermissionAnswer {
	error?: { status: number; body: Record<string, unknown> };
	content?: string;
	file?: { path: string; version: string | null };
	draft?: string;
}

export interface EditorPlugin {
	preview(sessionId: string, requestId: number, info: PermissionCallInfo): ChangePreview | undefined;
	drop(sessionId: string, requestId: number): void;
	preparePermissionAnswer(input: EditorPluginAnswerInput): PreparedPermissionAnswer;
	handleRoute(context: EditorPluginRouteContext): Promise<boolean>;
}

/** String field from a JSON body. */
function str(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

export function createEditorPlugin(options: { cwdForSession: (sessionId: string) => string }): EditorPlugin {
	const changes = new Map<string, FileChangeSnapshot | undefined>();
	const keyOf = (sessionId: string, requestId: number) => `${sessionId}\u0000${requestId}`;

	function change(sessionId: string, requestId: number, info: PermissionCallInfo): FileChangeSnapshot | undefined {
		const key = keyOf(sessionId, requestId);
		if (changes.has(key)) return changes.get(key);
		const snapshot = captureFileChange(info.toolName, info.args, options.cwdForSession(sessionId));
		changes.set(key, snapshot);
		return snapshot;
	}

	return {
		preview(sessionId, requestId, info) {
			if (!isBuildComponentEnabled("plugin")) return undefined;
			return change(sessionId, requestId, info)?.preview;
		},

		drop(sessionId, requestId) {
			changes.delete(keyOf(sessionId, requestId));
		},

		preparePermissionAnswer({ sessionId, requestId, decision, content, pending }) {
			if (!isBuildComponentEnabled("plugin")) return {};
			const accepted = typeof content === "string" ? content : undefined;
			if (content !== undefined && (typeof content !== "string" || content.length > extraBridge.maxAcceptedChars)) {
				return {
					error: { status: 400, body: { success: false, error: "invalid permission decision or revised text" } },
				};
			}
			const snapshot = pending?.requestId === requestId ? change(sessionId, requestId, pending.info) : undefined;
			const file =
				snapshot && decision !== "explain" && decision !== "deny"
					? { path: snapshot.absolutePath, version: snapshot.version }
					: undefined;
			if (pending?.requestId === requestId && decision !== "deny" && content !== undefined && !file) {
				return {
					error: {
						status: 409,
						body: { success: false, error: "there is no file snapshot for this correction" },
					},
				};
			}
			return {
				...(decision === "deny" ? {} : accepted === undefined ? {} : { content: accepted }),
				...(file ? { file } : {}),
				...(decision === "deny" && accepted !== undefined ? { draft: accepted } : {}),
			};
		},

		async handleRoute({ path, url, req, res, readBody, json, services, session }) {
			const provider = path.startsWith("/completions/") ? path.slice("/completions/".length) : undefined;
			const completionRoute = path === "/completions" || provider !== undefined;
			const pluginRoute =
				completionRoute || path === "/chat/permission/content" || path === "/chat/permission/change";
			if (!isBuildComponentEnabled("plugin")) {
				if (!pluginRoute) return false;
				json(res, 404, { error: "editor plugin support is not included in this build" });
				return true;
			}
			// A client can stage text by call id while the file's permission card is pending.
			if (path === "/chat/permission/content" && req.method === "POST") {
				if (!extraBridge.available) {
					json(res, 404, { error: "permissions are not included in this build" });
					return true;
				}
				const body = await readBody(req);
				const sessionId = str(body.session_id);
				const callId = str(body.call_id);
				if (
					!sessionId ||
					!callId ||
					typeof body.content !== "string" ||
					body.content.length > extraBridge.maxAcceptedChars
				) {
					json(res, 400, { error: "session_id, call_id and content are required" });
					return true;
				}
				const pending = extraBridge.findSessionPrompts(sessionId)?.permissions.pending;
				const stored =
					pending?.info.callId === callId &&
					change(sessionId, pending.requestId, pending.info) &&
					extraBridge.acceptContent(sessionId, callId, body.content);
				json(
					res,
					stored ? 200 : 404,
					stored ? { success: true } : { error: "no matching file approval is pending" },
				);
				return true;
			}
			// Both surfaces use the snapshot captured when the card appeared. HEAD checks whether it can still be answered.
			if (path === "/chat/permission/change" && (req.method === "GET" || req.method === "HEAD")) {
				if (!extraBridge.available) {
					json(res, 404, { error: "permissions are not included in this build" });
					return true;
				}
				// Advertise snapshot approvals on both live and settled card responses.
				res.setHeader("X-NanoPi-Snapshot-Approval", "1");
				const sessionId = url.searchParams.get("session_id");
				const requestId = Number(url.searchParams.get("request_id"));
				const pending = sessionId ? extraBridge.findSessionPrompts(sessionId)?.permissions.pending : undefined;
				if (!sessionId || !pending || pending.requestId !== requestId) {
					json(res, 404, { error: "no matching permission request is pending" });
					return true;
				}
				const sides = change(sessionId, requestId, pending.info)?.sides;
				if (!sides) {
					json(res, 404, { error: "this call has no change to show" });
					return true;
				}
				if (req.method === "HEAD") {
					res.writeHead(204).end();
					return true;
				}
				json(res, 200, { ...sides, call_id: pending.info.callId });
				return true;
			}
			if (completionRoute && req.method === "POST") {
				// Editor inline completion. A failure is an empty suggestion plus an
				// `error` string: an editor asking on every keystroke cannot show a
				// dialog for each one, and the extension logs the reason instead.
				if (/^(1|true|yes)$/i.test(process.env.NANOPI_OFFLINE ?? "")) {
					json(res, 200, { text: "", error: "Inline completion is disabled in offline mode." });
					return true;
				}
				if (
					provider !== undefined &&
					provider !== "devin" &&
					provider !== "openai" &&
					provider !== "github-copilot"
				) {
					json(res, 200, { text: "", error: "Unknown inline completion provider." });
					return true;
				}
				const body = await readBody(req);
				const prefix = str(body.prefix) ?? "";
				const suffix = str(body.suffix) ?? "";
				const maxTokens = typeof body.max_tokens === "number" ? body.max_tokens : undefined;
				// Kiro's completions route wants the file name and language; the generic
				// FIM endpoints ignore both.
				const filename = str(body.filename);
				const language = str(body.language);
				const controller = new AbortController();
				const abort = () => controller.abort();
				if (res.destroyed) return true;
				res.once("close", abort);
				try {
					const settings = services.settingsManager.getCompletionSettings();
					const result = await completeInline(
						{ prefix, suffix, filename, language, maxTokens, signal: controller.signal },
						{
							modelRuntime: services.modelRuntime,
							settings: { ...settings, model: provider ?? settings.model },
							preferredProvider: session.model?.provider,
						},
					);
					if (!res.destroyed) json(res, 200, { text: result.text, source: result.source });
				} catch (error) {
					if (!res.destroyed) json(res, 200, { text: "", error: (error as Error).message });
				} finally {
					res.off("close", abort);
				}
				return true;
			}
			return false;
		},
	};
}
