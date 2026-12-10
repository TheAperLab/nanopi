# Agent Note: NPC 安装依赖时跳过 install 脚本

Status: implemented

## Problem

PR #1049 的 `pull_request` 审查流水线在 `install git hooks` 阶段失败：`pnpm install --frozen-lockfile`
安装 `canvas@3.2.3` 时，prebuild 下载超时后退回 node-gyp 源码编译，而 `cnbcool/default-npc`
镜像没有 `pkg-config`，编译报 `pkg-config pixman-1 --libs` 退出 127。失败发生在审查会话启动之前，
与 PR 代码无关，但会挡住整条自动审查回路。

## Decision

三条 NPC 流水线（PR 审查、Issue @、PR 评论 @）的 `install git hooks` 阶段统一改成
`pnpm install --frozen-lockfile --ignore-scripts`，随后仍显式执行 `pnpm prepare` 装 hooks。
这些阶段只需要 `cnb` CLI 与 git hooks；`npc:go` 会话不 import 工作区里的原生模块，
跳过依赖的 install/postinstall 不影响审查与改码。GitHub Actions 里的 NPC 安装
（`.github/workflows/checks.yml` 等）早已采用同一写法。

## Alternatives considered

- **在 NPC 镜像里装 `pkg-config` 和 cairo/pixman 开发库**：需要改平台镜像或每条 stage 加
  apt 安装，重新引入仓库此前弃用的「赌镜像源」失败点；而 canvas 对审查毫无用处，
  为它准备编译工具链不值得。
- **从 `packages/ai` 删除 `canvas` 依赖和 `generate-test-image.ts`**：canvas 只服务于一次性
  生成已提交进仓库的 `packages/ai/test/data/red-circle.png`。删掉确实能消除原生依赖，
  但会连带移除仍有参考价值的 fixture 生成脚本；流水线层跳过 install 脚本即可解决，
  不必改包内容与 lockfile。

## Consequences

- NPC 安装不再执行任何依赖的 install/postinstall，native 包只有预编译产物时可用；
  对当前三条流水线没有影响，它们都不加载这些包。
- 若将来某个 NPC 会话需要在本地执行原生模块（而非仅用 `cnb` CLI 读写），
  光装依赖不够，需要单独为该 stage 补编译工具链并去掉对应的 `--ignore-scripts`。
