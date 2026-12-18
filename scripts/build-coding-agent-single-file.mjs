#!/usr/bin/env node
/**
 * Builds the single-file nanopi.js distribution.
 *
 * One self-contained ESM file, zero runtime dependencies (Node >= 24):
 * - the full CLI graph bundled by esbuild, including jiti and photon's JS
 *   glue (the wasm itself is a runtime sidecar, see below)
 * - package assets (export-html templates, webui, docs, examples,
 *   package.json) embedded as gzip+base64 and extracted to a versioned cache
 *   directory at startup by src/standalone/assets.ts
 * - builtin sidecars for flavors enabling `sidecar/*` (file contents embedded
 *   as gzip+base64 and installed to the agent bin directory with sha256
 *   verification by src/utils/sidecars.ts)
 *
 * Requires the workspace packages to be built first (pnpm run build).
 */

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { gzipSync } from "node:zlib";
import {
	loadBuildConfig,
	readProviderCatalogIds,
	resolveBuildFlavor,
	resolveBuiltinApiIds,
	resolveBuiltinProviderIds,
	validateFlavorModules,
	validateFlavorProviders,
} from "./buildconfig.mjs";
import {
	buildDefines,
	resolveBuildCommit,
	SINGLE_FILE_EXTERNAL_PACKAGES,
	SINGLE_FILE_BANNER,
	selfReferencePlugin,
	validateExternalImports,
} from "./esbuild-shared.mjs";
import { createApiStubPlugin, validateStubs } from "./build-apis.mjs";
import { createNarrowOpenAIClientPlugin, usesNarrowOpenAIClient } from "./build-openai-client.mjs";
import {
	createComponentStubPlugin,
	createGrammarDropPlugin,
	createLazyImportDropPlugin,
	resolveComponentSwitches,
	validateComponentStubExports,
} from "./build-components.mjs";
import { createModuleStubPlugin } from "./build-modules.mjs";
import { httpsProxyAgentNamedExportPlugin } from "./proxy-agent-plugin.mjs";
import { createToolStubPlugin, validateToolSet } from "./build-tools.mjs";
import { readBuiltinModuleNames, resolveModuleBundles } from "./module-registry.mjs";
import { createCompressedO200kPlugin } from "./o200k-compressed.mjs";
import { OAUTH_FLOWS, oauthComponentName, validateOAuthFlowRegistry } from "./oauth-flows.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const codingAgentDir = join(repoRoot, "packages", "coding-agent");
const codingAgentDistDir = join(codingAgentDir, "dist");
const aiDistDir = join(repoRoot, "packages", "ai", "dist");
const tuiNativeDir = join(repoRoot, "packages", "tui", "native");
const defaultOutput = join(codingAgentDir, "binaries", "nanopi.js");

// Build flavors (buildconfig.json) drop peripheral components from the
// embedded assets and, for OAuth flows, from the statically registered
// loaders (see the partial shim below).
const resolved = resolveBuildFlavor(repoRoot);
const { flavor, toolset, toolNames, providers, apis, grammars } = resolved;
const webuiDir = join(repoRoot, "packages", "webui");
const webuiDistDir = join(webuiDir, "dist", flavor);
// The single file never loads disk modules: it keeps jiti external so the
// artifact stays zero-dependency, so the component is off here whatever the
// flavor says.
const components = resolveComponentSwitches({ components: resolved.components, singleFile: true });
// A provider set that ships every catalog has no runtime filter; a set that
// ships none resolves to an empty list and the build keeps no built-in provider.
const builtinProviderIds = resolveBuiltinProviderIds(providers);
// A flavor that names an API set ships only those implementations: models.json
// can reference nothing else, and the other lazy clients stay out of the bundle.
const builtinApiIds = resolveBuiltinApiIds(apis);
validateOAuthFlowRegistry({ repoRoot, components });
// A tool set that names its tools drops the rest of the tool implementations
// from the bundle instead of only filtering them at runtime.
validateToolSet(toolNames);
// Every built-in module is a `module/<name>` component; a flavor can drop one,
// in which case its code stays out of the single file (see build-modules.mjs).
const buildConfig = loadBuildConfig(repoRoot);
validateFlavorModules(repoRoot, readBuiltinModuleNames(repoRoot));
validateFlavorProviders(repoRoot, readProviderCatalogIds(repoRoot), flavor);
const isComponentEnabled = (name) => components[name] !== false;

