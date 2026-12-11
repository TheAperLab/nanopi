# Agent Note: PR 加构建检查流水线，失败时 @作者

Status: implemented

> 部分取代：停止 review 的做法以
> [CI 失败通知保住红信号](../bug-fix/2026-12-11-ci-notify-keeps-red-by-not-stopping-build.md) 为准；
> 通知位置从 `pull_request.target` 改到 check 自己的 endStages，以
> [失败通知改挂到 check 的 endStages](../bug-fix/2026-12-11-pr-check-notify-runs-after-terminal-status.md)
> 为准。本 note 关于流水线形状与 work-mode 理由的部分仍然成立。

## Problem

Issue #1065 要求 `.cnb.yml` 的 PR 事件补一条 check 流水线，跑构建、检查、测试；CI 红时
@ 提交作者。（原需求还要求终止 review，评审后以保住红信号为由放弃，见取代 note。）
补充约束：仓库的 PR 自动审查会点名 NPC 作者，@ 时必须开工作模式
（`#1035`：不带时 NPC 拿不到 `repo-code:rw`，推不动源分支）。

## Decision

在 `$` 下给 `pull_request` 事件加第二条流水线 `check`：`runner.cpus: 4`（4c8g），
`docker.image: node:24`，stages 依次 `npm install -g pnpm@12.15.0`、装系统依赖、
`pnpm install --frozen-lockfile --ignore-scripts`、`pnpm run build`、`pnpm run check`、
`node ./test.mjs`。步骤顺序与 GitHub 的 `.github/workflows/checks.yml` 对齐，但不跑 GitHub
专属的 workflow lint。pnpm setup 不能省：`node:24` 只有 npm，没有 pnpm（见
[bin 在镜像里](../bug-fix/2026-11-14-cnb-pipeline-node-from-image.md)）。

通知放在可信事件 `pull_request.target` 的一条新流水线里，由 `scripts/ci-failure-notify.mjs`
完成：

- 只在「同一次 PR 操作的 `pull_request` 构建里，`name === "check"` 的流水线 status 为
  `error`」时动作；按 `CNB_PULL_REQUEST_SHA` 找该构建，按 PR 号（`eventUrl`）确认，
  按提交 SHA 在评论里去重。详细原因见
  [失败信号来源的修正](../bug-fix/2026-12-11-pr-failure-notify-status-source.md)。
- 停 review 的做法已废弃：`stop-build` 只接受 `--sn`，停的是整个构建号，会把失败的
  `check` 一起取消成 `cancel`，抹掉红信号。详见取代它的
  [bug-fix note](../bug-fix/2026-12-11-ci-notify-keeps-red-by-not-stopping-build.md)。
- 用 `cnb pulls post-pull-comment --work-mode` @ `CNB_PULL_REQUEST_PROPOSER`。`@` 的是 NPC
  时，工作模式让它拿到代码写权限推源分支；作者是人时该标志无副作用。

## 为什么不在 pull_request 的 endStages 里做

通知要读构建历史（`repo-cnb-history:r`）和写 PR 评论（`repo-notes:rw`）。`pull_request`
是不可信事件，未开工作模式的 `CNB_TOKEN` 没有读构建历史的权限；`.cnb.yml` 里的
`CNB_TOKEN_SCOPE` 声明改不动已下发的临时令牌（`#1035`、`#1024` 的实测）。所以通知交给
可信的 `pull_request.target`：按官方文档，它的令牌属于「其他可信事件」，自带
`repo-cnb-history:r` / `repo-cnb-detail:r` / `repo-notes:rw`，不需要也不能再申请 scope。
check 的 endStages 挂的 `report-failed-check` 后来也收窄了：PR 源分支事件不再开 Issue
（[#1071](../bug-fix/2026-12-11-pr-ci-red-ignored-by-issue-reporter.md)），PR 的红只由这里的
作者 @ 通知兜底。该事件与 `pull_request` 由同一次操作触发、
`CNB_PULL_REQUEST_SHA` 相同，按 SHA 定位不会误伤作者随后推的新提交。

## Alternatives considered

- **把通知放进 check pipeline 的 endStages，用 `CNB_TOKEN_SCOPE` 申请权限**：
  看起来最直接，但不可信事件的临时令牌权限已固定，scope 声明改不动它，读构建历史
  仍会 403。放弃。
- **用 `stop-build` 停掉 review pipeline**：见取代 note，停的是整个构建号，会把红改绿，
  放弃。
- **复用已有的 `report-failed-check.mjs`（开 Issue @CodeBuddy）**：它投递的是 Issue，
  不是 PR；而需求明确要 @ PR 作者，两者触发关系不同。保留原有钩子，
  不把它塞进新的语义。后来 #1071 进一步把 PR 事件从 report-failed-check 里排除，见
  [#1071 修复](../bug-fix/2026-12-11-pr-ci-red-ignored-by-issue-reporter.md)。

## Consequences

- PR 创建/源分支 push 后，CNB 上会多跑一条 4c8g 的 check 流水线；失败时产生一条带
  `--work-mode` 的 PR 评论，按提交去重不会重复刷屏。不停构建，红信号保持 `error`。
- `pull_request.target` 仍会跑原有的 merge-result / verify-agent-notes 检查；新增的 followup
  job 独立成一条 pipeline，不把两者揉进一个 stage。
- 通知脚本对 API 失败一律以 0 退出（endStages 不影响构建状态）；权限或网络出问题时最坏
  情况是没通知到，而不是把构建结果改红。
