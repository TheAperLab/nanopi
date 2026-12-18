"use client";

import { promptWithAttachments } from "@/lib/attachments";
import type { EditorPluginClient } from "@/lib/editor-plugin-client";

// Full-build stand-in: no host bridge, no queued editor context, and a send
// that passes the user's prompt straight through.
export function useEditorPluginClient(_options?: { onContextAdded?: () => void }): EditorPluginClient {
	return {
		contextItems: [],
		setContextItems: () => {},
		hostReady: false,
		focusSignal: 0,
		preparingSend: false,
		clearContext: () => {},
		canSend: (draft, fileCount, imageCount) => draft.trim().length > 0 || fileCount > 0 || imageCount > 0,
		send: (draft, files, images, { dispatch }) => {
			dispatch(promptWithAttachments(draft, files), images);
		},
	};
}