const outArgs = process.argv.slice(2);
const outIndex = outArgs.indexOf("--out");
const outputFilePath = outIndex !== -1 && outArgs[outIndex + 1] ? resolve(outArgs[outIndex + 1]) : defaultOutput;
const requireFromCodingAgent = createRequire(join(codingAgentDir, "package.json"));

// Optional native accelerators stay external: callers fall back to JavaScript
// when they are absent, which they always are in the single-file distribution.
const allowedExternalPackages = new Set(SINGLE_FILE_EXTERNAL_PACKAGES);

function fail(message) {
	throw new Error(message);
}

function sha256OfPath(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function collectFiles(rootDir, filter = () => true) {
	const files = [];
	const visit = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name === ".DS_Store") continue;
			const fullPath = join(dir, entry.name);
			if (entry.isDirectory()) {
				visit(fullPath);
			} else if (entry.isFile() && filter(fullPath)) {
				files.push(fullPath);
			}
		}
	};
	visit(rootDir);
	return files;
}

function toPosix(path) {
	return path.replaceAll("\\", "/");
}

/**
 * Root files of the embedded package dir. Only `package.json` is embedded: it
 * is the one the CLI reads at startup (version, config dir). README and
 * CHANGELOG are 670 KiB of changelog prose that no runtime path opens; the
 * standalone artifact documents itself through the embedded docs tree, and the
 * npm package still ships both files.
 */
function embeddedPackageFiles() {
	return [join(codingAgentDir, "package.json")];
}

/**
 * A flavor with no asset component left (the `minimal` SKU drops docs,
 * examples, webui and export-html) embeds nothing at all. The extracted tree
 * would be a single package.json, which is worse than the alternative: the
 * runtime falls back to its compiled-in values (VERSION is injected, the
 * app name and config directory have the same defaults package.json carries)
 * and keeps the agent directory the user configured instead of pointing
 * NANOPI_PACKAGE_DIR at a cache tree that holds nothing.
 */
function flavorHasAssets() {
	return ["export-html", "webui", "docs", "examples"].some(isComponentEnabled);
}

/**
 * Embedded package assets: everything config.ts path helpers resolve relative
 * to the package dir. Layout matches the npm package (dist/ plus root files)
 * so NANOPI_PACKAGE_DIR pointing at the extracted tree needs no special cases.
 *
 * The payload is empty when `flavorHasAssets()` says the flavor carries no
 * asset component; the runtime then extracts nothing (see
 * src/standalone/assets.ts).
 */
