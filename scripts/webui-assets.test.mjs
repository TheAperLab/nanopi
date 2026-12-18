import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { syncPackagedWebui } from "./webui-assets.mjs";

// PR #84: building a full npm bundle over a plugin install needs the matching export.
test("packaging builds a missing flavor and replaces the previous WebUI assets", (t) => {
	const root = mkdtempSync(join(tmpdir(), "nanopi-webui-assets-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const webui = join(root, "packages", "webui");
	const scripts = join(webui, "scripts");
	const installed = join(root, "packages", "coding-agent", "dist", "webui");
	mkdirSync(scripts, { recursive: true });
	mkdirSync(installed, { recursive: true });
	writeFileSync(join(installed, "index.html"), "plugin");
	writeFileSync(join(installed, "editor.js"), "editor support");
	writeFileSync(
		join(scripts, "build.mjs"),
		`import { mkdirSync, writeFileSync } from "node:fs";
const flavor = process.argv[3];
const output = new URL(\`../dist/\${flavor}/\`, import.meta.url);
mkdirSync(output, { recursive: true });
writeFileSync(new URL("index.html", output), flavor);
`,
	);

	syncPackagedWebui(root, installed, "full", { enabled: true, required: true });
	assert.equal(readFileSync(join(installed, "index.html"), "utf8"), "full");
	assert.equal(existsSync(join(installed, "editor.js")), false);
});
