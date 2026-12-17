import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The shared extension-to-language-id table is consumed by inline completion,
// while the vendored pi-lsp-mini module carries its own LANGUAGE_IDS snapshot.
// A new extension or a changed id in the LSP copy has to be mirrored here;
// otherwise Visual Studio completion silently sends a different language than
// the one the repo's language-id table knows.
const configPath = fileURLToPath(new URL("../src/inline-completion/languages.json", import.meta.url));
const managerPath = fileURLToPath(new URL("../src/modules/pi-lsp-mini/src/manager.ts", import.meta.url));

function lspLanguageIds(): Record<string, string> {
	const source = readFileSync(managerPath, "utf8");
	const block = /const LANGUAGE_IDS: Record<string, string> = \{([\s\S]*?)\};/.exec(source)?.[1];
	if (!block) throw new Error("LANGUAGE_IDS block not found in pi-lsp-mini/src/manager.ts");
	return Object.fromEntries([...block.matchAll(/"([^"]+)":\s*"([^"]+)"/g)].map((match) => [match[1], match[2]]));
}

const shared: Record<string, string> = JSON.parse(readFileSync(configPath, "utf8"));
const lsp = lspLanguageIds();

describe("shared inline-completion language mapping", () => {
	it("is a non-empty table with lowercase extension keys", () => {
		expect(Object.keys(lsp).length).toBeGreaterThan(0);
		for (const [extension, language] of Object.entries(shared)) {
			expect(extension).toBe(extension.toLowerCase());
			expect(extension.startsWith(".")).toBe(true);
			expect(language.length).toBeGreaterThan(0);
		}
	});

	it("does not drift from the LSP module's extension ids", () => {
		const missing = Object.keys(lsp).filter((extension) => !(extension in shared));
		const changed = Object.entries(lsp).filter(([extension, language]) => shared[extension] !== language);
		expect(missing).toEqual([]);
		expect(changed).toEqual([]);
	});
});