function buildAssetsPayload() {
	const packageDirFiles = embeddedPackageFiles();
	// [source tree, path inside the extracted package dir]
	const distTrees = [];
	if (isComponentEnabled("export-html")) {
		distTrees.push([join(codingAgentDistDir, "core", "export-html"), join("dist", "core", "export-html")]);
	}
	if (isComponentEnabled("webui")) {
		distTrees.push([webuiDistDir, join("dist", "webui")]);
	}
	const repoTrees = [];
	if (isComponentEnabled("docs")) repoTrees.push([join(codingAgentDir, "docs"), "docs"]);
	if (isComponentEnabled("examples")) repoTrees.push([join(codingAgentDir, "examples"), "examples"]);

	if (!flavorHasAssets()) {
		return { payload: gzipSync(Buffer.from(JSON.stringify({}))).toString("base64"), rawBytes: 0, skipped: true };
	}

	const archive = {};
	for (const filePath of packageDirFiles) {
		if (!existsSync(filePath)) fail(`Bundle asset is missing: ${relative(repoRoot, filePath)}. Build the workspace first.`);
		archive[toPosix(relative(codingAgentDir, filePath))] = readFileSync(filePath).toString("base64");
	}
	for (const [sourceRoot, relativeRoot] of [...distTrees, ...repoTrees]) {
		if (!existsSync(sourceRoot)) fail(`Bundle asset tree is missing: ${relative(repoRoot, sourceRoot)}`);
		for (const filePath of collectFiles(sourceRoot)) {
			archive[toPosix(join(relativeRoot, relative(sourceRoot, filePath)))] = readFileSync(filePath).toString("base64");
		}
	}

	const rawBytes = Object.keys(archive).length;
	const payload = gzipSync(Buffer.from(JSON.stringify(archive))).toString("base64");
	return { payload, rawBytes, skipped: false };
}

/**
 * Sidecar file collection for the builtin payload: content plus a sha256 so
 * the runtime can verify and repair the installed copy without network.
 */
function collectSidecarFiles() {
	// Photon wasm: universal, one file.
	const photonEntry = requireFromCodingAgent.resolve("@silvia-odwyer/photon-node");
	const photonDir = dirname(photonEntry);
	const photonWasmPath = join(photonDir, "photon_rs_bg.wasm");
	if (!existsSync(photonWasmPath)) fail(`photon wasm not found next to ${photonEntry}`);
	const photonVersion = JSON.parse(readFileSync(join(photonDir, "package.json"), "utf8")).version;
	const photonContent = readFileSync(photonWasmPath);
	const photon = {
		info: {
			kind: "photon-wasm",
			tarPath: "package/photon_rs_bg.wasm",
			destPath: "photon/photon_rs_bg.wasm",
			sha256: sha256OfPath(photonWasmPath),
			bytes: photonContent.byteLength,
		},
		version: photonVersion,
		content: photonContent,
	};

	// TUI native prebuilds: one .node file per platform/arch. The sources are
	// shared and the platform is a compile-time flag, so only the prebuild
	// directories carry a platform name.
	const tuiVersion = JSON.parse(readFileSync(join(repoRoot, "packages", "tui", "package.json"), "utf8")).version;
	const tuiFiles = [];
	for (const os of readdirSync(tuiNativeDir)) {
		const prebuildsRoot = join(tuiNativeDir, os, "prebuilds");
		if (!statSync(join(tuiNativeDir, os), { throwIfNoEntry: false })?.isDirectory()) continue;
		if (!existsSync(prebuildsRoot)) continue;
		for (const platformArch of readdirSync(prebuildsRoot)) {
			const [platform, arch] = platformArch.split("-");
			const prebuildDir = join(prebuildsRoot, platformArch);
			for (const fileName of readdirSync(prebuildDir)) {
				if (!fileName.endsWith(".node")) continue;
				const filePath = join(prebuildDir, fileName);
				const content = readFileSync(filePath);
				tuiFiles.push({
					info: {
						kind: "tui-native",
						tarPath: `package/native/${os}/prebuilds/${platformArch}/${fileName}`,
						destPath: `native/tui/native/${os}/prebuilds/${platformArch}/${fileName}`,
						sha256: sha256OfPath(filePath),
						bytes: content.byteLength,
						os: platform,
						arch,
					},
					content,
				});
			}
		}
	}
	if (tuiFiles.length === 0) fail(`no TUI native prebuilds under ${relative(repoRoot, tuiNativeDir)}`);
	return { photon, photonVersion, tuiFiles, tuiVersion };
}

/**
 * Builtin sidecar payload: file contents for flavors enabling `sidecar/*`.
 * Packed as gzip+base64 like the package assets; the runtime installs the
 * platform-matching entries into the agent bin directory with sha256
 * verification. Disabled components resolve to an empty list.
 */
