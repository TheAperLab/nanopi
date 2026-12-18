"use client";

import type { ImageData } from "@/lib/api";
import type { EditorPluginClient } from "@/lib/editor-plugin-client";

// Full-build stand-in: no host bridge, no queued editor context, and a send
// that passes the user's prompt straight through.
export function useEditorPluginClient(_options?: { onContextAdded?: () => void }): EditorPluginClient {
	return {
		contextItems: [],
		setContextItems: () => {},
		hostReady: false,
		focusSignal: 0,
		clearContext: () => {},
		canSend: (draft: string, imageCount: number) => draft.trim().length > 0 || imageCount > 0,
		send: (draft: string, images: ImageData[], dispatch: (text: string, images: ImageData[]) => void) => {
			dispatch(draft, images);
		},
	};
}
