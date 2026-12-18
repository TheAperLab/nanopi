import { strictEqual, throws } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	createComponentStubPlugin,
	createGrammarDropPlugin,
	createLazyImportDropPlugin,
	resolveComponentSwitches,
	validateComponentStubExports,
} from "./build-components.mjs";

const tempDirs = [];

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "nanopi-component-stubs-test-"));
	tempDirs.push(dir);
	return dir;
}

const JITI_LOADER_EXPORTS = "export function loadDiskModules(): Promise<void> {\n\treturn Promise.resolve();\n}\n";

/** A coding-agent source + dist pair with each component module and its stand-in. */
function fixture({
	stubSource = "export function highlight(code: string): string { return code; }\n",
	completionModuleSource,
	completionStubSource,
} = {}) {
	const dir = tempDir();
	mkdirSync(join(dir, "src/utils"), { recursive: true });
	mkdirSync(join(dir, "dist/utils"), { recursive: true });
	mkdirSync(join(dir, "dist/modes/interactive/theme"), { recursive: true });
	writeFileSync(
		join(dir, "src/utils/syntax-highlight.ts"),
		"export function highlight(code: string): string { return code; }\n",
	);
	writeFileSync(join(dir, "src/utils/syntax-highlight-disabled.ts"), stubSource);
	writeFileSync(join(dir, "dist/utils/syntax-highlight.ts"), "export function highlight(code) { return code; }\n");
	writeFileSync(join(dir, "dist/utils/syntax-highlight.js"), "export function highlight(code) { return code; }\n");
	writeFileSync(join(dir, "dist/utils/syntax-highlight-disabled.ts"), stubSource);
	writeFileSync(
		join(dir, "dist/utils/syntax-highlight-disabled.js"),
		"export function highlight(code) { return code; }\n",
	);
	writeFileSync(join(dir, "dist/modes/interactive/theme/theme.js"), "");
	// Every component module needs a module + stub pair in the fixture.
	mkdirSync(join(dir, "src/core/modules"), { recursive: true });
	writeFileSync(join(dir, "src/core/modules/jiti-loader.ts"), JITI_LOADER_EXPORTS);
	writeFileSync(join(dir, "src/core/modules/jiti-loader-disabled.ts"), JITI_LOADER_EXPORTS);
	for (const component of ["export-markdown"]) {
		mkdirSync(join(dir, "src/core", component), { recursive: true });
		const source = "export function run(): string {\n\treturn '';\n}\n";
		writeFileSync(join(dir, "src/core", component, "index.ts"), source);
		writeFileSync(join(dir, "src/core", component, "index-disabled.ts"), source);
	}
	// The two components an importer reaches by file, not by folder.
	mkdirSync(join(dir, "src/cli"), { recursive: true });
	mkdirSync(join(dir, "dist/cli"), { recursive: true });
	mkdirSync(join(dir, "dist/core"), { recursive: true });
	const cloudSource = "export async function runCloudCommand(): Promise<void> {}\n";
	writeFileSync(join(dir, "src/cli/cloud-command.ts"), cloudSource);
	writeFileSync(join(dir, "src/cli/cloud-command-disabled.ts"), cloudSource);
	writeFileSync(join(dir, "dist/cli/cloud-command.js"), cloudSource);
	writeFileSync(join(dir, "dist/cli/cloud-command-disabled.js"), cloudSource);
	const completionSource = completionModuleSource ?? "export async function completeInline(): Promise<void> {}\n";
	const completionStub = completionStubSource ?? completionSource;
	mkdirSync(join(dir, "src/inline-completion"), { recursive: true });
	mkdirSync(join(dir, "dist/inline-completion"), { recursive: true });
	writeFileSync(join(dir, "src/inline-completion/index.ts"), completionSource);
	writeFileSync(join(dir, "src/inline-completion/index-disabled.ts"), completionStub);
	writeFileSync(join(dir, "dist/inline-completion/index.js"), completionSource);
	writeFileSync(join(dir, "dist/inline-completion/index-disabled.js"), completionSource);
	mkdirSync(join(dir, "src/modes/webui"), { recursive: true });
	const pluginSource = "export function createEditorPlugin(): unknown {\n\treturn {};\n}\n";
	writeFileSync(join(dir, "src/modes/webui/editor-plugin.ts"), pluginSource);
	writeFileSync(join(dir, "src/modes/webui/editor-plugin-disabled.ts"), pluginSource);
	const webuiSource = "export const DEFAULT_WEBUI_PORT = 5335;\n";
	writeFileSync(join(dir, "src/modes/webui/webui-server.ts"), webuiSource);
	writeFileSync(join(dir, "src/modes/webui/webui-server-disabled.ts"), webuiSource);
	mkdirSync(join(dir, "src/core/export-html"), { recursive: true });
	const htmlSource = "export function exportFromFile(): Promise<void> {\n\treturn Promise.resolve();\n}\n";
	writeFileSync(join(dir, "src/core/export-html/index.ts"), htmlSource);
	writeFileSync(join(dir, "src/core/export-html/index-disabled.ts"), htmlSource);
	const rendererSource = "export function createToolHtmlRenderer(): unknown {\n\treturn {};\n}\n";
	writeFileSync(join(dir, "src/core/export-html/tool-renderer.ts"), rendererSource);
	writeFileSync(join(dir, "src/core/export-html/tool-renderer-disabled.ts"), rendererSource);
	const embeddedSource = "export const EMBEDDED_CODE_ENABLED = false;\n";
	writeFileSync(join(dir, "src/utils/shell-embedded-code.ts"), embeddedSource);
	writeFileSync(join(dir, "src/utils/shell-embedded-code-disabled.ts"), embeddedSource);
	return dir;
}