function buildBuiltinSidecars(collected) {
	const files = [];
	if (isComponentEnabled("sidecar/photon-wasm")) {
		files.push({ ...collected.photon.info, content: collected.photon.content.toString("base64") });
	}
	if (isComponentEnabled("sidecar/tui-native")) {
		for (const file of collected.tuiFiles) {
			files.push({ ...file.info, content: file.content.toString("base64") });
		}
	}
	return { payload: gzipSync(Buffer.from(JSON.stringify({ files }))).toString("base64"), count: files.length };
}

const entryPoint = join(codingAgentDistDir, "standalone", "cli.js");
const requiredInputs = [entryPoint, join(codingAgentDistDir, "cli.js")];
for (const required of requiredInputs) {
	if (!existsSync(required)) {
		fail(`Bundle input is missing: ${relative(repoRoot, required)}. Build the workspace packages first.`);
	}
}
if (isComponentEnabled("webui") && !existsSync(join(webuiDistDir, "index.html"))) {
	execFileSync(process.execPath, [join(webuiDir, "scripts", "build.mjs"), "--flavor", flavor], { stdio: "inherit" });
	if (!existsSync(join(webuiDistDir, "index.html"))) fail(`WebUI export is missing for flavor ${flavor}`);
}

const { payload: assetsPayload, rawBytes: assetCount, skipped: assetsSkipped } = buildAssetsPayload();
const collectedSidecars = collectSidecarFiles();
const builtinSidecars = buildBuiltinSidecars(collectedSidecars);
const { name: packageName, version } = JSON.parse(readFileSync(join(codingAgentDir, "package.json"), "utf8"));
// A flavor without assets embeds no package.json, so config.ts (which reads the
// version from the package dir it starts in) needs the version compiled in.
const embedsPackageJson = assetsSkipped === false;
// Same contract as the npm bundle: the single-file artifact has no .git directory
// at runtime, so the commit is baked in at build time.
const buildCommit = resolveBuildCommit(repoRoot);

