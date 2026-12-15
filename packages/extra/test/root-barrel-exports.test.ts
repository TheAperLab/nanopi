import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * `packages/extra/src/index.ts` is the package's public entry (`package.json` `exports["."]`). It
 * was the last package root still on a hand-maintained whitelist, under the rule "list a name
 * only when a caller outside the package uses it". The rule rotted the way every list does
 * (issue #1116): `extension-api.ts` published nothing from the root even though the root exports
 * `extraInlineExtension`, whose type is declared there, and `SandboxConfig` / `EnvProviderConfig`
 * / `PlanCommandAnalysis` were the parameter or return type of exported functions without being
 * nameable after the import.
 *
 * The other roots fix the same problem with `export *` per source (#506 for the coding-agent root,
 * #1084 for its intermediate barrels): the source file is the single source of truth, and a name
 * that must stay private loses its `export` at the declaration.
 */
const barrelPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const srcDir = fileURLToPath(new URL("../src", import.meta.url));

function reExports(): { star: string[]; named: string[] } {
	const source = readFileSync(barrelPath, "utf8");
	const star = [...source.matchAll(/^export \* from "\.\/([^"]+)";$/gm)].map((match) => match[1]);
	const named = [...source.matchAll(/^export (?:type )?\{/gm)].map((match) => match[0]);
	return { star, named };
}

describe("package root barrel", () => {
	it("forwards every source in src/ with `export *`", () => {
		const sources = readdirSync(srcDir)
			.filter((name) => name.endsWith(".ts") && name !== "index.ts")
			.sort();
		expect(reExports().star.sort()).toEqual(sources);
	});

	it("names nothing: every name arrives through `export *`", () => {
		expect(reExports().named).toEqual([]);
	});

	it("publishes the contract types a caller cannot name through a value import", () => {
		// The three shapes #1116 reported: a type that ships with an exported value
		// (`extraInlineExtension: ExtraInlineExtension`), a return type
		// (`normalizeSandboxConfig(...): SandboxConfig`), and `extension-api.ts`, whose types were
		// unreachable from the root.
		const source = readFileSync(barrelPath, "utf8");
		expect(source).toContain('export * from "./extension-api.ts"');
		expect(source).toContain('export * from "./permission-types.ts"');
		expect(source).toContain('export * from "./sandbox.ts"');
	});
});
