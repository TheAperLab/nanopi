"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ImageData } from "@/lib/api";
import { type TextAttachment, promptWithAttachments } from "@/lib/attachments";
import { isPluginComponentEnabled } from "@/lib/build-components";
import {
	type ContextItem,
	hasTerminalMention,
	normalizeContextItem,
	promptWithContext,
	stripTerminalMention,
} from "@/lib/context";
import { notifyEmbedReady, onHostMessage, postToHost, requestHostTerminals, toTerminalContextItem } from "@/lib/host-bridge";
import { t } from "@/lib/i18n";
import "@/lib/plugin-i18n";

interface EditorSendTarget {
	isCurrent: () => boolean;
	dispatch: (text: string, images: ImageData[]) => void;
	notice: (message: string) => void;
}

export interface EditorPluginClient {
	contextItems: ContextItem[];
	setContextItems: (items: ContextItem[]) => void;
	hostReady: boolean;
	focusSignal: number;
	preparingSend: boolean;
	clearContext: () => void;
	canSend: (draft: string, fileCount: number, imageCount: number) => boolean;
	send: (
		draft: string,
		files: TextAttachment[],
		images: ImageData[],
		target: EditorSendTarget,
	) => void;
}

/** Resolve mentions in the typed draft before appending quoted documents. */
export function dispatchEditorPrompt(
	draft: string,
	files: TextAttachment[],
	images: ImageData[],
	context: ContextItem[],
	target: EditorSendTarget,
	requestTerminals?: typeof requestHostTerminals,
): Promise<void> | undefined {
	const dispatch = (text: string, items: ContextItem[]) => {
		target.dispatch(promptWithContext(promptWithAttachments(text, files), items), images);
	};
	if (!requestTerminals || !hasTerminalMention(draft)) {
		dispatch(draft, context);
		return;
	}
	return requestTerminals().then((terminals) => {
		if (!target.isCurrent()) return;
		const terminal = terminals.find((entry) => entry.active) ?? terminals[0];
		const extra = terminal ? normalizeContextItem(toTerminalContextItem(terminal)) : undefined;
		dispatch(extra ? stripTerminalMention(draft) : draft, extra ? [...context, extra] : context);
		if (!terminal) target.notice(t("未找到可用的终端"));
	});
}

export function useEditorPluginClient(options: { onContextAdded?: () => void } = {}): EditorPluginClient {
	const { onContextAdded } = options;
	const [contextItems, setContextItems] = useState<ContextItem[]>([]);
	const [hostReady, setHostReady] = useState(false);
	const [composerFocus, setComposerFocus] = useState(0);
	const [preparingSend, setPreparingSend] = useState(false);
	const pendingSend = useRef<(() => boolean) | null>(null);
	const receivedContext = useRef(new Set<string>());

	useEffect(() => {
		if (!isPluginComponentEnabled()) return;
		const unsubscribe = onHostMessage((payload) => {
			if (payload.type === "nanopi:host-probe") {
				notifyEmbedReady();
				return;
			}
			if (payload.type === "nanopi:host-ready" || payload.type === "nanopi:terminals") {
				setHostReady(true);
				return;
			}
			if (payload.type !== "nanopi:add-context") return;
			setHostReady(true);
			const item = normalizeContextItem(payload.item);
			if (!item) return;
			const requestId = payload.requestId;
			if (!requestId || !receivedContext.current.has(requestId)) {
				if (requestId) receivedContext.current.add(requestId);
				setContextItems((current) => [...current, item]);
				setComposerFocus((current) => current + 1);
				onContextAdded?.();
			}
			if (requestId) postToHost({ type: "nanopi:context-received", requestId });
		});
		notifyEmbedReady();
		// The panel shell may still be wiring its listener when the SPA mounts.
		const timer = window.setTimeout(notifyEmbedReady, 300);
		return () => {
			pendingSend.current = null;
			window.clearTimeout(timer);
			unsubscribe();
		};
	}, [onContextAdded]);

	const clearContext = useCallback(() => {
		pendingSend.current = null;
		setPreparingSend(false);
		setContextItems([]);
	}, []);

	const canSend = useCallback(
		(draft: string, fileCount: number, imageCount: number) =>
			pendingSend.current?.() !== true &&
			(draft.trim().length > 0 || fileCount > 0 || imageCount > 0 || (hostReady && contextItems.length > 0)),
		[contextItems.length, hostReady],
	);

	const send = useCallback<EditorPluginClient["send"]>(
		(draft, files, images, target) => {
			const pendingContext = hostReady ? contextItems : [];
			setContextItems([]);
			pendingSend.current = target.isCurrent;
			const pending = dispatchEditorPrompt(draft, files, images, pendingContext, {
				...target,
				isCurrent: () => pendingSend.current === target.isCurrent && target.isCurrent(),
			}, hostReady ? requestHostTerminals : undefined);
			if (!pending) {
				pendingSend.current = null;
				return;
			}
			setPreparingSend(true);
			void pending.finally(() => {
				if (pendingSend.current !== target.isCurrent) return;
				pendingSend.current = null;
				setPreparingSend(false);
			});
		},
		[contextItems, hostReady],
	);

	return {
		contextItems,
		setContextItems,
		hostReady,
		focusSignal: composerFocus,
		preparingSend,
		clearContext,
		canSend,
		send,
	};
}
