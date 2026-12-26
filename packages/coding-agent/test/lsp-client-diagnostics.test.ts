import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as NodeUrl from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { LspClient } from "../src/modules/pi-lsp-mini/src/client.ts";
import { FAKE_SERVER } from "./helpers/pi-lsp-tools.ts";

const windowsFile = vi.hoisted(() => "C:\\repo\\example #1.ts");

vi.mock("node:url", async (load) => {
	const actual = await load<typeof NodeUrl>();
	return {
		...actual,
		pathToFileURL: (file: string) => actual.pathToFileURL(file, file === windowsFile ? { windows: true } : undefined),
		fileURLToPath: (uri: URL | string) =>
			actual.fileURLToPath(uri, String(uri) === "file:///C:/repo/example%20%231.ts" ? { windows: true } : undefined),
	};
});

afterEach(() => {
	vi.unstubAllEnvs();
});

it("keeps a delayed first report across identical opens and rejects reports before an edit", async () => {
	vi.stubEnv("FAKE_LSP_STALE", "1");
	vi.stubEnv("FAKE_LSP_DELAY_MS", "200");
	const cwd = tmpdir();
	const unchanged = join(cwd, "unchanged.ts");
	const changed = join(cwd, "changed.ts");
	const control = join(cwd, "control.ts");
	const published = vi.fn();
	const client = new LspClient(
		{ id: "fake", command: process.execPath },
		cwd,
		{ bin: process.execPath, args: [FAKE_SERVER] },
		published,
	);
	try {
		await client.openOrChange(unchanged, "typescript", "UP TO 1");
		await client.openOrChange(changed, "typescript", "UP TO 1");
		const sameText = await client.openOrChange(unchanged, "typescript", "UP TO 1");
		const edited = await client.openOrChange(changed, "typescript", "clean");
		await client.openOrChange(control, "typescript", "clean");

		await vi.waitFor(() => expect(published).toHaveBeenCalledWith(control, []));
		expect(client.diagnosticsFor(sameText)).toMatchObject([{ message: "error from version 1" }]);
		expect(client.diagnosticsFor(edited)).toBeUndefined();
		expect(published).not.toHaveBeenCalledWith(changed, expect.anything());
	} finally {
		await client.shutdown();
	}
});

it("matches Windows diagnostics to the open document using a standard file URI", async () => {
	const client = new LspClient(
		{ id: "fake", command: process.execPath },
		tmpdir(),
		{ bin: process.execPath, args: [FAKE_SERVER] },
		() => undefined,
	);
	try {
		const document = await client.openOrChange(windowsFile, "typescript", "UP TO 1");
		expect(document.file).toBe(windowsFile);
		expect(document.uri).toBe("file:///C:/repo/example%20%231.ts");
		await vi.waitFor(() => {
			expect(client.diagnosticsFor(document)).toMatchObject([{ message: "error from version 1" }]);
		});
	} finally {
		await client.shutdown();
	}
});
