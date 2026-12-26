/**
 * @nanopi/pi-extra: run modes, permission gating, subsystem toggles, ENV
 * overrides, and the webui bridge for nanopi.
 *
 * The coding-agent consumes two things from here: `extraInlineExtension`
 * (registered as a hidden built-in) and `extraBridge` (read by the webui
 * server). Build flavors that exclude the `modes` component alias this module
 * to an inert stub.
 *
 * `export *` per source, matching the coding-agent root (#506) and its
 * intermediate barrels (#1084). This root used to keep a hand-maintained
 * whitelist under the rule "list a name only when a caller outside the package
 * uses it"; the rule drifted the way every list does — `ExtraExtensionAPI`,
 * `SandboxConfig`, `PlanCommandAnalysis` and `EnvProviderConfig` are the
 * parameter or return type of an exported function (`createExtraExtension`,
 * `normalizeSandboxConfig`, `analyzeCommandForPlan`, `resolveEnvProvider`) and
 * could not be named from the root. `extension-api.ts` published nothing at
 * all, and `permission-types.ts` published only `PermissionCallInfo` and
 * `PermissionOutcome`.
 *
 * The boundary stays where the other roots put it: a name that must not be
 * public loses its `export` at the declaration, not a line here.
 */

export * from "./accepted-change.ts";
export * from "./ai-judge.ts";
export * from "./ask-broker.ts";
export * from "./badges.ts";
export * from "./bridge.ts";
export * from "./env-config.ts";
export * from "./executables.ts";
export * from "./extension.ts";
export * from "./extension-api.ts";
export * from "./git-guard.ts";
export * from "./ide-context.ts";
export * from "./mcp-policy.ts";
export * from "./mode-engine.ts";
export * from "./mxc.ts";
export * from "./permission-types.ts";
export * from "./permissions.ts";
export * from "./plan-shell.ts";
export * from "./sandbox.ts";
export * from "./settings-store.ts";
export * from "./shell-guard.ts";
export * from "./types.ts";
