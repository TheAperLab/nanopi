import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fs, { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type RemoteHost, RemoteProjectScopeError } from "../src/cloud/remote-host/host.ts";
import { fileVersion } from "../src/core/tools/file-hash.ts";
import { filePathToUri, LspClient } from "../src/modules/pi-lsp-mini/src/client.ts";
import { resetServersCache } from "../src/modules/pi-lsp-mini/src/config.ts";
import { LspManager } from "../src/modules/pi-lsp-mini/src/manager.ts";
import { EDIT } from "../src/modules/pi-lsp-mini/src/schemas.ts";
import { raceWithAbortSignal } from "../src/utils/abort.ts";
import { contents, lspTools, mockRemoteHost, project, run } from "./helpers/pi-lsp-tools.ts";

const savedEnv = { ...process.env };
const temps: string[] = [];
const managers: LspManager[] = [];

function setup(content: string, env: Record<string, string> = {}) {
	const created = project(content, env);
	temps.push(created.cwd, process.env.NANOPI_CODING_AGENT_DIR!);
	resetServersCache();
	managers.push(new LspManager());
	return created;
}

beforeEach(() => {
	for (const key of Object.keys(process.env)) {
		if (key.startsWith("FAKE_LSP_")) delete process.env[key];
	}
});

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.shutdownAll();
	resetServersCache();
	for (const key of [
		"NANOPI_CODING_AGENT_DIR",
		...Object.keys(process.env).filter((k) => k.startsWith("FAKE_LSP_")),
	]) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("registers one edit tool instead of rename and delete", () => {
	const tools = lspTools();
	expect(tools.has("lsp_edit")).toBe(true);
	expect(tools.has("lsp_rename")).toBe(false);
	expect(tools.has("lsp_delete")).toBe(false);
	expect(tools.size).toBe(5);
});

// The old default was apply=true for rename and apply=false for delete. One
// tool cannot keep both, and a destructive workspace edit is the wrong place to
// guess, so an omitted `apply` previews.
it("previews a rename when apply is omitted", async () => {
	const { cwd, file } = setup("parse(a)\n");
	const text = await run(lspTools(), "lsp_edit", cwd, {
		path: file,
		line: 1,
		character: 1,
		kind: "rename",
		newName: "parseAll",
	});
	expect(text).toContain("dry-run");
	expect(text).toContain("rename to 'parseAll'");
	expect(text).toContain("re-run with apply=true");
	expect(readFileSync(file, "utf8")).toBe("parse(a)\n");
});

it("applies the rename when apply=true", async () => {
	const { cwd, file } = setup("parse(a)\n");
	const text = await run(lspTools(), "lsp_edit", cwd, {
		path: file,
		line: 1,
		character: 1,
		kind: "rename",
		newName: "parseAll",
		apply: true,
	});
	expect(text).toContain("renamed to 'parseAll'");
	expect(contents(file)).toBe("parseAll(a)\n");
});

it("rejects a remote rename when the file changed after the server computed the edit", async () => {
	// #89
	const { cwd, file } = setup("parse(a)\n");
	const upload = vi.fn<RemoteHost["upload"]>(async (target, content, _signal, version) => {
		if (version !== fileVersion(await readFile(target))) throw new Error("The remote file changed before the write.");
		writeFileSync(target, content);
		return { path: target };
	});
	const host = mockRemoteHost(cwd, { upload });
	const rename = LspClient.prototype.rename;
	const spy = vi.spyOn(LspClient.prototype, "rename").mockImplementationOnce(async function (
		this: LspClient,
		...args
	) {
		const edit = await rename.call(this, ...args);
		writeFileSync(file, "// concurrent change\nparse(a)\n");
		return edit;
	});
	let shutdown: (() => Promise<void>) | undefined;
	try {
		const tools = lspTools({
			host,
			onShutdown: (handler) => {
				shutdown = handler;
			},
		});
		await expect(
			run(
				tools,
				"lsp_edit",
				cwd,
				{
					path: file,
					line: 1,
					kind: "rename",
					newName: "parseAll",
					apply: true,
				},
				host,
			),
		).rejects.toThrow("The remote file changed before the write.");
		expect(upload).toHaveBeenCalledWith(file, "parseAll(a)\n", undefined, fileVersion(Buffer.from("parse(a)\n")), {
			allowedRoots: [cwd, cwd],
		});
		expect(contents(file)).toBe("// concurrent change\nparse(a)\n");
	} finally {
		spy.mockRestore();
		await shutdown?.();
	}
	expect(host.spawn).toHaveBeenCalledWith(expect.any(String), expect.any(Array), { cwd, stopOnInputClose: true });
	expect(host.stopProcess).toHaveBeenCalledOnce();
});

