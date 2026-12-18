#!/usr/bin/env node
/**
 * Copies package assets into dist/ (replaces the former shx one-liner).
 *
 * The export-html templates and the webui build are peripheral components
 * controlled by buildconfig.json flavors; a flavor that disables them ships
 * dist/ without them and the runtime reports them as not included. Markdown
 * and PDF export carry no asset tree of their own: their renderers read the
 * session, not files.
 *
 * WebUI uses the same flavor as the CLI bundle. HTML export templates remain
 * in shared dist so the standalone bundler can select them independently.
 */

import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NPM_BUILD_FLAVOR, resolveBuildFlavor } from "../../../scripts/buildconfig.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageDir = join(scriptDir, "..");
const repoRoot = join(packageDir, "..", "..");
const distDir = join(packageDir, "dist");

const { flavor, components } = resolveBuildFlavor(repoRoot, { defaultFlavor: NPM_BUILD_FLAVOR });

function copyTree(sourceDir, targetDir) {
	mkdirSync(targetDir, { recursive: true });
	cpSync(sourceDir, targetDir, { recursive: true });
}

const { components: sharedComponents } = resolveBuildFlavor(repoRoot, { env: {} });
if (sharedComponents["export-html"] !== false) {
	const source = join(packageDir, "src", "core", "export-html");
	const target = join(distDir, "core", "export-html");
	mkdirSync(target, { recursive: true });
	for (const file of ["template.html", "template.css", "template.js"]) {
		copyFileSync(join(source, file), join(target, file));
	}
	copyTree(join(source, "vendor"), join(target, "vendor"));
} else {
	console.log("export-html templates skipped (flavor: %s)", flavor);
}

const installedWebuiDist = join(distDir, "webui");
rmSync(installedWebuiDist, { recursive: true, force: true });
if (components["webui"] !== false) {
	const webuiDist = join(packageDir, "..", "webui", "dist", flavor);
	if (existsSync(join(webuiDist, "index.html"))) {
		copyTree(webuiDist, installedWebuiDist);
	} else {
		// Matched the previous shx behavior: tolerate a missing webui build so
		// partial checkouts can still build the CLI.
		console.warn("webui dist missing, skipped");
	}
} else {
	console.log("webui assets skipped (flavor: %s)", flavor);
}
