#!/usr/bin/env node

// Bundles the extension entry point into the single CJS file VS Code loads.
//
// The source is ESM (the repo's Node 24 floor, `tsc --noEmit` typecheck), but
// the extension host requires the entry point: it loads `main` with CJS, and a
// package with `"type": "module"` makes every `.js` file ESM. Writing the
// bundle to `.cjs` is what lets the manifest's `main` stay runnable on the
// older VS Code releases the `engines.vscode` floor allows.

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");

mkdirSync(resolve(root, "dist"), { recursive: true });
await build({
	entryPoints: [resolve(root, "src/extension.ts")],
	outfile: resolve(root, "dist/extension.cjs"),
	bundle: true,
	platform: "node",
	format: "cjs",
	target: "node20",
	// Provided by the extension host at runtime, never bundled.
	external: ["vscode"],
	sourcemap: true,
	logLevel: "info",
});
