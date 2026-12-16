import { afterEach, describe, expect, test, vi } from "vitest";
import { createExtraExtension } from "../src/extension.ts";
import type { ExtraExtensionAPI, ExtraExtensionContext } from "../src/extension-api.ts";
import {
	formatIdeContext,
	IDE_CONTEXT_SECTION,
	IDE_ENDPOINT_ENV,
	ideEndpointUrl,
	MAX_IDE_CONTEXT_FILES,
	MAX_IDE_SELECTION_CHARS,
	normalizeIdeContext,
	pullIdeContext,
	readSseSnapshot,
	watchIdeContext,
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

// Issue #1132: the snapshot carries the caret and the selection, and a running
// session follows the channel's push stream instead of pulling once per run.
describe("ide cursor and selection", () => {
	test("a caret and selection survive normalization and render as one-based positions", () => {
		const snapshot = normalizeIdeContext({
			files: ["src/a.ts"],
			active: "src/a.ts",
			cursor: {
				position: { line: 2, character: 4 },
				selection: {
					start: { line: 2, character: 0 },
					end: { line: 3, character: 0 },
					text: "const a = 1;\n",
					truncated: false,
				},
			},
		});
		expect(snapshot?.cursor).toEqual({
			position: { line: 2, character: 4 },
			selection: {
				start: { line: 2, character: 0 },
				end: { line: 3, character: 0 },
				text: "const a = 1;\n",
				truncated: false,
			},
		});
		const text = formatIdeContext(snapshot!);
		expect(text).toContain("Caret in src/a.ts: line 3, column 5.");
		expect(text).toContain("Selected text (line 3, column 1 to line 4, column 1):");
		expect(text).toContain("> const a = 1;");
	});

	test("a caret with no active file, or a malformed one, is dropped", () => {
		expect(normalizeIdeContext({ files: ["src/a.ts"], cursor: { position: { line: 0, character: 0 } } })).toEqual({
			files: ["src/a.ts"],
		});
		expect(
			normalizeIdeContext({
				files: ["src/a.ts"],
				active: "src/a.ts",
				cursor: { position: { line: -1, character: 0 } },
			}),
		).toEqual({ files: ["src/a.ts"], active: "src/a.ts" });
	});

	test("a collapsed selection is no selection, and a long one is cut", () => {
		const collapsed = normalizeIdeContext({
			files: ["src/a.ts"],
			active: "src/a.ts",
			cursor: {
				position: { line: 1, character: 1 },
				selection: { start: { line: 1, character: 1 }, end: { line: 1, character: 1 }, text: "", truncated: false },
			},
		});
		expect(collapsed?.cursor).toEqual({ position: { line: 1, character: 1 } });
		const long = normalizeIdeContext({
			files: ["src/a.ts"],
			active: "src/a.ts",
			cursor: {
				position: { line: 1, character: 0 },
				selection: {
					start: { line: 1, character: 0 },
					end: { line: 1, character: 1 },
					text: "y".repeat(MAX_IDE_SELECTION_CHARS + 5),
					truncated: false,
				},
			},
		});
		expect(long?.cursor?.selection?.text).toHaveLength(MAX_IDE_SELECTION_CHARS);
		expect(long?.cursor?.selection?.truncated).toBe(true);
	});
});

describe("ide snapshot stream", () => {
	test("parses one SSE frame and leaves the rest of the buffer", () => {
		const frame = readSseSnapshot('data: {"files":["a.ts"]}\n\ndata: {"files":');
		expect(frame?.snapshot).toEqual({ files: ["a.ts"] });
		expect(frame?.rest).toBe('data: {"files":');
		// A frame with no data line, or a data line that is not JSON, is consumed
		// without producing a snapshot: the next frame is still parsed.
		expect(readSseSnapshot("data: not json\n\n")).toEqual({ snapshot: undefined, rest: "" });
		expect(readSseSnapshot(": keep-alive\n\n")).toEqual({ snapshot: undefined, rest: "" });
	});

	test("leaves a chunk that ends mid-frame in the buffer", () => {
		// A network chunk can split a frame anywhere. Nothing is consumed until
		// the terminating blank line arrived, so the frame is not lost.
		expect(readSseSnapshot('data: {"files":["a.')).toBeUndefined();
		expect(readSseSnapshot('data: {"files":["a.ts"]}\n\ndata: {"files":["b')).toEqual({
			snapshot: { files: ["a.ts"] },
			rest: 'data: {"files":["b',
		});
	});

	test("keeps the latest snapshot pushed by the stream, and stops on demand", async () => {
		const encoder = new TextEncoder();
		let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
		const body = new ReadableStream<Uint8Array>({
			start(streamController) {
				controller = streamController;
			},
		});
		const fetch = async (): Promise<Response> => new Response(body, { status: 200 });
		const watch = watchIdeContext({
			env: { [IDE_ENDPOINT_ENV]: ENDPOINT },
			fetch: fetch as unknown as typeof globalThis.fetch,
		});
		expect(watch.ready()).toBe(false);
		expect(watch.current()).toBeUndefined();
		// The first frame is the snapshot the subscription starts from.
		controller?.enqueue(encoder.encode('data: {"files":["a.ts"],"active":"a.ts"}\n\n'));
		await vi.waitFor(() => expect(watch.current()).toEqual({ files: ["a.ts"], active: "a.ts" }));
		expect(watch.ready()).toBe(true);
		// A newer snapshot replaces the last one; an empty one means "nothing open".
		controller?.enqueue(encoder.encode('data: {"files":["b.ts"],"active":"b.ts"}\n\n'));
		await vi.waitFor(() => expect(watch.current()).toEqual({ files: ["b.ts"], active: "b.ts" }));
		controller?.enqueue(encoder.encode('data: {"files":[]}\n\n'));
		await vi.waitFor(() => expect(watch.current()).toBeUndefined());
		watch.stop();
	});

	test("a frame split across chunks still reaches the reader", async () => {
		const encoder = new TextEncoder();
		let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
		const body = new ReadableStream<Uint8Array>({
			start(streamController) {
				controller = streamController;
			},
		});
		const fetch = async (): Promise<Response> => new Response(body, { status: 200 });
		const watch = watchIdeContext({
			env: { [IDE_ENDPOINT_ENV]: ENDPOINT },
			fetch: fetch as unknown as typeof globalThis.fetch,
		});
		// The first chunk ends mid-frame: the snapshot must not be dropped.
		controller?.enqueue(encoder.encode('data: {"files":["a.ts"],"act'));
		controller?.enqueue(encoder.encode('ive":"a.ts"}\n\n'));
		await vi.waitFor(() => expect(watch.current()).toEqual({ files: ["a.ts"], active: "a.ts" }));
		expect(watch.ready()).toBe(true);
		// A junk frame between two good ones does not swallow the frame after it.
		controller?.enqueue(encoder.encode('data: not json\n\ndata: {"files":["b.ts"]}\n\n'));
		await vi.waitFor(() => expect(watch.current()).toEqual({ files: ["b.ts"] }));
		watch.stop();
	});

	test("a session with no endpoint follows nothing", () => {
		const watch = watchIdeContext({ env: {} });
		expect(watch.ready()).toBe(false);
		expect(watch.current()).toBeUndefined();
		watch.stop();
	});

	test("invalidates the last snapshot when the editor stream stays disconnected", async () => {
		const initial = Promise.withResolvers<void>();
		let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
		const stream = new ReadableStream<Uint8Array>({
			start: (source) => {
				controller = source;
			},
		});
		const watch = watchIdeContext({
			env: { [IDE_ENDPOINT_ENV]: ENDPOINT },
			fetch: async () => new Response(stream),
			disconnectGraceMs: 20,
			onSnapshot: () => initial.resolve(),
		});
		try {
			controller?.enqueue(new TextEncoder().encode('data: {"files":["a.ts"]}\n\n'));
			await initial.promise;
			controller?.close();
			expect(watch.current()).toEqual({ files: ["a.ts"] });
			await vi.waitFor(() => expect(watch.ready()).toBe(false));
			expect(watch.current()).toBeUndefined();
		} finally {
			watch.stop();
		}
	});
});
