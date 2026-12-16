# Agent Note: PR 源分支的 CI 红不再被报成「CI 红：main」

Status: implemented

## Problem

Issue #1071：PR #1069 的源分支 `ci/pr-check-notify-1065` 上 check 流水线失败（`pnpm: not found`），
CNB 却开了一条标题为「CI 红：main」的 Issue #1070。`main` 本身是绿的，Issue 指向了
错误的分支，还和平台在 PR 上的自动 @ 作者通知重复。

根因在 `scripts/report-failed-check.mjs` 的 `sourceBranch()`：它只从两种事件取「出错的分支」——
`push` 取 `CNB_TARGET_REF`、`pull_request.target` 取 `CNB_PULL_REQUEST_BRANCH`；对别的事件
回退到 `CNB_BRANCH`。而 CNB 在 `pull_request` / `pull_request.comment@npc` 事件里，
`CNB_BRANCH` 是构建 checkout 的**目标分支**（main），不是出错的源分支。于是 PR 的红
被记到 main 头上。

## Decision

`sourceBranch()` 不再回退到 `CNB_BRANCH`：只认 `push` 与 `pull_request.target` 两种事件
携带的源分支；其余事件（含所有 PR 源分支事件）取不到源分支，脚本随即以「no source branch」
退出 0，不开 Issue。

分工边界随之明确：`pull_request` 事件的红由 `scripts/ci-failure-notify.mjs` 在
`pull_request.target` 的 followup job 里 @ PR 作者并开工作模式兜底（见
[PR check 通知与终止 review](../process/2026-12-11-pr-ci-check-notify-and-review-stop.md)）；
`report-failed-check.mjs` 继续负责 `push` 与 `pull_request.target` 上的红。两者投递的载体
不同（PR 评论 vs Issue），不再重叠。

`CNB_BRANCH` 永远 `never` 用作出错分支：它是 checkout 的目标分支，对 PR 事件恒为 main。

## Alternatives considered

- **让 `sourceBranch()` 对 `pull_request` 事件改取 `CNB_PULL_REQUEST_BRANCH`**：这样标题会
  正确写成源分支，但仍会开一条 Issue，和平台在 PR 上 @ 作者的兜底重复——两处都叫人去修
  同一条红。而 PR 的源分支 checkout 承载不了 Issue 触发的 NPC 依赖（pnpm + hooks），
  Issue 这条路本来也修不了 PR 的红（见
  [失败的构建报成 Issue](../process/2026-10-27-failed-checks-report-into-issues.md)）。
  放弃：PR 的红归 PR 评论，Issue 钩子直接不碰。
- **只在 `CNB_BRANCH === "main"` 时跳过**：用分支名硬编码判断，换个目标分支（如 release）
  就又错；而且 `pull_request.comment@npc` 等事件同样会误报。放弃：按事件语义收窄，而不是
  按分支名打补丁。

## Consequences

- PR 源分支的红不再产生「CI 红：main」Issue；这类红由 PR 上带 `--work-mode` 的作者 @ 通知
  接手。回归测试用假 cnb 钉住 `pull_request` 与 `pull_request.comment@npc` 两种事件都不开 Issue。
- `push` 与 `pull_request.target` 的失败照旧开 Issue，行为不变。代价是 PR 的 `check` 流水线
  自身失败不再有 Issue 记录，只有 PR 通知；这符合 #1065 的设计意图，不是丢信号。
- 校验：`node --test scripts/report-failed-check.test.mjs` 11/11 通过（原 9 条 + 2 条回归）。
