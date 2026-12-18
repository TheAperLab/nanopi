"use client";

import { promptWithAttachments } from "@/lib/attachments";
import type { EditorPluginClient } from "@/lib/editor-plugin-client";

// Full-build stand-in: no host bridge, no queued editor context, and a send
// that passes the user's prompt straight through.
export function useEditorPluginClient(_options?: { onContextAdded?: () => void }): EditorPluginClient {
	return {
		contextItems: [],
		updateContextItems: () => false,
		getContextItems: () => [],
		hostReady: false,
		focusSignal: 0,
		draftId: "",
		replaceDraft: () => {},
		prepareSend: promptWithAttachments,
	};
}
