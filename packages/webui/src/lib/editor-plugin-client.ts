"use client";

import { useCallback, useEffect, useState } from "react";
import type { ImageData } from "@/lib/api";
import { isPluginComponentEnabled } from "@/lib/build-components";
import {
	type ContextItem,
	hasTerminalMention,
	normalizeContextItem,
	promptWithContext,
	stripTerminalMention,
} from "@/lib/context";
import { notifyEmbedReady, onHostMessage, requestHostTerminals, toTerminalContextItem } from "@/lib/host-bridge";
import { t } from "@/lib/i18n";
import "@/lib/plugin-i18n";

export interface EditorPluginClient {
	contextItems: ContextItem[];
	setContextItems: (items: ContextItem[]) => void;
	hostReady: boolean;
	focusSignal: number;
	clearContext: () => void;
	canSend: (draft: string, imageCount: number) => boolean;
	send: (
		draft: string,
		images: ImageData[],
		dispatch: (text: string, images: ImageData[]) => void,
		onNotice: (message: string) => void,
	) => void;
}

export function useEditorPluginClient(options: { onContextAdded?: () => void } = {}): EditorPluginClient {
	const { onContextAdded } = options;
	const [contextItems, setContextItems] = useState<ContextItem[]>([]);
	const [hostReady, setHostReady] = useState(false);
	const [composerFocus, setComposerFocus] = useState(0);

	useEffect(() => {
		if (!isPluginComponentEnabled()) return;
		const unsubscribe = onHostMessage((payload) => {
			if (payload.type === "nanopi:host-ready" || payload.type === "nanopi:terminals") {
				setHostReady(true);
				return;
			}
			if (payload.type !== "nanopi:add-context") return;
			setHostReady(true);
			const item = normalizeContextItem(payload.item);
			if (!item) return;
			setContextItems((current) => [...current, item]);
			setComposerFocus((current) => current + 1);
			onContextAdded?.();
		});
		notifyEmbedReady();
		// The panel shell may still be wiring its listener when the SPA mounts.
		const timer = window.setTimeout(notifyEmbedReady, 300);
		return () => {
			window.clearTimeout(timer);
			unsubscribe();
		};
	}, [onContextAdded]);

	const clearContext = useCallback(() => setContextItems([]), []);

	const canSend = useCallback(
		(draft: string, imageCount: number) =>
			draft.trim().length > 0 || imageCount > 0 || (hostReady && contextItems.length > 0),
		[contextItems.length, hostReady],
	);

	const send = useCallback(
		(
			draft: string,
			images: ImageData[],
			dispatch: (text: string, images: ImageData[]) => void,
			onNotice: (message: string) => void,
		) => {
			const pendingContext = hostReady ? contextItems : [];
			setContextItems([]);
			if (!hostReady || !hasTerminalMention(draft)) {
				dispatch(promptWithContext(draft, pendingContext), images);
				return;
			}
			void requestHostTerminals().then((terminals) => {
				const terminal = terminals.find((entry) => entry.active) ?? terminals[0];
				if (!terminal) onNotice(t("未找到可用的终端"));
				const extra = terminal ? normalizeContextItem(toTerminalContextItem(terminal)) : undefined;
				const items = extra ? [...pendingContext, extra] : pendingContext;
				const text = terminal ? stripTerminalMention(draft) : draft;
				dispatch(promptWithContext(text, items), images);
			});
		},
		[contextItems, hostReady],
	);

	return {
		contextItems,
		setContextItems,
		hostReady,
		focusSignal: composerFocus,
		clearContext,
		canSend,
		send,
	};
}
