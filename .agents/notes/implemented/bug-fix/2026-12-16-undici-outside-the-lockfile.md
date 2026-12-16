# Agent Note: 三份不走 lockfile 的 undici 靠升 Node 与 pnpm 才修得掉

Status: implemented

## Problem

#1137 要把全仓 undici 统一到 8.14.1。#1136 合并后 lockfile 里只剩一份 `undici@8.14.1`，
`pnpm why undici -r` 报一个版本，`pnpm audit --prod` 0 条——但 undici 8.14.1 那轮发布的
13 条 advisory（GHSA-fgj4-8x8v-fqhm 跨源重定向复用 TLS servername、
GHSA-5p8q-mfqp-v63m EnvHttpProxyAgent 丢掉目标 TLS 选项、GHSA-g489-q6j6-rh55 缓存不认
Host 头等）修的并不只是 lockfile 里那一份：仓库里还有三份 undici 不经过 `pnpm-lock.yaml`。

- **Node 运行时自带的那份。** `node -p process.versions.undici`：24.22.2 是 7.30.1，
  也正是 `Dockerfile` 底图与 10 处 workflow `node-version` 钉的版本。7.30.1 落在
  `>=7.0.0,<7.30.4` 那批范围的受影响区间里（上面前三条全是），7.30.4 才修。
- **pnpm 自己打包的那份。** `node_modules/.pnpm/pnpm@12.25.1/dist/node_modules/undici`
  是 7.30.2，唯一消费者是 pnpm 内置的 node-gyp（`lib/download.js` 拿它建
  EnvHttpProxyAgent 下 Node 头文件）。12.25.1 是 7.30.2、12.27.0 是 7.30.3、
  12.28.0 起才是 7.30.5。
- **CI 装的 pnpm。** `.github/workflows/*.yml` 与 `.cnb.yml` 里 7 处手写的
  `npm install -g pnpm@12.15.0` 装到的是 6.29.1，内置 undici 也在 6.x 那条受影响线上
  （6.29.2 修）。这一份更隐蔽：`package.json` 的 `pnpm` devDependency 早被 Renovate
  抬到 12.25.1，workflow 与 `.cnb.yml` 里那 7 处手抄的字符串没跟着，两边差了十个 minor（12.15.0 → 12.25.1）。

前两份的版本由 Node 与 pnpm 的版本决定，在依赖里写什么都是白写；第三份根本没被看过
一眼——`pnpm audit` 审的是 lockfile，这三份都不在里面。

## Decision

**三份各升到「自带 undici 已修复」的最低版本，一起改。**

- Node：`Dockerfile` 底图与 10 处 `actions/setup-node` 的 `node-version` 从 24.22.2
  → **24.24.0**（24 线最新，自带 undici 7.30.4）。
- pnpm：`package.json` 的 `pnpm`、`pnpm-lock.yaml`、7 处 `npm install -g pnpm@…`（6 处
  workflow + `.cnb.yml`）、`npm-audit.yml` 的 `pnpm/action-setup` 全部 → **12.29.0**
  （自带 undici 7.30.5）。
- `engines.node` 保持 `>=24.0.0`，`@types/node` 24.19.2、esbuild `target: "node24"`
  不动：改的是我们验证与发布用的运行时，不是承诺的下限。

pnpm 版本仍然只有一个真源（`package.json` 的 `pnpm` devDependency，Renovate 跟），
但 workflow 里那 7 处是手抄的副本。这次把两边拉齐；Renovate 下次提 pnpm 时那 7 处
得人工跟。

## Alternatives considered

- **在 `overrides` 里钉 undici**：只对 lockfile 有效，上面三份都不读它。
- **`Dockerfile` 改用浮动的 `node:24-trixie-slim`**：能自动吃到 patch，但丢掉「发布
  产物在确定的运行时上验证过」这个前提。`.cnb.yml` 的 CI 运行时用浮动 `node:24`
  是因为它只验证不出产物，两者不是一回事。
- **用 corepack 读 `packageManager` 字段装 pnpm**：仓库本来就没有 `packageManager`
  字段，且 `npm install -g pnpm@x` 的写法不读它；这是另开一件事。
- **只升 Node，pnpm 那两份留着**：pnpm 内置的那份是 node-gyp 下载路径，恰好是
  EnvHttpProxyAgent 丢 TLS 选项（GHSA-5p8q-mfqp-v63m）命中处，与 CI 用哪个 pnpm
  无关，还是得升。

## Consequences

- 发布底图与 CI 运行时到 Node 24.24.0、pnpm 12.29.0，都是 patch / minor；
  `engines.node` 未变，跟着 Debian testing 走的判定不变（见
  [engines.node 的迭代跟着 Debian 走](../process/2026-11-02-node-floor-follows-debian.md)）。
- CNB 用的 `node:24` 浮动 tag 自动就是 24.24.0，配置不用改，但从此与 GitHub 侧、底图
  同一个 patch。
- 验证面：`pnpm install --frozen-lockfile --ignore-scripts`、`node
  scripts/dependency-audit.mjs`（`pnpm audit --prod` 0 条）、`node scripts/lint-workflows.mjs`
  都过。
- 用户机器上的 Node 仍可能是 24.0~24.23（`engines.node >=24.0.0` 允许），那份 undici
  跟着用户的 Node 走，仓库钉不到；能钉的只有自己的底图与 CI。
