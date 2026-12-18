#!/usr/bin/env node

// Builds the static webui export for a build flavor. The flavor's component map
// is inlined as NEXT_PUBLIC_NANOPI_BUILD_COMPONENTS so the client bundle can
// turn off plugin-only UI (editor context, @terminal, open-in-editor) outside
// the plugin SKU.

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NPM_BUILD_FLAVOR, resolveBuildFlavor } from "../../../scripts/buildconfig.mjs";

const webuiDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(webuiDir, "..", "..");
const { flavor, components } = resolveBuildFlavor(repoRoot, { defaultFlavor: NPM_BUILD_FLAVOR });
const require = createRequire(import.meta.url);
const nextBin = join(dirname(require.resolve("next/package.json")), "dist", "bin", "next");

function run(step, args, env = process.env) {
	console.log(`> ${step}`);
	const result = spawnSync(process.execPath, args, { cwd: webuiDir, env, stdio: "inherit" });
	if (result.status !== 0) process.exit(result.status ?? 1);
}

const env = {
	...process.env,
	NEXT_PUBLIC_NANOPI_BUILD_COMPONENTS: JSON.stringify(components),
	NANOPI_WEBUI_EXPORT_DIR: `out/${flavor}`,
};
run(`Building webui (flavor: ${flavor})`, [nextBin, "build"], env);
run("Copying webui static export", [join(webuiDir, "scripts", "export-dist.mjs"), flavor]);
