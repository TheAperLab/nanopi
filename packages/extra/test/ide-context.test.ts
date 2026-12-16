import { afterEach, describe, expect, test, vi } from "vitest";
import { createExtraExtension } from "../src/extension.ts";
import type { ExtraExtensionAPI, ExtraExtensionContext } from "../src/extension-api.ts";
import {
	formatIdeContext,
	IDE_CONTEXT_SECTION,
	IDE_ENDPOINT_ENV,
	ideEndpointUrl,
	MAX_IDE_CONTEXT_FILES,
	normalizeIdeContext,
	pullIdeContext,
} from "../src/ide-context.ts";

// Issue #1125: the editor's open files are pulled, not pushed. The shell that
// starts the CLI child answers `GET /ide/context` on a loopback listener and
// puts the URL in that child's `NANOPI_IDE_ENDPOINT`; a session reads it once
// per run and renders it as its own prompt section. A session the editor did
// not start has no endpoint and therefore no section.

const ENDPOINT = "http://127.0.0.1:41001/?token=abcdef01-2345-6789-abcd-ef0123456789";

describe("ide context snapshot", () => {
	test("keeps the posted order, drops blanks and duplicates, caps the list", () => {
		const snapshot = normalizeIdeContext({
			files: ["src/a.ts", " ", "src/a.ts", "src/b.ts"],
			active: "src/b.ts",
		});
		expect(snapshot).toEqual({ files: ["src/a.ts", "src/b.ts"], active: "src/b.ts" });
		const many = Array.from({ length: MAX_IDE_CONTEXT_FILES + 3 }, (_, index) => `f${index}.ts`);
		expect(normalizeIdeContext({ files: many })?.files).toHaveLength(MAX_IDE_CONTEXT_FILES);
	});

	test("an active name the list does not carry is dropped", () => {
		expect(normalizeIdeContext({ files: ["src/a.ts"], active: "src/gone.ts" })).toEqual({ files: ["src/a.ts"] });
	});

	test("an answer with no usable file is no snapshot at all", () => {
		expect(normalizeIdeContext(undefined)).toBeUndefined();
		expect(normalizeIdeContext({ files: [] })).toBeUndefined();
		expect(normalizeIdeContext({ files: "src/a.ts" })).toBeUndefined();
		expect(normalizeIdeContext({ files: [1, null] })).toBeUndefined();
	});

	test("renders the list with the active file marked", () => {
		const text = formatIdeContext({ files: ["src/a.ts", "src/b.ts"], active: "src/b.ts" });
		expect(text.split("\n")).toEqual([
			"Files the user has open in their editor, active file first, then editor tab order:",
			"- src/a.ts",
			"- src/b.ts (active)",
		]);
	});
});

describe("ide endpoint", () => {
	const original = process.env[IDE_ENDPOINT_ENV];

	afterEach(() => {
		if (original === undefined) delete process.env[IDE_ENDPOINT_ENV];
		else process.env[IDE_ENDPOINT_ENV] = original;
	});

	test("only a loopback url with a token is accepted", () => {
		expect(ideEndpointUrl({ [IDE_ENDPOINT_ENV]: ENDPOINT })).toBe(ENDPOINT);
		// Anything that would send the editor's files off the machine is refused.
		expect(ideEndpointUrl({ [IDE_ENDPOINT_ENV]: "http://example.com/?token=x" })).toBeUndefined();
		expect(ideEndpointUrl({ [IDE_ENDPOINT_ENV]: "http://127.0.0.1:41001/" })).toBeUndefined();
		expect(ideEndpointUrl({ [IDE_ENDPOINT_ENV]: "not a url" })).toBeUndefined();
		expect(ideEndpointUrl({})).toBeUndefined();
	});

	test("a session the editor did not start pulls nothing and sends nothing", async () => {
		const fetch = vi.fn();
		expect(await pullIdeContext({ env: {}, fetch: fetch as unknown as typeof globalThis.fetch })).toBeUndefined();
		expect(fetch).not.toHaveBeenCalled();
	});

	test("pulls the snapshot from the endpoint with the token in the query", async () => {
		const calls: Array<{ url: string; init: RequestInit }> = [];
		const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
			calls.push({ url: String(url), init: init ?? {} });
			return Response.json({ files: ["src/a.ts"], active: "src/a.ts" });
		};
		const snapshot = await pullIdeContext({
			env: { [IDE_ENDPOINT_ENV]: ENDPOINT },
			fetch: fetch as unknown as typeof globalThis.fetch,
		});
		expect(snapshot).toEqual({ files: ["src/a.ts"], active: "src/a.ts" });
		expect(calls[0].url).toBe("http://127.0.0.1:41001/ide/context?token=abcdef01-2345-6789-abcd-ef0123456789");
	});

	test("an unreachable or failing channel is no editor state, not an error", async () => {
		const failing = async (): Promise<Response> => new Response("no", { status: 500 });
		expect(
			await pullIdeContext({
				env: { [IDE_ENDPOINT_ENV]: ENDPOINT },
				fetch: failing as unknown as typeof globalThis.fetch,
			}),
		).toBeUndefined();
		const throwing = async (): Promise<Response> => {
			throw new Error("ECONNREFUSED");
		};
		expect(
			await pullIdeContext({
				env: { [IDE_ENDPOINT_ENV]: ENDPOINT },
				fetch: throwing as unknown as typeof globalThis.fetch,
			}),
		).toBeUndefined();
	});
});

describe("ide context in the prompt", () => {
	/** The handler map the factory registers into, plus a before_agent_start call. */
	function mount(): {
		run: () => Promise<{ sections?: Record<string, string> }>;
	} {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const api = {
			registerFlag: () => undefined,
			registerCommand: () => undefined,
			on: (event: string, handler: (payload: unknown, ctx: unknown) => unknown) => {
				handlers.set(event, handler);
			},
			registerProvider: () => undefined,
			getAllTools: () => [],
			getActiveTools: () => [],
			setActiveTools: () => undefined,
			getFlag: () => undefined,
		} as unknown as ExtraExtensionAPI;
		createExtraExtension(api);
		return {
			run: async () => {
				const options: { sections?: Record<string, string> } = {};
				const ctx = { mode: "webui", hasUI: false, cwd: "/w" } as unknown as ExtraExtensionContext;
				await handlers.get("before_agent_start")?.(
					{ type: "before_agent_start", systemPromptOptions: options },
					ctx,
				);
				return options;
			},
		};
	}

	test("a snapshot from the channel becomes its own prompt section", async () => {
		process.env[IDE_ENDPOINT_ENV] = ENDPOINT;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ files: ["src/a.ts", "src/b.ts"], active: "src/b.ts" })),
		);
		try {
			const mounted = mount();
			const withContext = await mounted.run();
			expect(withContext.sections?.[IDE_CONTEXT_SECTION]).toContain("- src/b.ts (active)");
			expect(withContext.sections?.[IDE_CONTEXT_SECTION]).toContain("- src/a.ts");
		} finally {
			vi.unstubAllGlobals();
		}
	});

	test("a session with no editor, or an empty snapshot, gets no section", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ files: [] })),
		);
		try {
			process.env[IDE_ENDPOINT_ENV] = ENDPOINT;
			const mounted = mount();
			expect((await mounted.run()).sections?.[IDE_CONTEXT_SECTION]).toBeUndefined();

			// No endpoint at all: the CLI was started by hand.
			delete process.env[IDE_ENDPOINT_ENV];
			expect((await mounted.run()).sections?.[IDE_CONTEXT_SECTION]).toBeUndefined();
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