it("skips references outside the remote project when applying a symbol deletion", async () => {
	// #89
	const { cwd, file } = setup("root()\n  parse(a)\n");
	const outside = mkdtempSync(join(tmpdir(), "lsp-tool-outside-"));
	temps.push(outside);
	const outsideFile = join(outside, "external.txt");
	writeFileSync(outsideFile, "parse(a)\n");
	const upload = vi.fn<RemoteHost["upload"]>(async (target, content) => {
		writeFileSync(target, content);
		return { path: target };
	});
	const host = mockRemoteHost(cwd, { upload });
	const references = vi.spyOn(LspClient.prototype, "references").mockResolvedValueOnce([
		{
			uri: filePathToUri(outsideFile),
			range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
		},
	]);
	let shutdown: (() => Promise<void>) | undefined;
	try {
		const tools = lspTools({
			host,
			onShutdown: (handler) => {
				shutdown = handler;
			},
		});
		const text = await run(
			tools,
			"lsp_edit",
			cwd,
			{ path: file, line: 2, character: 3, kind: "delete", apply: true },
			host,
		);
		expect(text).toContain("skipped (outside project)");
		expect(vi.mocked(host.download).mock.calls.map(([path]) => path)).not.toContain(outsideFile);
		expect(upload).toHaveBeenCalledOnce();
		expect(upload).toHaveBeenCalledWith(file, expect.any(String), undefined, expect.any(String), {
			allowedRoots: [cwd, cwd],
		});
		expect(contents(outsideFile)).toBe("parse(a)\n");
	} finally {
		references.mockRestore();
		await shutdown?.();
	}
});

it.each(["delete", "rename"])(
	"skips secondary targets rejected by SSH scope during %s preview and apply",
	async (kind) => {
		// #89
		const { cwd, file } = setup("parse(a)\n");
		const linked = join(cwd, "linked.txt");
		const usage = join(cwd, "usage.txt");
		writeFileSync(usage, "parse(b)\n");
		const upload = vi.fn<RemoteHost["upload"]>(async (target, content) => {
			writeFileSync(target, content);
			return { path: target };
		});
		const host = mockRemoteHost(cwd, {
			upload,
			download: (target, _signal, roots) => {
				if (target === linked && roots) throw new RemoteProjectScopeError("Outside the project");
				return readFile(target);
			},
		});
		const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } };
		const mocked =
			kind === "delete"
				? vi
						.spyOn(LspClient.prototype, "references")
						.mockResolvedValue([linked, usage].map((target) => ({ uri: filePathToUri(target), range })))
				: vi.spyOn(LspClient.prototype, "rename").mockResolvedValue({
						changes: Object.fromEntries(
							[file, linked, usage].map((target) => [filePathToUri(target), [{ range, newText: "parseAll" }]]),
						),
					});
		let shutdown: (() => Promise<void>) | undefined;
		try {
			const tools = lspTools({
				host,
				onShutdown: (handler) => {
					shutdown = handler;
				},
			});
			const params = { path: file, line: 1, kind, newName: "parseAll" };
			const preview = await run(tools, "lsp_edit", cwd, params, host);
			expect(preview).toContain("skipped (outside project): linked.txt");
			expect(preview).toContain("usage.txt");
			expect(upload).not.toHaveBeenCalled();
			const result = await run(tools, "lsp_edit", cwd, { ...params, apply: true }, host);
			expect(result).toContain("skipped (outside project): linked.txt");
			expect(upload.mock.calls.map(([target]) => target).sort()).toEqual([file, usage].sort());
			expect(contents(usage)).toBe(kind === "delete" ? "" : "parseAll(b)\n");
		} finally {
			mocked.mockRestore();
			await shutdown?.();
		}
	},
);

