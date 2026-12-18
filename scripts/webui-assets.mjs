import { execFileSync } from "node:child_process";
import { cpSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";

export function webuiExportDir(repoRoot, flavor) {
	return join(repoRoot, "packages", "webui", "dist", flavor);
}

export function ensureWebuiExport(repoRoot, flavor) {
	const directory = webuiExportDir(repoRoot, flavor);
	if (!existsSync(join(directory, "index.html"))) {
		const build = join(repoRoot, "packages", "webui", "scripts", "build.mjs");
		execFileSync(process.execPath, [build, "--flavor", flavor], { stdio: "inherit" });
		if (!existsSync(join(directory, "index.html"))) throw new Error(`WebUI export is missing for flavor ${flavor}`);
	}
	return directory;
}

/** Replace installed assets only after the matching export is available. */
export function syncPackagedWebui(repoRoot, target, flavor, { enabled, required = false }) {
	const source = enabled ? webuiExportDir(repoRoot, flavor) : undefined;
	if (source && required) ensureWebuiExport(repoRoot, flavor);
	rmSync(target, { recursive: true, force: true });
	if (!source) return;
	if (!existsSync(join(source, "index.html"))) {
		console.warn("webui dist missing, skipped (flavor: %s)", flavor);
		return;
	}
	cpSync(source, target, { recursive: true });
}
