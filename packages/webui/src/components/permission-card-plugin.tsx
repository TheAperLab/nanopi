"use client";

import { t } from "@/lib/i18n";
import "@/lib/plugin-i18n";

/**
 * Ask the embedding shell to open this change in the editor's own diff view.
 * Only a webview shell can do that; a browser tab has no parent frame to answer.
 */
export function OpenInEditorButton({ sessionId, requestId }: { sessionId: string; requestId: number }) {
	let embedded = false;
	try {
		embedded = typeof window !== "undefined" && window.parent !== window;
	} catch {
		embedded = false;
	}
	if (!embedded) return null;
	return (
		<button
			type="button"
			onClick={() => {
				try {
					window.parent?.postMessage({ type: "nanopi:open-diff", sessionId, requestId }, "*");
				} catch {
					// No parent frame reachable: the panel is not embedded.
				}
			}}
			className="shrink-0 rounded px-1.5 text-caption text-muted-foreground transition-colors hover:bg-overlay-hover hover:text-foreground"
		>
			{t("在编辑器中查看")}
		</button>
	);
}
