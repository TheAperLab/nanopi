#!/usr/bin/env node
/**
 * Materializes the generated model catalogs when a checkout does not have them.
 *
 * `packages/ai/src/models.generated.ts`, the `*.models.ts` shards and
 * `packages/ai/src/providers/data/` are gitignored build products: every
 * `pnpm run build` regenerates them, so a checkout that never built has none,
 * and type checking then fails with unrelated-looking errors in every consumer.
 * The root scripts call this before the steps that need the catalogs instead of
 * asking every caller to remember an extra command.
 *
 * "Missing" covers two states. Files that are not there at all, and a catalog a
 * narrower build flavor left behind: that one is complete and self-consistent
 * (see `findMissingShardNames`), so every catalog-shaped check passes on it
 * while `all.ts` imports shards it never wrote. The check is the checked-in
 * imports, not the catalog's own aggregator, because the aggregator records the
 * same narrow set the run wrote.
 *
 * Regeneration deliberately drops `NANOPI_BUILD_FLAVOR`. The checked-in source
 * imports every provider module, so a flavored rerun would write only that
 * flavor's shards and leave the same ones missing: `ensure` would exit 0 and
 * `tsc` would still report one TS2307 per omitted provider.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findMissingShardNames } from "./model-data.ts";

/** Mirrors `BUILD_FLAVOR_ENV` in scripts/buildconfig.mjs, which is plain JS with no types. */
export const BUILD_FLAVOR_ENV = "NANOPI_BUILD_FLAVOR";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Environment for the regenerator: the caller's environment with any build
 * flavor removed, so it writes every built-in catalog rather than only the
 * flavor's subset.
 */
export function generatorEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return { ...env, [BUILD_FLAVOR_ENV]: "" };
}

/** Regenerates missing catalogs. Returns the generator's exit status (0 when nothing was missing). */
export function ensureModelCatalogs(root: string): number {
	const required = [join(root, "src", "models.generated.ts"), join(root, "src", "providers", "data", ".manifest.json")];
	const missingFiles = required.filter((path) => !existsSync(path));
	const missingShards = findMissingShardNames(root);

	if (missingFiles.length === 0 && missingShards.length === 0) return 0;

	console.error(
		missingFiles.length > 0
			? "Generating model catalogs (generated, gitignored, missing in this checkout)..."
			: `Generating model catalogs (${missingShards.length} imported provider shard(s) are missing: ${missingShards.join(", ")})...`,
	);
	const result = spawnSync(
		process.execPath,
		[
			"--import",
			join(root, "..", "..", "ts-import.mjs"),
			join(root, "scripts", "generate-models.ts"),
			"--strict",
		],
		{ cwd: root, stdio: "inherit", env: generatorEnv() },
	);
	return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	process.exit(ensureModelCatalogs(packageRoot));
}
