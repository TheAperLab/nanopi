import type { EditorPlugin } from "./editor-plugin.ts";

export type {
	EditorPlugin,
	EditorPluginAnswerInput,
	EditorPluginRouteContext,
	PreparedPermissionAnswer,
} from "./editor-plugin.ts";

export function createEditorPlugin(_options: { cwdForSession: (sessionId: string) => string }): EditorPlugin {
	return {
		preview: () => undefined,
		drop: () => {},
		preparePermissionAnswer: () => ({}),
		handleRoute: async () => false,
	};
}
