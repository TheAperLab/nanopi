/**
 * Built-in module registry: compiled-in functionality that used to ship as
 * loaded extensions and bundled extra packages. Everything registers through
 * the programmatic module API (`SessionModule`); nothing is discovered from disk.
 *
 * Every module is a buildconfig.json `module/<name>` component. A flavor that
 * disables one leaves both its code and its factory out of the build, so the
 * bundle script must alias the specifier to an inert stub (see
 * scripts/build-modules.mjs). `enabledModules` drops a module whose factory the
 * build removed even without that alias, which keeps the registry honest in
 * source checkouts that only set a flavor.
 */

import { extraInlineExtension } from "@nanopi/pi-extra";
import { isBuildComponentEnabled } from "../build-components.ts";
import compactionExtension from "../core/compaction/index.ts";
import type { SessionModule } from "../core/modules/types.ts";
import askLite from "./ask-lite/index.ts";
import batchExtension from "./batch/index.ts";
import builtinCommandsExtension from "./builtin-commands/index.ts";
import contextLedger from "./context-ledger/index.ts";
import mcpLite from "./mcp-lite/src/index.ts";
import piBtw from "./pi-btw/src/index.ts";
import piFakeCodex from "./pi-fake-codex/src/index.ts";
import piFakeOpencode from "./pi-fake-opencode/src/index.ts";
import piGitTools from "./pi-git-tools/src/index.ts";
import piImage from "./pi-image/src/index.ts";
import piLspMini from "./pi-lsp-mini/src/index.ts";
import piMemory from "./pi-memory/src/index.ts";
import piRewind from "./pi-rewind/src/index.ts";
import piSimplify from "./pi-simplify/src/index.ts";
import piSmartFlow from "./pi-smart-flow/src/index.ts";
import piSubagentMini from "./pi-subagent-mini/src/index.ts";
import piTokenUsage from "./pi-token-usage/src/index.ts";
import piUi from "./pi-ui/src/index.ts";
import quotaGuard from "./quota-guard/index.ts";
import todoLite from "./todo-lite/index.ts";
import toolResultStore from "./tool-result-store/index.ts";
import toolSearch from "./tool-search/index.ts";
import websearch from "./websearch/src/index.ts";

/** Modules compiled into every nanopi build. Order matters: `extra` loads
 * first so it can answer `project_trust` for `--yolo` before anything else. */
const BUILTIN_MODULES: SessionModule[] = [
	// Modes/permissions module (packages/extra). Build flavors excluding the
	// "module/extra" component alias @nanopi/pi-extra to an inert stub whose
	// factory registers nothing.
	{ name: "extra", factory: extraInlineExtension.factory, hidden: true },
	{ name: "batch", factory: batchExtension, hidden: true },
	{ name: "builtin-commands", factory: builtinCommandsExtension, hidden: true },
	{ name: "compaction", factory: compactionExtension, hidden: true },
	{ name: "context-ledger", factory: contextLedger, hidden: true },
	// Bundled extras (formerly dist/extras packages, now compiled in).
	{ name: "ask-lite", factory: askLite },
	{ name: "mcp-lite", factory: mcpLite, hidden: true },
	{ name: "pi-btw", factory: piBtw },
	{ name: "pi-fake-codex", factory: piFakeCodex },
	{ name: "pi-fake-opencode", factory: piFakeOpencode, hidden: true },
	{ name: "pi-image", factory: piImage },
	{ name: "pi-lsp-mini", factory: piLspMini },
	{ name: "pi-memory", factory: piMemory },
	{ name: "quota-guard", factory: quotaGuard },
	{ name: "pi-rewind", factory: piRewind },
	{ name: "pi-simplify", factory: piSimplify },
	{ name: "pi-smart-flow", factory: piSmartFlow },
	{ name: "pi-subagent-mini", factory: piSubagentMini },
	{ name: "pi-git-tools", factory: piGitTools },
	{ name: "pi-token-usage", factory: piTokenUsage },
	{ name: "pi-ui", factory: piUi },
	{ name: "todo-lite", factory: todoLite },
	{ name: "tool-result-store", factory: toolResultStore },
	{ name: "tool-search", factory: toolSearch, hidden: true },
	{ name: "websearch", factory: websearch },
];

/**
 * The modules this build carries, in `BUILTIN_MODULES` order. Callers pass the
 * result to the resource loader, so a flavor that ships a subset never
 * registers the rest.
 */
export function enabledModules(): SessionModule[] {
	return BUILTIN_MODULES.filter((module) => isBuildComponentEnabled(`module/${module.name}`));
}

// Package-internal: `enabledModules()` is the one entry point; the unfiltered table is what it
// filters, and the paired export keeps `BUILTIN_MODULES` off the package root, which reaches this
// file through `export *` in the modules barrel.
export { BUILTIN_MODULES };
