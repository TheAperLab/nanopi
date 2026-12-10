import type * as React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SettingsOverlay } from "@/components/settings";
import type { ProjectState } from "@/lib/api";

// Run the panel's effects with the MCP tab selected and no browser DOM.
vi.mock("react", async (importOriginal) => ({
	...(await importOriginal<typeof React>()),
	useState: <T>(initial: T) => [initial === "appearance" ? "mcp" : initial, vi.fn()],
	useEffect: (effect: () => void) => effect(),
}));

afterEach(() => vi.unstubAllGlobals());

it.each<{ project: ProjectState | null; url: string }>([
	{ project: null, url: "/mcp/status" },
	{ project: { working_dir: "/other", project_hash: "saved" }, url: "/mcp/status?project_hash=saved" },
])("requests MCP status at $url", ({ project, url }) => {
	const fetch = vi.fn(async () => Response.json({ available: true, servers: [] }));
	vi.stubGlobal("fetch", fetch);
	SettingsOverlay({
		open: true,
		onClose: vi.fn(),
		theme: "system",
		onTheme: vi.fn(),
		models: [],
		provider: "",
		onProvider: vi.fn(),
		project,
		config: null,
		onRefreshProviders: vi.fn(async () => {}),
		onChangeDir: vi.fn(async () => {}),
		onUseSkill: vi.fn(),
		notifications: false,
		onToggleNotifications: vi.fn(),
	});
	expect(fetch).toHaveBeenCalledExactlyOnceWith(url, expect.anything());
});
