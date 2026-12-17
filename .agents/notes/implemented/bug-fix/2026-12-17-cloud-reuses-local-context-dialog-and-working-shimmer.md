# Agent Note: Cloud chat reuses the local context dialog and Working shimmer

Status: implemented

Ref #1140

## Problem

`nanopi cloud` presented two surfaces that had local equivalents but did not use them:

- `/context` called `formatCloudContextReport` and opened a plain scrollable
  text report through `showUsageDialog`. Local `/context` opens the
  bottom-docked `showContextDialog` with a usage bar, per-part rows, and
  keyboard-driven previews. The cloud version rendered the same headline
  numbers in a different, less informative shape.
- The Working row was a bare `WorkingStatusIndicator`. Local interactive mode
  installs `StatusIndicator.setRowRenderer(moduleRegistry.getWorkingIndicatorRenderer(kind))`
  so pi-ui's animated shimmer and breathing dot draw the row. The cloud
  command has no AgentSession or module registry, so that wiring never ran and
  the gradient was missing.

## Decision

`showContextDialog` now accepts the same dual host shape as `showUsageDialog`:
a module `{ ui }` or a raw `{ tui, theme, keybindings, signal }`. A small
`runCustom` helper routes `ui.custom` for the module path and `tui.showOverlay`
plus an abort listener for the raw path. The local command's call site is
unchanged.

`cloud/context.ts` builds `ContextDialogData` from the usage the host actually
reports: Input, Cache read, Output, and Free space as part rows; the three
token kinds as Enter-driven previews; the latest model and session totals in
each preview. It explicitly states that the system prompt, instructions,
skills, memory, and tool definitions exist only in the host, so there is no
local per-part breakdown. `showCloudContextDialog` feeds this data to the
shared dialog. The cloud `/context` command uses it, guarded by the same
`reportDialog` single-dialog lock as other report commands so the previous
plain-text report path cannot overlap it.

`workingRowRenderer()` is exported from pi-ui's `working.ts` and installed on
each cloud `WorkingStatusIndicator` when `module/pi-ui` is enabled, guarded by
`isBuildComponentEnabled`. The renderer owns its own sweep state per indicator,
so multiple cloud sessions in one process do not share animation phase. When
pi-ui is disabled the guard skips the call and the default Loader row remains.
The guard is checked at runtime rather than by an alternate cloud module because
cloud is itself a stubbed build component and only exists in flavors that ship
pi-ui; the check keeps the source checkout and a hypothetical mixed flavor
correct without a new component stub export.

## Alternatives considered

- **Keep cloud `/context` as a plain report and only add the gradient.** The
  issue names both surfaces; the plain report is exactly the context-box gap.
  Rejected as a half fix.
- **Duplicate the context dialog rendering in the cloud command.** The dialog
  has chrome, scrolling, previews, and key handling. Rejected: the issue asks
  for reuse, and a copy would drift from the local dialog.
- **Create a temporary module registry for the cloud command.** Would let the
  existing `getWorkingIndicatorRenderer` path run untouched, but the registry
  needs a full AgentSession and module set for one renderer. Rejected as far
  more machinery than the single renderer the cloud command needs.
- **Import the renderer unconditionally.** A source checkout always has pi-ui,
  but a build that disables the module would still bundle it. Rejected: the
  runtime guard keeps the default row and lets the build drop the module.

## Consequences

- Benefit: `/context` in GitHub Copilot cloud uses the same dialog, keys, and
  preview flow as local sessions, with cloud-appropriate rows.
- Benefit: the cloud Working row gets the same dot and shimmer as local
  sessions when pi-ui ships; the latest turn's usage is visible in a familiar
  bar instead of a paragraph.
- Cost: the dialog host now has two shapes. New dialog helpers must go through
  `runCustom`, or they will not work from the cloud command; the type union
  keeps that at compile time.
- Cost: the renderer is exported from a module marked `pi-ui`, which biome
  excludes from formatting. The export is one keyword and keeps the existing
  two-space style of that module.
- Verification: `packages/coding-agent/test/cloud-command.test.ts` opens
  `/context`, asserts the shared dialog rows, Enter-opens a preview, and Esc
  closes both layers; `packages/coding-agent/test/cloud-context.test.ts` keeps
  the plain report contract for non-TUI callers. `pnpm run check` passes.
