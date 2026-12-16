import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ASSETS_COMPLETE_MARKER, installEmbeddedAssets } from "../src/standalone/assets.ts";
import { type BuiltinSidecarFile, installBuiltinSidecarFiles } from "../src/utils/sidecars.ts";

let testRoot: string;

beforeAll(() => {
	testRoot = mkdtempSync(join(tmpdir(), "nanopi-standalone-test-"));
});

afterAll(() => {
	rmSync(testRoot, { recursive: true, force: true });
});

function makeAssetsPayload(files: Record<string, string>): string {
	return gzipSync(Buffer.from(JSON.stringify(files))).toString("base64");
}

describe("installEmbeddedAssets", () => {
	it("keeps installed assets available across launches of different builds", () => {
		const webuiPath = "dist/webui/index.html";
		const full = makeAssetsPayload({ [webuiPath]: Buffer.from("<html>full</html>").toString("base64") });
		const base = makeAssetsPayload({ "package.json": Buffer.from('{"version":"1.2.3"}').toString("base64") });
		const active = installEmbeddedAssets(testRoot, "1.2.3", full);
		const otherBuild = installEmbeddedAssets(testRoot, "1.2.3", base);
		const otherVersion = installEmbeddedAssets(testRoot, "1.2.4", full);
		expect(new Set([active, otherBuild, otherVersion]).size).toBe(3);
		expect(dirname(active)).not.toBe(join(testRoot, "nanopi", "standalone"));
		expect(readFileSync(join(active, webuiPath), "utf8")).toBe("<html>full</html>");
		expect(readFileSync(join(otherBuild, "package.json"), "utf8")).toBe('{"version":"1.2.3"}');
		expect(existsSync(join(active, ASSETS_COMPLETE_MARKER))).toBe(true);
	});

	it("reuses just the tree for the exact payload", () => {
		const archive = makeAssetsPayload({ "a.txt": Buffer.from("a").toString("base64") });
		const target = installEmbeddedAssets(testRoot, "1.2.3", archive);
		writeFileSync(join(target, "marker.txt"), "keep");
		expect(installEmbeddedAssets(testRoot, "1.2.3", archive)).toBe(target);
		expect(readFileSync(join(target, "marker.txt"), "utf8")).toBe("keep");
	});
});

describe("installBuiltinSidecarFiles", () => {
	function builtinFor(content: Buffer, overrides: Partial<BuiltinSidecarFile> = {}): BuiltinSidecarFile {
		return {
			kind: "tui-native",
			destPath: "native/tui/test.node",
			sha256: createHash("sha256").update(content).digest("hex"),
			bytes: content.byteLength,
			content: content.toString("base64"),
			...overrides,
		};
	}

	it("installs embedded files with matching checksums", () => {
		const content = Buffer.from("node-bytes");
		const binDir = join(testRoot, "builtin-ok");
		installBuiltinSidecarFiles([builtinFor(content)], binDir);
		expect(readFileSync(join(binDir, "native", "tui", "test.node"))).toEqual(content);
	});

	it("skips files that are already installed", () => {
		const content = Buffer.from("node-bytes");
		const binDir = join(testRoot, "builtin-skip");
		installBuiltinSidecarFiles([builtinFor(content)], binDir);
		const target = join(binDir, "native", "tui", "test.node");
		writeFileSync(target, content);
		installBuiltinSidecarFiles([builtinFor(content)], binDir);
		expect(readFileSync(target)).toEqual(content);
	});

	it("overwrites files whose installed checksum differs", () => {
		const content = Buffer.from("node-bytes");
		const binDir = join(testRoot, "builtin-repair");
		mkdirSync(join(binDir, "native", "tui"), { recursive: true });
		writeFileSync(join(binDir, "native", "tui", "test.node"), Buffer.from("stale-bytes!"));
		installBuiltinSidecarFiles([builtinFor(content)], binDir);
		expect(readFileSync(join(binDir, "native", "tui", "test.node"))).toEqual(content);
	});

	it("skips files for other platforms", () => {
		const otherOs = process.platform === "linux" ? "darwin" : "linux";
		const binDir = join(testRoot, "builtin-platform");
		installBuiltinSidecarFiles([builtinFor(Buffer.from("x"), { os: otherOs })], binDir);
		expect(existsSync(join(binDir, "native", "tui", "test.node"))).toBe(false);
	});

	it("rejects embedded files whose checksum does not match", () => {
		const binDir = join(testRoot, "builtin-mismatch");
		const file = builtinFor(Buffer.from("node-bytes"));
		file.content = Buffer.from("node-bytez").toString("base64");
		expect(() => installBuiltinSidecarFiles([file], binDir)).toThrow(/checksum mismatch/);
		expect(existsSync(join(binDir, "native", "tui", "test.node"))).toBe(false);
	});
});
