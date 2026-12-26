# Agent Note: Editor VSIX packs the plugin-SKU single-file bundle

Status: implemented

## Problem

The VS Code and Visual Studio extensions were thin shells that spawned
`nanopi webui` from `PATH`. Installing a VSIX therefore also required
installing the npm CLI (or a standalone build), and the VSIX build workflows did
not produce anything self-contained. The `plugin` build flavor already exists
for IDE hosts (`buildconfig.json`), but nothing put that artifact inside an
editor package. Nightly and release published only the CLI bundles and the
Debian package.

## Decision

Both VSIX build workflows produce the plugin-SKU single-file bundle and put it
inside the VSIX:

- `build-plugin.yml` runs
  `NANOPI_BUILD_FLAVOR=plugin node scripts/build-single-file.mjs --offline-model-data --skip-install --out plugins/vsc/dist`
  and packages `dist/nanopi.js` in the VS Code extension.
- `build-visual-studio.yml` writes the same bundle to
  `plugins/vs/obj/nanopi.js`, and the csproj includes it at the VSIX root as
  `nanopi.js`.
- `build-plugin.yml` and `build-visual-studio.yml` are reusable
  (`workflow_call`) and upload stable artifact files `nanopi-vscode.vsix` and
  `nanopi-visual-studio.vsix`.

The Visual Studio workflow permits lifecycle scripts only for the pinned
global pnpm installer. Its postinstall regenerates the Windows launcher for
the native executable. With scripts disabled at that step, the launcher
exits without installing dependencies and the asset export fails to find
`esbuild`. Workspace dependencies still install with scripts disabled.
After installation, `resolvePnpmCommand` on Windows uses the workspace's
`pnpm.mjs` entry through Node so the bundler can pass arguments directly.

At runtime both extensions prefer the bundle over `PATH`: VS Code's
`launchCommand()` uses the bundled file when `nanopi.executable` is unset and
runs it as `node <bundle> webui -p 0`; Visual Studio's `ResolveProgram` resolves
the extension directory's `nanopi.js` for an empty or `nanopi` setting and
`StartAsync` runs it through `node`. An explicit `nanopi.executable` or Options
path still wins, and `nanopi` on `PATH` is the fallback when no bundle is
packaged. Node.js 24 or newer remains a runtime requirement.

`nightly.yml` and `build-binaries.yml` call both reusable workflows. Nightly
publishes both VSIX to AtomGit's `nightly` directory; release adds both as
GitHub Release assets and mirrors them to AtomGit with the same stable names.
`scripts/publish-atomgit.mjs` treats both VSIX as required assets and includes
them in `SHA256SUMS`.

## Alternatives considered

- **Keep PATH-only launch and only pack the file.** Rejected: a bundled
  `nanopi.js` not used by the extension changes nothing for users.
- **Use the extension host's Node/Electron runtime instead of `node`.** Rejected:
  VS Code's and Visual Studio's bundled runtimes trail the CLI's Node 24 floor.
- **Ship a native per-platform binary.** Rejected: the single-file bundle is
  already the release artifact; platform binaries would add build matrix
  clutter and duplicate the release asset set.
- **Keep VSIX as Actions artifacts only.** Rejected: nightly and release assets
  are the download path, and AtomGit is the mirror that works in mainland
  China.

## Consequences

- VSIX files grow by the size of the plugin-SKU bundle.
- Both editor workflows now build the whole workspace to produce the bundle, so
  they take longer; `build-visual-studio.yml` raises its timeout.
- Release and nightly fail if either VSIX build fails, matching the existing
  all-or-nothing AtomGit/Release behavior.
- Node.js 24 or newer must be on `PATH` to launch the bundled script.
- Verification: `node --import ./ts-import.mjs --test plugins/vsc/test/supervisor.test.ts`,
  `node --test scripts/publish-atomgit.test.mjs`, `node scripts/lint-workflows.mjs`.
