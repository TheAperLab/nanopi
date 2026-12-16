# Agent Note: cross-spawn 升到 8，Windows spawn 改用命名导出

Status: implemented

## Problem

issue #918 的 CI 在 `packages/coding-agent/src/utils/child-process.ts` 报 TS1192：
`import crossSpawn from "cross-spawn"` 在 cross-spawn 8 下没有默认导出。根因是
v7 没有自带类型，靠 `@types/cross-spawn@6` 的 `export =` 加 `esModuleInterop` 才能默认导入；
v8 改成 ESM、自带类型，只导出 `spawn` 与 `spawnSync`。先前 `runtime major bumps`
笔记处理的是 diff / hosted-git-info / @xterm/headless 那一批，cross-spawn 不在其中。

## Decision

升级 `packages/coding-agent` 的 `cross-spawn` 7.1.1 → 8.0.0。
`child-process.ts` 改为 `import { spawn as crossSpawn, spawnSync as crossSpawnSync } from "cross-spawn"`，
Windows 的同步调用点从 `crossSpawn.sync(...)` 改成 `crossSpawnSync(...)`；异步调用点
`crossSpawn(...)` 名字不变。
`packages/coding-agent/package.json` 删掉 `@types/cross-spawn`——v8 自带类型，
旧的 DefinitelyTyped 包不再需要，留着反而会干扰解析。lockfile 用
`pnpm install --lockfile-only` 刷新：`which@2` 与 `@types/cross-spawn` 被移除，
`cross-spawn@8` 解析到 `path-key: 4.0.0` + `shebang-command: 2.0.0`。

Node 要求 v8 需要 >=22.13，仓库 `engines.node` 是 >=24（见
[node 24 is the floor](./2026-10-27-node-24-floor.md)），平台要求不是障碍。

## Alternatives considered

- **停在 cross-spawn 7.x（可考虑 7.1.2 修 Windows batch 路径问题）**：
  在 issue #918 里作为低风险选项提过，只改 lockfile 就能让 CI 变绿、不改代码。
  被否掉是因为 v8 已经修了 Windows cmd 转义，停在 v7 等于把破坏性变更一直往后推。
- **只加 `esModuleInterop` 或调 tsconfig**：解决不了 TS1192，v8 根本没有默认导出，
  类型系统报的是事实，不是配置问题。

## Consequences

- Windows spawn 走 v8 的实现：cmd 转义、`spawnSync.error` 从 `null` 变
  `undefined`、shebang 启动方式都可能与 v7 不同。当前防火墙是
  `pnpm run check` 全绿；Windows 上 `.cmd` / `bat` shim 的实际回归还没有覆盖
  （`packages/coding-agent/src/modules/mcp-lite/src/executables.ts` 的 `launchSpec`
  只描述了 shim 路由，没有对应的自动化用例）。
- `pnpm run check` 通过（typecheck 一起过）。非 Windows 上用 `spawn` /
  `spawnSync` 具名导出做了最小烟测：参数透传与 stdout 收集符合预期。
- `@types/cross-spawn` 从直接依赖里消失，后续如果有人重新引入默认导入，
  tsc 会立刻报 TS1192，不会再被 `export =` 兜住。
