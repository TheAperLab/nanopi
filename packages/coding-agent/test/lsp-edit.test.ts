import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RemoteHost } from "../src/cloud/remote-host/host.ts";
import { fileVersion } from "../src/core/tools/file-hash.ts";
import { filePathToUri, LspClient } from "../src/modules/pi-lsp-mini/src/client.ts";
import { resetServersCache } from "../src/modules/pi-lsp-mini/src/config.ts";
import { LspManager } from "../src/modules/pi-lsp-mini/src/manager.ts";
import { EDIT } from "../src/modules/pi-lsp-mini/src/schemas.ts";
import { contents, lspTools, project, run } from "./helpers/pi-lsp-tools.ts";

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

function mockRemoteHost(cwd: string, upload: RemoteHost["upload"]): RemoteHost {
	return {
		cwd,
		stat,
		download: vi.fn((file: string) => readFile(file)),
		run: async () => "0\n",
		spawn: vi.fn((command: string, args: string[], options: { cwd: string }) =>
			spawn(command, args, { cwd: options.cwd, stdio: "pipe" }),
		),
		stopProcess: vi.fn(async (child: ChildProcessWithoutNullStreams) => {
			child.kill();
		}),
		upload,
	} as unknown as RemoteHost;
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
		return target;
	});
	const host = mockRemoteHost(cwd, upload);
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
		expect(upload).toHaveBeenCalledWith(file, "parseAll(a)\n", undefined, fileVersion(Buffer.from("parse(a)\n")), [
			cwd,
			cwd,
		]);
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
		return target;
	});
	const host = mockRemoteHost(cwd, upload);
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
		expect(upload).toHaveBeenCalledWith(file, expect.any(String), undefined, expect.any(String), [cwd, cwd]);
		expect(contents(outsideFile)).toBe("parse(a)\n");
	} finally {
		references.mockRestore();
		await shutdown?.();
	}
});

it("previews a delete when apply is omitted", async () => {
	const { cwd, file } = setup("root()\n  parse(a)\n");
	const text = await run(lspTools(), "lsp_edit", cwd, { path: file, line: 2, character: 3, kind: "delete" });
	expect(text).toContain("dry-run");
	expect(text).toContain("delete 'parse'");
	expect(contents(file)).toBe("root()\n  parse(a)\n");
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
