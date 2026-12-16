# Agent Note: CNB 的 PR check 流水线要先装 pnpm

Status: implemented

## Problem

提交 `3912467e1` 给 `$` 下的 `pull_request` 加了名为 `check` 的流水线，
`docker.image: node:24`，照 GitHub `checks.yml` 的顺序跑 build/check/test。
但漏了 GitHub 侧的 `npm install -g pnpm@12.15.0` 一步（当时钉的版本；现在是 12.29.0，见 [三份不走 lockfile 的 undici](2026-12-16-undici-outside-the-lockfile.md)）。构建
`cnb-c1q-1k9hr3as0` 的 `check` pipeline 停在 `install dependencies`：

```
set -eu
pnpm install --frozen-lockfile --ignore-scripts
sh: 2: pnpm: not found
Finished, code: 127, duration: 0.1s
```

这不是 pnpm 锁文件或网络问题；`node:24` 镜像只带 npm，不带 pnpm，
仓库也没有 `packageManager` 字段让运行时自动解析。之前的 CNB 流水线只用
`npm install -g @cnbcool/cnb-cli`，没有一条要跑 `pnpm`，所以这个缺口一直没暴露。

## Decision

在 `check` pipeline 的 `install dependencies` 之前加一个 `setup pnpm` stage，
执行 `npm install -g pnpm@12.29.0`。版本与 `.github/workflows/checks.yml`
和其余 GitHub workflow 一致，避免 CNB 与 GitHub 用两套 pnpm 解读同一份
`pnpm-lock.yaml`。

这一步跟在镜像决定之后，而不是改镜像：[bin 在镜像里](2026-11-14-cnb-pipeline-node-from-image.md)
已经定下 CNB 的 node 来自 `node:24`，不再 apt 装 node；新 stage 沿用这个
决定，只补上 pnpm 这个缺失的可执行文件。带这条流水线的原始设计见
[PR CI check 与失败通知](../process/2026-12-11-pr-ci-check-notify-and-review-stop.md)。

## Alternatives considered

**把 `docker.image` 换成自带 pnpm 的镜像（如 `cnbcool/default-npc:latest`）。**
那条路径会把 NPC 运行时的依赖一起带进来，而且偏离了「node 一律取自
`node:24`」的既有决定；为补一个 CLI 换整个运行时不划算。

**用 `corepack enable` 启用 pnpm。** 仓库没有 `packageManager` 字段，
corepack 会挑自己的默认版本，与 GitHub 侧声明的 pnpm 版本不一致；
还要为固定版本引入额外配置。

**只在 `pnpm install` 前临时 `npx pnpm@…`。** 同一条流水线后面的
`pnpm run build` / `pnpm run check` 仍需要可执行的 pnpm，等于每个 stage
都要重复一次；全局安装一次最省事，也与 GitHub 侧一致。

## Consequences

- `check` pipeline 多一个 stage：一次 `npm install -g`，几秒级开销。
- CNB 与 GitHub 现在用同一个 pnpm 版本；将来升级 pnpm 要同步改两处
  workflow 与这份配置。
- 这个 stage 只解决「pnpm 命令在不在」；原生依赖仍由后面的
  `install system dependencies` 负责，两者顺序不能颠倒到 pnpm install 之后。
