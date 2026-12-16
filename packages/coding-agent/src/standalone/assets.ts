import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

/**
 * Single-file bundle bootstrap: extract embedded package assets. config.ts
 * resolves the package directory at module init, so this must use Node
 * builtins only and set NANOPI_PACKAGE_DIR before anything imports config.ts.
 */
declare const NANOPI_SINGLE_FILE: boolean | undefined;
declare const NANOPI_SINGLE_FILE_ASSETS: string | undefined;
declare const NANOPI_SINGLE_FILE_VERSION: string | undefined;

export const ASSETS_COMPLETE_MARKER = ".complete";

export function isSingleNodeFileRuntime(): boolean {
	return typeof NANOPI_SINGLE_FILE !== "undefined" && NANOPI_SINGLE_FILE;
}

function getCacheRoot(): string {
	return process.env.XDG_CACHE_HOME || process.env.LOCALAPPDATA || join(homedir(), ".cache");
}

/**
 * Publish one immutable tree. Two SKUs with the same version can carry different
 * assets, and a running process may still open files from an earlier tree.
 */
export function installEmbeddedAssets(cacheRoot: string, version: string, payloadBase64: string): string {
	// Older releases prune unrecognized directories inside `standalone` at startup.
	const root = join(cacheRoot, "nanopi", "standalone-assets");
	const hash = createHash("sha256").update(payloadBase64).digest("hex");
	const target = join(root, `${version}-${hash}`);
	const complete = join(target, ASSETS_COMPLETE_MARKER);
	if (existsSync(complete)) return target;

	const archive = JSON.parse(gunzipSync(Buffer.from(payloadBase64, "base64")).toString("utf8")) as Record<
		string,
		string
	>;
	mkdirSync(root, { recursive: true });
	const staging = mkdtempSync(join(root, ".extract-"));
	try {
		for (const [relativePath, contentBase64] of Object.entries(archive)) {
			const destination = join(staging, relativePath);
			mkdirSync(dirname(destination), { recursive: true });
			writeFileSync(destination, Buffer.from(contentBase64, "base64"));
		}
		writeFileSync(join(staging, ASSETS_COMPLETE_MARKER), "");
		try {
			renameSync(staging, target);
		} catch (error) {
			// Only accept a concurrent publisher of this exact tree.
			if (!existsSync(complete)) throw error;
		}
		return target;
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

function bootstrapEmbeddedAssets(): void {
	if (process.env.NANOPI_PACKAGE_DIR !== undefined) return;
	const version = NANOPI_SINGLE_FILE_VERSION;
	const payload = NANOPI_SINGLE_FILE_ASSETS;
	if (typeof version !== "string" || typeof payload !== "string") return;
	try {
		process.env.NANOPI_PACKAGE_DIR = installEmbeddedAssets(getCacheRoot(), version, payload);
	} catch {
		// Assets stay missing: webui reports its assets as missing instead of crashing the CLI.
	}
}

function bootstrapSidecarRoot(): void {
	// Mirrors getAgentDir()/getBinDir() in config.ts, which cannot be imported here.
	const agentDir = process.env.NANOPI_CODING_AGENT_DIR ?? join(homedir(), ".nanopi", "agent");
	process.env.NANOPI_TUI_NATIVE_ROOT ??= join(agentDir, "bin", "native", "tui");
}

if (isSingleNodeFileRuntime()) {
	bootstrapEmbeddedAssets();
	bootstrapSidecarRoot();
}
