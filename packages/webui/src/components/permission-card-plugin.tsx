"use client";

import { postToHost } from "@/lib/host-bridge";
import { t } from "@/lib/i18n";
import "@/lib/plugin-i18n";

/**
 * Ask the embedding shell to open this change in the editor's own diff view.
 * Only a webview shell can do that; a browser tab has no parent frame to answer.
 */
export function OpenInEditorButton({ sessionId, requestId, hostReady }: { sessionId: string; requestId: number; hostReady?: boolean }) {
	if (!hostReady) return null;
	return (
		<button
			type="button"
			onClick={() => postToHost({ type: "nanopi:open-diff", sessionId, requestId })}
			className="shrink-0 rounded px-1.5 text-caption text-muted-foreground transition-colors hover:bg-overlay-hover hover:text-foreground"
		>
			{t("在编辑器中查看")}
		</button>
	);
}