// OAuth flows disabled by the flavor must not be statically imported either:
// alias the bundled-oauth registration module to a shim registering only the
// enabled flows. load.ts's component guard fails disabled flows cleanly.
const enabledFlows = OAUTH_FLOWS.filter((flow) => isComponentEnabled(oauthComponentName(flow)));
const moduleStubDir = mkdtempSync(join(tmpdir(), "nanopi-module-stubs-"));
const { plugin: moduleStubPlugin, disabled: disabledModules } = createModuleStubPlugin({
	stubDir: moduleStubDir,
	modules: resolveModuleBundles(repoRoot, buildConfig),
	components,
});
const toolStubDir = mkdtempSync(join(tmpdir(), "nanopi-tool-stubs-"));
const { plugin: toolStubPlugin, excluded: excludedTools } = createToolStubPlugin({
	stubDir: toolStubDir,
	toolsSrcDir: join(codingAgentDir, "src", "core", "tools"),
	toolNames,
});
// Components whose module is swapped at resolve time instead of folded at
// runtime: the component's data is a static import, so a dead branch keeps it.
validateComponentStubExports(codingAgentDir);
const { plugin: componentStubPlugin, disabledModules: disabledComponentModules } = createComponentStubPlugin({
	components,
	codingAgentDir,
});
// API implementations and provider catalogs outside the flavor's sets are swapped
// at resolve time: the runtime filters that used to guard them left the lazy
// `import()` of every client SDK and every static catalog import in the graph,
// which is what kept `@google/genai`, the AWS SDK and ~1 MiB of model data in a
// single-endpoint build.
const aiDir = join(repoRoot, "packages", "ai");
validateStubs(aiDir);
const { plugin: apiStubPlugin, disabledApis, disabledProviders } = createApiStubPlugin({
	aiDir,
	apis,
	builtinProviderIds,
});
// An API set that resolves to openai-completions alone carries no use for the
// rest of the `openai` SDK, so the bare specifier resolves to the narrow client
// instead of the package barrel (see scripts/build-openai-client.mjs).
const narrowOpenAIClient = usesNarrowOpenAIClient(builtinApiIds);
const narrowOpenAIClientPlugin = createNarrowOpenAIClientPlugin({
	aiDir,
	mode: "dist",
	enabled: narrowOpenAIClient,
});
// Inline the o200k BPE table as compressed data instead of shipping the raw
// 2.43 MiB JS ranks module (scripts/o200k-compressed.mjs).
const compressedO200k = await createCompressedO200kPlugin({ repoRoot });
const plugins = [
	// The bundled modules import the SDK by package name (see selfReferencePlugin).
	selfReferencePlugin({ packageName: packageName, packageDir: codingAgentDir }),
	narrowOpenAIClientPlugin,
	compressedO200k.plugin,
	apiStubPlugin,
	componentStubPlugin,
	createLazyImportDropPlugin({ components }),
	createGrammarDropPlugin({ excludedGrammars: grammars }),
	moduleStubPlugin,
	toolStubPlugin,
	httpsProxyAgentNamedExportPlugin(repoRoot),
];
let shimDir;
if (enabledFlows.length < OAUTH_FLOWS.length) {
	shimDir = mkdtempSync(join(tmpdir(), "nanopi-bundled-oauth-"));
	const shimPath = join(shimDir, "bundled-oauth.mjs");
	const shimLines = [
		`import { registerBundledOAuthFlowLoaders } from ${JSON.stringify(join(aiDistDir, "auth", "oauth", "load.js"))};`,
	];
	// Imports are emitted per module while the registry names every flow.
	const enabledFlowModules = [...new Set(enabledFlows.map((flow) => flow.module))];
	for (const moduleName of enabledFlowModules) {
		const exports = enabledFlows
			.filter((flow) => flow.module === moduleName)
			.map((flow) => flow.exportName)
			.join(", ");
		shimLines.push(
			`import { ${exports} } from ${JSON.stringify(join(aiDistDir, "auth", "oauth", `${moduleName}.js`))};`,
		);
	}
	shimLines.push("registerBundledOAuthFlowLoaders({");
	for (const flow of enabledFlows) shimLines.push(`\t${flow.loader}: () => ${flow.exportName},`);
	shimLines.push("});");
	shimLines.push("export function registerBundledOAuthFlows() {}");
	writeFileSync(shimPath, `${shimLines.join("\n")}\n`);
	plugins.unshift({
		name: "partial-bundled-oauth",
		setup(build) {
			build.onResolve({ filter: /^@nanopi\/pi-ai\/bundled-oauth$/ }, () => ({ path: shimPath }));
		},
	});
}

