"use client";

import { type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import { type TextAttachment, promptWithAttachments } from "@/lib/attachments";
import { isPluginComponentEnabled } from "@/lib/build-components";
import { type ContextItem, hasTerminalMention, normalizeContextItem, promptWithContext } from "@/lib/context";
import { type HostPayload, notifyEmbedReady, onHostMessage, postToHost } from "@/lib/host-bridge";
import { t } from "@/lib/i18n";
import "@/lib/plugin-i18n";
import { randomId } from "@/lib/utils";

export interface EditorPluginClient {
	contextItems: ContextItem[];
	updateContextItems: (update: SetStateAction<ContextItem[]>) => boolean;
	getContextItems: () => ContextItem[];
	hostReady: boolean;
	focusSignal: number;
	draftId: string;
	replaceDraft: (items: ContextItem[]) => void;
	prepareSend: (draft: string, files: TextAttachment[], notice: (message: string) => void) => string | undefined;
}

/** Resolve editor affordances in the typed draft before quoting documents. */
export function prepareEditorPrompt(
	draft: string,
	files: TextAttachment[],
	context: ContextItem[],
	hostReady: boolean,
): string | undefined {
	if (hostReady && hasTerminalMention(draft)) return undefined;
	return promptWithContext(promptWithAttachments(draft, files), context);
}

/** A retry can acknowledge an item already added to its draft without adding it twice. */
export function receiveEditorContext(payload: HostPayload, currentDraftId: string, received: Map<string, string>) {
	const { requestId, draftId } = payload;
	if (typeof requestId !== "string" || typeof draftId !== "string") return undefined;
	const previousDraft = received.get(requestId);
	const item = previousDraft === undefined && draftId === currentDraftId ? normalizeContextItem(payload.item) : undefined;
	if (item) received.set(requestId, draftId);
	return { requestId, draftId, accepted: !!item || previousDraft === draftId, item };
}

export function useEditorPluginClient(options: { onContextAdded?: () => void } = {}): EditorPluginClient {
	const { onContextAdded } = options;
	const [contextItems, setContextItems] = useState<ContextItem[]>([]);
	const [hostReady, setHostReady] = useState(false);
	const [composerFocus, setComposerFocus] = useState(0);
	const [draftId, setDraftId] = useState(randomId);
	const currentDraftId = useRef(draftId);
	const currentItems = useRef<ContextItem[]>([]);
	const receivedContext = useRef(new Map<string, string>());
	const getContextItems = useCallback(() => currentItems.current, []);
	const saveContextItems = useCallback((items: ContextItem[]) => {
		currentItems.current = items;
		setContextItems(items);
	}, []);
	const updateContextItems = useCallback<EditorPluginClient["updateContextItems"]>((update) => {
		if (currentDraftId.current !== draftId) return false;
		saveContextItems(typeof update === "function" ? update(currentItems.current) : update);
		return true;
	}, [draftId, saveContextItems]);

	useEffect(() => {
		if (!isPluginComponentEnabled()) return;
		const announceDraft = () => notifyEmbedReady(currentDraftId.current);
		const unsubscribe = onHostMessage((payload) => {
			if (payload.type === "nanopi:host-probe") {
				announceDraft();
				return;
			}
			if (payload.type === "nanopi:host-ready" && payload.draftId === currentDraftId.current) {
				setHostReady(true);
				return;
			}
			if (payload.type !== "nanopi:add-context") return;
			const result = receiveEditorContext(payload, currentDraftId.current, receivedContext.current);
			if (!result) return;
			const { item, ...receipt } = result;
			if (item) {
				saveContextItems([...currentItems.current, item]);
				setComposerFocus((current) => current + 1);
				onContextAdded?.();
			}
			postToHost({ type: "nanopi:context-received", ...receipt });
		});
		announceDraft();
		// The panel shell may still be wiring its listener when the SPA mounts.
		const timer = window.setTimeout(announceDraft, 300);
		return () => {
			window.clearTimeout(timer);
			unsubscribe();
		};
	}, [onContextAdded, saveContextItems]);

	const replaceDraft = useCallback((items: ContextItem[]) => {
		const next = randomId();
		currentDraftId.current = next;
		setDraftId(next);
		saveContextItems(items);
		if (isPluginComponentEnabled()) notifyEmbedReady(next);
	}, [saveContextItems]);

	const prepareSend = useCallback<EditorPluginClient["prepareSend"]>((draft, files, notice) => {
		const prompt = prepareEditorPrompt(draft, files, hostReady ? currentItems.current : [], hostReady);
		if (prompt === undefined) notice(t("请在发送前从编辑器选择终端"));
		return prompt;
	}, [hostReady]);

	return { contextItems, updateContextItems, getContextItems, hostReady, focusSignal: composerFocus, draftId, replaceDraft, prepareSend };
}
