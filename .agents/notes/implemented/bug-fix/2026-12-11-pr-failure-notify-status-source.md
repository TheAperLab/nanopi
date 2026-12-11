# Agent Note: PR 失败通知改读 check 流水线状态，不再用 CNB_PIPELINE_STATUS

Status: implemented

> 部分取代：停止 review 的做法以
> [CI 失败通知保住红信号](2026-12-11-ci-notify-keeps-red-by-not-stopping-build.md) 为准；
> 判定时机与信号来源以
> [失败通知改挂到 check 的 endStages](2026-12-11-pr-check-notify-runs-after-terminal-status.md)
> 为准——本 note 的「读 pipelinesStatus」方案有 target stage 抢跑的时序问题。

## Problem

Issue #1065 要求 CI 红时 @ PR 作者（带工作模式），并停掉本轮自动 review（后者后来作废）。
`scripts/ci-failure-notify.mjs` 最初用 `CNB_PIPELINE_STATUS === "error"` 当唯一开关，
并挂在 `pull_request.target` 的普通 stage 里：

- `CNB_PIPELINE_STATUS` 是平台为 endStages 准备的变量，反映当前流水线自身所属构建的状态。
  通知脚本既不在 endStages，跑的又是 `pull_request.target` 构建，而 check 跑在 `pull_request`
  事件的另一条构建里——两者不是同一个构建。
- 后果：check 红时 target 这条流水线自身照常跑完，脚本在该变量上永远 early exit，
  @ 作者不触发，PR 宣称的通知功能实际不生效。

评审 #2131271069286084608 指出该问题。

## Decision

`scripts/ci-failure-notify.mjs` 先按 `CNB_PULL_REQUEST_SHA` + `eventUrl` 找到同一次 PR 操作的
`pull_request` 构建，再读它 `get-build-status` 的 `pipelinesStatus`：按 `name === "check"` 定位
check 流水线，只在其 `status === "error"` 时继续。整体构建状态此时可能还是 `pending`，不能当
判定；本流水线 stage 的 `CNB_PIPELINE_STATUS` 更不能，它属于 target 构建。

`pipelinesStatus` 只用于判定 check 成败；原先还复用它去 stop-build，但那个做法已被推翻
（见文首链接），脚本现在不调用 stop-build。

## Alternatives considered

- **保留 `CNB_PIPELINE_STATUS`，把通知 stage 挪到 endStages**：即便能拿到值，也是 target
  构建自身的状态，不是 check 那条构建的结论；check 红时 target 构建整体仍可能是 success。
  信号源不对，放弃。
- **把通知放进 check 流水线自己的 endStages**：不可信事件 `pull_request` 的临时令牌
  没有读构建历史的 scope，CNB_TOKEN_SCOPE 声明改不动它。沿用
  [原决策](../process/2026-12-11-pr-ci-check-notify-and-review-stop.md) 的可信事件方案。

## Consequences

- `scripts/ci-failure-notify.test.mjs` 的 fixture 故意让 `CNB_PIPELINE_STATUS=error`、
  check 流水线为 `success`，断言不通知；红时才断言 @ 作者并带工作模式。判定来源被测试锁住。
- 读 `get-build-status` 失败或缺 check 流水线时以 0 退出，最多漏一次通知，不改构建结论。