function resolveWith(plugin, args) {
	let handler;
	plugin.setup({ onResolve: (_options, callback) => (handler = callback) });
	return handler === undefined ? undefined : handler(args);
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("validateComponentStubExports", () => {
	it("accepts a stub that exports every name of its module", () => {
		validateComponentStubExports(fixture());
	});

	it("keeps the checked-in coding-agent stubs in step with their modules", () => {
		// A pr that adds an export to a component module has to mirror it in the
		// stub beside it; without this the drift only surfaces in the bundle build.
		validateComponentStubExports(join(import.meta.dirname, "..", "packages", "coding-agent"));
	});

	it("rejects a stub that dropped an export", () => {
		throws(
			() => validateComponentStubExports(fixture({ stubSource: "export const other = 1;\n" })),
			/missing exports/,
		);
	});

	// Issue #1128: `inline-completion` became a directory whose `index.ts` is a
	// barrel, so its surface is `export { ... } from` rather than declarations.
	// The name scan has to read those blocks or a stub could lose an export
	// without the build noticing.
	it("counts the names a barrel module re-exports", () => {
		const barrel =
			'export { completeInline, trimPrompt } from "./prompt.ts";\nexport type { CompletionDeps } from "./types.ts";\n';
		validateComponentStubExports(fixture({ completionModuleSource: barrel, completionStubSource: barrel }));
		throws(
			() =>
				validateComponentStubExports(
					fixture({
						completionModuleSource: barrel,
						completionStubSource: 'export { completeInline } from "./prompt.ts";\n',
					}),
				),
			/missing exports.*trimPrompt/,
		);
	});
});

describe("createComponentStubPlugin", () => {
	it("does nothing when the component is enabled", () => {
		const { plugin, disabledModules } = createComponentStubPlugin({
			components: { "syntax-highlight": true },
			codingAgentDir: fixture(),
		});
		strictEqual(disabledModules.length, 0);
		strictEqual(resolveWith(plugin, { path: "./x.js", resolveDir: "/" }), undefined);
	});

	it("rewrites every spelling of the disabled module", () => {
		const dir = fixture();
		const { plugin, disabledModules } = createComponentStubPlugin({
			components: { "syntax-highlight": false },
			codingAgentDir: dir,
		});
		strictEqual(disabledModules.length, 1);
		const stubPath = join(dir, "dist/utils/syntax-highlight-disabled.js");
		// Same file, two importers: `./syntax-highlight.js` from dist/utils and a
		// relative climb from dist/modes/interactive/theme.
		strictEqual(
			resolveWith(plugin, { path: "./syntax-highlight.js", resolveDir: join(dir, "dist/utils") })?.path,
			stubPath,
		);
		strictEqual(
			resolveWith(plugin, {
				path: "../../../utils/syntax-highlight.js",
				resolveDir: join(dir, "dist/modes/interactive/theme"),
			})?.path,
			stubPath,
		);
	});

	it("leaves package imports alone", () => {
		const { plugin } = createComponentStubPlugin({
			components: { "syntax-highlight": false },
			codingAgentDir: fixture(),
		});
		strictEqual(resolveWith(plugin, { path: "highlight.js/lib/core", resolveDir: "/repo" }), undefined);
	});

	// Issue #1120: the cloud chat and editor inline completion are full-flavor
	// features. A flavor that drops them has to lose the modules, because
	// `main.ts` and the webui server import both statically and the cloud half
	// drags the GitHub relay, the OpenAI cloud gRPC client, and the GitHub
	// credential readers in with it.
	it("swaps out the cloud command and the completion source when the flavor drops them", () => {
		const dir = fixture();
		const { plugin, disabledModules } = createComponentStubPlugin({
			components: { cloud: false, "inline-completion": false },
			codingAgentDir: dir,
		});
		strictEqual(disabledModules.length, 2);
		strictEqual(
			resolveWith(plugin, { path: "./cloud-command.js", resolveDir: join(dir, "dist/cli") })?.path,
			join(dir, "dist/cli/cloud-command-disabled.js"),
		);
		strictEqual(
			resolveWith(plugin, { path: "./inline-completion/index.js", resolveDir: join(dir, "dist") })?.path,
			join(dir, "dist/inline-completion/index-disabled.js"),
		);
	});
});

describe("resolveComponentSwitches", () => {
	it("keeps the flavor's switches for a bundle build", () => {
		const components = resolveComponentSwitches({ components: { "jiti-modules": true, webui: false } });
		strictEqual(components["jiti-modules"], true);
	});

	it("drops jiti from the single file whatever the flavor says", () => {
		const components = resolveComponentSwitches({ components: { "jiti-modules": true }, singleFile: true });
		strictEqual(components["jiti-modules"], false);
	});
});

describe("createLazyImportDropPlugin", () => {
	function resolvePath(plugin, path) {
		let handler;
		plugin.setup({ onResolve: (_options, callback) => (handler = callback), onLoad: () => {} });
		return handler === undefined ? undefined : handler({ path });
	}

	it("leaves the import in place when the component is enabled", () => {
		const plugin = createLazyImportDropPlugin({ components: { "jiti-modules": true } });
		strictEqual(resolvePath(plugin, "jiti"), undefined);
	});

	it("resolves the disabled package somewhere that exports nothing", () => {
		const plugin = createLazyImportDropPlugin({ components: { "jiti-modules": false } });
		strictEqual(resolvePath(plugin, "jiti")?.namespace, "disabled-lazy");
		// Not the lazily imported package: the resolver answers undefined and
		// esbuild keeps looking.
		strictEqual(resolvePath(plugin, "some-other-package"), undefined);
	});
});

describe("createGrammarDropPlugin", () => {
	function resolvePath(plugin, path) {
		let handler;
		plugin.setup({ onResolve: (_options, callback) => (handler = callback), onLoad: () => {} });
		return handler === undefined ? undefined : handler({ path });
	}

	it("does nothing when no grammar is excluded", () => {
		const plugin = createGrammarDropPlugin({ excludedGrammars: [] });
		strictEqual(resolvePath(plugin, "highlight.js/lib/languages/1c"), undefined);
	});

	it("resolves an excluded grammar specifier to an empty stand-in", () => {
		const plugin = createGrammarDropPlugin({ excludedGrammars: ["1c", "sqf"] });
		strictEqual(resolvePath(plugin, "highlight.js/lib/languages/1c")?.namespace, "dropped-grammar");
		strictEqual(resolvePath(plugin, "highlight.js/lib/languages/sqf")?.namespace, "dropped-grammar");
	});

	it("leaves the grammars the flavor keeps, and the common entry, alone", () => {
		const plugin = createGrammarDropPlugin({ excludedGrammars: ["1c"] });
		strictEqual(resolvePath(plugin, "highlight.js/lib/languages/typescript"), undefined);
		strictEqual(resolvePath(plugin, "highlight.js/lib/common"), undefined);
		strictEqual(resolvePath(plugin, "some-other-package"), undefined);
	});
});
