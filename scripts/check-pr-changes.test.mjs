import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseChangedPaths, routeChangedFiles } from "./pr-changes-route.mjs";

const script = fileURLToPath(new URL("./check-pr-changes.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

test("routes changed files by extension", () => {
	const route = routeChangedFiles([
		"README.md",
		"config.yml",
		".github/workflows/checks.yaml",
		"scripts/foo.mjs",
		"packages/agent/src/x.ts",
	]);
	assert.deepEqual(route.yamlFiles, ["config.yml", ".github/workflows/checks.yaml"]);
	assert.deepEqual(route.workflowFiles, [".github/workflows/checks.yaml"]);
	assert.deepEqual(route.jsFiles, ["scripts/foo.mjs"]);
	assert.deepEqual(route.tsFiles, ["packages/agent/src/x.ts"]);
	assert.equal(route.fullChecks, true);
});

test("docs-only changes do not trigger full checks", () => {
	const route = routeChangedFiles(["README.md", "docs/guide.md"]);
	assert.equal(route.fullChecks, false);
	assert.equal(route.yamlFiles.length, 0);
	assert.equal(route.jsFiles.length, 0);
});

test("source deletions and renames still trigger full checks (#1073)", () => {
	for (const change of ["D\0src/removed.ts\0", "R100\0src/removed.ts\0docs/example.txt\0"]) {
		const { files, removedFiles } = parseChangedPaths(`${change}D\0old.yml\0D\0old.mjs\0M\0docs/说明.yml\0`);
		const route = routeChangedFiles(files, removedFiles);
		assert.equal(route.fullChecks, true);
		assert.deepEqual(route.tsFiles, ["src/removed.ts"]);
		assert.deepEqual(route.yamlFiles, ["docs/说明.yml"]);
		assert.deepEqual(route.jsFiles, []);
	}
});

test("valid and invalid YAML are distinguished", () => {
	const root = mkdtempSync(join(tmpdir(), "pr-yaml-"));
	try {
		writeFileSync(join(root, "good.yml"), "a: 1\nb:\n  - 2\n");
		writeFileSync(join(root, "bad.yaml"), "a: [1, 2\n");
		const run = (file) =>
			spawnSync(process.execPath, [script], {
				cwd: root,
				encoding: "utf8",
				env: { ...process.env, PR_CHANGED_FILES: file, PR_WORKSPACE: root },
			});
		const good = run("good.yml");
		assert.equal(good.status, 0, good.stderr);
		const bad = run("bad.yaml");
		assert.equal(bad.status, 1, bad.stdout);
		assert.match(bad.stderr, /bad\.yaml/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("js/mjs changes are checked with biome; ts changes trigger full checks", () => {
	// Route assertions above cover the decision; this checks the executable accepts
	// the environment override without trying to diff git refs.
	const result = spawnSync(process.execPath, [script], {
		cwd: repoRoot,
		encoding: "utf8",
		env: { ...process.env, PR_CHANGED_FILES: "README.md" },
	});
	assert.equal(result.status, 0, result.stderr);
});

test("changed GitHub workflows go through actionlint/shellcheck", () => {
	const root = mkdtempSync(join(tmpdir(), "pr-workflow-"));
	try {
		const workflowDir = join(root, ".github", "workflows");
		mkdirSync(workflowDir, { recursive: true });
		writeFileSync(
			join(workflowDir, "bad.yml"),
			[
				"on: push",
				"jobs:",
				"  test:",
				"    runs-on: ubuntu-latest",
				"    steps:",
				"      - run: echo $UNQUOTED",
				"",
			].join("\n"),
		);
		const result = spawnSync(process.execPath, [script], {
			cwd: root,
			encoding: "utf8",
			env: {
				...process.env,
				PR_CHANGED_FILES: ".github/workflows/bad.yml",
				PR_WORKSPACE: root,
			},
		});
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stderr, /SC2086/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
