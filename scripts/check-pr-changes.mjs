#!/usr/bin/env node

// Route PR checks by changed file extension (Issue #1073).
//
// Usage:
//   node scripts/check-pr-changes.mjs [--base <ref>] [--head <ref>]
//
//   .yml / .yaml       -> YAML syntax check ("lint yaml/json")
//   GitHub workflows   -> scripts/lint-workflows.mjs on changed workflows only
//   .js / .mjs         -> biome check via scripts/biome/js-config.json
//   .ts / .tsx         -> pnpm run build + pnpm run check + node ./test.mjs
//
// Docs-only or other PRs with no matched files pass without a full build.
// Dependencies and model catalogs must already be installed by the caller.
//
// Environment overrides:
//   PR_CHANGED_FILES      newline-separated path list; skips git diff
//   PR_BASE_REF, PR_HEAD_REF  override the git range (default: origin/main...HEAD)

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { parseChangedPaths, routeChangedFiles } from "./pr-changes-route.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = process.env.PR_WORKSPACE ?? join(scriptDir, "..");
const workflowLint = join(scriptDir, "lint-workflows.mjs");
const jsBiomeConfig = join(scriptDir, "biome", "js-config.json");

const argv = process.argv.slice(2);
const options = {
	base: process.env.PR_BASE_REF ?? "origin/main",
	head: process.env.PR_HEAD_REF ?? "HEAD",
};
for (let i = 0; i < argv.length; i += 1) {
	if (argv[i] === "--base" && argv[i + 1]) options.base = argv[++i];
	else if (argv[i] === "--head" && argv[i + 1]) options.head = argv[++i];
	else {
		console.error(`unknown argument: ${argv[i]}`);
		process.exit(2);
	}
}

function fail(message) {
	console.error(message);
	process.exit(1);
}

function changedFiles() {
	if (process.env.PR_CHANGED_FILES !== undefined) {
		return { files: process.env.PR_CHANGED_FILES.split("\n").map((path) => path.trim()), removedFiles: [] };
	}
	// CNB passes SHAs, which a shallow checkout may not have as local objects.
	// Fetch both sides from origin first; an already-complete checkout or an
	// offline local run falls back to whatever objects are already present.
	for (const ref of [options.base, options.head]) {
		spawnSync("git", ["fetch", "--quiet", "origin", ref], { cwd: repoRoot, encoding: "utf8" });
	}
	const result = spawnSync(
		"git",
		["diff", "--name-status", "-z", "--find-renames", "--diff-filter=ACDMRT", `${options.base}...${options.head}`],
		{ cwd: repoRoot, encoding: "utf8" },
	);
	if (result.status !== 0) fail(`git diff failed: ${result.stderr.trim()}`);
	return parseChangedPaths(result.stdout);
}

function run(command, args) {
	console.log(`+ ${command} ${args.join(" ")}`);
	return spawnSync(command, args, { cwd: repoRoot, stdio: "inherit" }).status === 0;
}

function lintYamlAsJson(paths) {
	let errors = 0;
	for (const path of paths) {
		let text;
		try {
			text = readFileSync(join(repoRoot, path), "utf8");
		} catch {
			console.error(`${path}: cannot read file`);
			errors += 1;
			continue;
		}
		const document = parseDocument(text, { uniqueKeys: true, strict: true });
		for (const error of document.errors) {
			console.error(`${path}: ${error.message}`);
			errors += 1;
		}
	}
	return errors;
}

const { files, removedFiles } = changedFiles();
const route = routeChangedFiles(files, removedFiles);
let failures = 0;

if (route.yamlFiles.length > 0) {
	failures += lintYamlAsJson(route.yamlFiles);
	if (route.workflowFiles.length > 0 && process.env.PR_SKIP_WORKFLOW_LINT !== "1") {
		if (!run(process.execPath, [workflowLint, "--quiet", ...route.workflowFiles])) failures += 1;
	}
}

if (route.jsFiles.length > 0) {
	if (
		!run("pnpm", ["exec", "biome", "check", "--config-path", jsBiomeConfig, "--error-on-warnings", ...route.jsFiles])
	) {
		failures += 1;
	}
}

if (route.fullChecks) {
	for (const [command, args] of [
		["pnpm", ["run", "build"]],
		["pnpm", ["run", "check"]],
		["node", ["./test.mjs"]],
	]) {
		if (!run(command, args)) failures += 1;
	}
}

if (failures > 0) fail(`PR check failed with ${failures} error(s).`);
process.stdout.write(`PR check ok: ${route.files.length} changed file(s) routed.\n`);
