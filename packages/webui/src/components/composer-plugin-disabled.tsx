"use client";

// Full-build stand-in: the editor plugin UI is not part of the full SKU. The
// shape matches the plugin module so Composer compiles against one contract.
export function useComposerPlugin(): {
	items: never[];
	contextCards: null;
	mentionOverlay: null;
	onValueChange: (next: string, cursor: number) => void;
	onKeyDown: (event: unknown) => boolean;
} {
	return {
		items: [],
		contextCards: null,
		mentionOverlay: null,
		onValueChange: () => {},
		onKeyDown: () => false,
	};
}