it("stops a remote language server that is still waiting to initialize", async () => {
	// #89
	const { cwd, file } = setup("parse(a)\n", { FAKE_LSP_SLOW_MS: "60000" });
	const host = mockRemoteHost(cwd);
	const manager = new LspManager(host);
	const opening = expect(manager.openFile({ cwd }, file)).rejects.toThrow();
	await vi.waitFor(() => expect(host.spawn).toHaveBeenCalledOnce());
	const child = vi.mocked(host.spawn).mock.results[0].value;
	const exited = once(child, "close");
	try {
		await raceWithAbortSignal(manager.shutdownAll(), AbortSignal.timeout(1_000));
		expect(host.stopProcess).toHaveBeenCalledExactlyOnceWith(child);
		await opening;
	} finally {
		child.kill();
		await exited;
		await manager.shutdownAll();
	}
});

it("previews a delete when apply is omitted", async () => {
	const { cwd, file } = setup("root()\n  parse(a)\n");
	const text = await run(lspTools(), "lsp_edit", cwd, { path: file, line: 2, character: 3, kind: "delete" });
	expect(text).toContain("dry-run");
	expect(text).toContain("delete 'parse'");
	expect(contents(file)).toBe("root()\n  parse(a)\n");
});

it("preserves a local save made while the language server resolves a deletion", async () => {
	// PR #90
	const { cwd, file } = setup("root()\n  parse(a)\n");
	const updated = "root()\n  parse(a)\n// concurrent save\n";
	const opened = await managers.at(-1)!.openFile({ cwd }, file);
	const openFile = vi.spyOn(LspManager.prototype, "openFile").mockResolvedValue(opened);
	const references = vi.spyOn(LspClient.prototype, "references").mockImplementationOnce(async () => {
		writeFileSync(file, updated);
		return [];
	});
	try {
		await expect(
			run(lspTools(), "lsp_edit", cwd, { path: file, line: 2, character: 3, kind: "delete", apply: true }),
		).rejects.toThrow("Local file changed while planning the LSP deletion");
		expect(contents(file)).toBe(updated);
	} finally {
		openFile.mockRestore();
		references.mockRestore();
	}
});

it("reports files already deleted and still pending when a local deletion conflicts", async () => {
	// PR #90
	const { cwd, file } = setup("root()\n  parse(a)\n");
	const conflict = join(cwd, "conflict.txt");
	const pending = join(cwd, "pending.txt");
	writeFileSync(conflict, "parse(b)\n");
	writeFileSync(pending, "parse(c)\n");
	const updated = "// concurrent save\nparse(b)\n";
	const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } };
	const references = vi
		.spyOn(LspClient.prototype, "references")
		.mockResolvedValueOnce([conflict, pending].map((target) => ({ uri: filePathToUri(target), range })));
	const writeFile = fs.writeFile;
	const writes = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
		await writeFile(...args);
		if (args[0] === file) writeFileSync(conflict, updated);
	});
	try {
		await expect(
			run(lspTools(), "lsp_edit", cwd, { path: file, line: 2, character: 3, kind: "delete", apply: true }),
		).rejects.toThrow(
			`Write failed for ${conflict}. Local file changed while planning the LSP deletion: ${conflict}\nPublished: ${file}\nPending: ${pending}`,
		);
		expect(contents(file)).toBe("root()\n");
		expect(contents(conflict)).toBe(updated);
		expect(contents(pending)).toBe("parse(c)\n");
	} finally {
		writes.mockRestore();
		references.mockRestore();
	}
});

it("asks for newName on a rename instead of guessing", async () => {
	const { cwd, file } = setup("parse(a)\n");
	const text = await run(lspTools(), "lsp_edit", cwd, { path: file, line: 1, character: 1, kind: "rename" });
	expect(text).toBe("kind=rename needs newName");
	expect(contents(file)).toBe("parse(a)\n");
});

it("reports a server without rename support", async () => {
	const { cwd, file } = setup("parse(a)\n", { FAKE_LSP_NO_RENAME: "1" });
	const text = await run(lspTools(), "lsp_edit", cwd, {
		path: file,
		line: 1,
		character: 1,
		kind: "rename",
		newName: "x",
	});
	expect(text).toContain("does not support rename");
});

// `apply` is the whole reason this merge needed its own PR: a model that omits
// it must not be able to destroy a workspace by accident.
it("defaults apply to the preview path for both kinds", () => {
	expect(JSON.stringify(EDIT.parameters)).not.toContain('"default":true');
	expect(EDIT.description).toContain("dry-run unless apply=true");
	expect(EDIT.promptSnippet).toContain("dry-run");
});