let result;
// NANOPI_BUILD_METAFILE_DIR: diagnostics hook for size work. When set, the build
// writes its esbuild metafile next to the given directory so per-package and
// per-dependency byte counts can be attributed without another build variant.
const metafileOutDir = process.env.NANOPI_BUILD_METAFILE_DIR;
try {
	result = await build({
		absWorkingDir: repoRoot,
		banner: SINGLE_FILE_BANNER,
		bundle: true,
		define: {
			...buildDefines({ flavor, components, toolset, toolNames, builtinProviderIds, builtinApiIds, excludedGrammars: grammars, buildCommit }),
			// Single-file specifics: the embedded assets and sidecars, the version
			// of the artifact, and the flag that tells the runtime it is the
			// standalone build.
			NANOPI_SINGLE_FILE: "true",
			NANOPI_SINGLE_FILE_ASSETS: embedsPackageJson ? JSON.stringify(assetsPayload) : "undefined",
			NANOPI_SINGLE_FILE_VERSION: JSON.stringify(version),
			NANOPI_SINGLE_FILE_VERSION_FALLBACK: embedsPackageJson ? "undefined" : JSON.stringify(version),
			NANOPI_BUILTIN_SIDECARS: JSON.stringify(builtinSidecars.payload),
		},
		entryPoints: [entryPoint],
		external: Array.from(allowedExternalPackages),
		format: "esm",
		legalComments: "none",
		logLevel: "warning",
		metafile: true,
		minifyIdentifiers: true,
		minifySyntax: true,
		minifyWhitespace: true,
		outfile: outputFilePath,
		platform: "node",
		plugins,
		sourcemap: false,
		splitting: false,
		target: "node24",
		// Do not apply the monorepo's source-oriented path aliases while bundling
		// compiled output; resolve the same package entries as an installed package.
		tsconfigRaw: { compilerOptions: {} },
	});
} finally {
	if (shimDir) rmSync(shimDir, { recursive: true, force: true });
	rmSync(moduleStubDir, { recursive: true, force: true });
	rmSync(toolStubDir, { recursive: true, force: true });
}

if (metafileOutDir) {
	mkdirSync(metafileOutDir, { recursive: true });
	writeFileSync(join(metafileOutDir, `${flavor}.metafile.json`), JSON.stringify(result.metafile));
	const meta = result.metafile;
	const byPackage = new Map();
	for (const [input, info] of Object.entries(meta.inputs)) {
		const match = /node_modules\/\.pnpm\/([^/]+)\//.exec(input) ?? /node_modules\/([^/]+)\//.exec(input);
		const key = match ? match[1] : input.startsWith("packages/") ? input.split("/").slice(0, 2).join("/") : "(repo)";
		byPackage.set(key, (byPackage.get(key) ?? 0) + (info.bytes ?? 0));
	}
	const top = [...byPackage.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
	for (const [name, bytes] of top) console.log(`  input ${name}: ${(bytes / 1024).toFixed(0)} KiB`);
}

validateExternalImports([result.metafile], allowedExternalPackages);

// esbuild hoists the entry's shebang to the first line; verify it survived.
const bundlePath = resolve(repoRoot, Object.keys(result.metafile.outputs)[0]);
const bundleSource = readFileSync(bundlePath, "utf8");
if (!bundleSource.startsWith("#!")) fail("bundle is missing its shebang line");
chmodSync(outputFilePath, 0o755);

const mib = (bytes) => (bytes / (1024 * 1024)).toFixed(1);
const outputBytes = statSync(outputFilePath).size;
console.log(
	`Built ${relative(repoRoot, outputFilePath)} (${mib(outputBytes)} MiB, flavor: ${flavor}, toolset: ${toolset}` +
		(excludedTools.length > 0 ? `, excluded tools: ${excludedTools.join(", ")}` : "") +
		(disabledModules.length > 0 ? `, excluded modules: ${disabledModules.join(", ")}` : "") +
		(disabledComponentModules.length > 0 ? `, stubbed: ${disabledComponentModules.join(", ")}` : "") +
		(narrowOpenAIClient ? ", narrow openai client" : "") +
		(disabledApis.length > 0 ? `, stubbed APIs: ${disabledApis.length}` : "") +
		(disabledProviders.length > 0 ? `, stubbed catalogs: ${disabledProviders.length}` : "") +
		")",
);
console.log(
	`  embedded assets: ${assetsSkipped ? "none (no asset component in this flavor)" : `${assetCount} files, ${mib(assetsPayload.length * 0.75)} MiB packed`}; builtin sidecars: ${builtinSidecars.count} files (${mib(builtinSidecars.payload.length * 0.75)} MiB packed)`,
);
console.log(
	`  o200k table: ${compressedO200k.ranks} ranks, ${mib(compressedO200k.rawBytes)} MiB raw -> ${mib(compressedO200k.payloadBytes)} MiB packed (brotli+base64)`,
);

