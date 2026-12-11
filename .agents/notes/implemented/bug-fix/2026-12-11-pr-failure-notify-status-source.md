# Agent Note: PR 失败通知改读 check 流水线状态，不再用 CNB_PIPELINE_STATUS

Status: implemented

## Problem

Issue #1065 要求 CI 红时 @ PR 作者（带工作模式）并停掉本轮自动 review。`scripts/ci-failure-notify.mjs`
最初用 `CNB_PIPELINE_STATUS === "error"` 当唯一开关，并挂在 `pull_request.target` 的普通 stage 里：

- `CNB_PIPELINE_STATUS` 是平台为 endStages 准备的变量，反映当前流水线自身所属构建的状态。
  通知脚本既不在 endStages，跑的又是 `pull_request.target` 构建，而 check 跑在 `pull_request`
  事件的另一条构建里——两者不是同一个构建。
- 后果：check 红时 target 这条流水线自身照常跑完，脚本在该变量上永远 early exit，
  @ 作者与 stop-build 都不触发，PR 宣称的两个功能实际都不生效。

评审 #2131271069286084608 指出该问题。

## Decision

`scripts/ci-failure-notify.mjs` 先按 `CNB_PULL_REQUEST_SHA` + `eventUrl` 找到同一次 PR 操作的
`pull_request` 构建，再读它 `get-build-status` 的 `pipelinesStatus`：按 `name === "check"` 定位
check 流水线，只在其 `status === "error"` 时继续。整体构建状态此时可能还是 `pending`，不能当
判定；本流水线 stage 的 `CNB_PIPELINE_STATUS` 更不能，它属于 target 构建。

拿到的 `pipelinesStatus` 复用给 stop-build：按 stage 名 `review pr` 找到待停流水线，但传
`stop-build --sn` 的是构建号 `prBuild.sn`，而不是带 `-001` 后缀的 pipeline id（后者只有
`pipelinesStatus` 的 key 与 `id` 字段用得上）。

## Alternatives considered

- **保留 `CNB_PIPELINE_STATUS`，把通知 stage 挪到 endStages**：即便能拿到值，也是 target
  构建自身的状态，不是 check 那条构建的结论；check 红时 target 构建整体仍可能是 success。
  信号源不对，放弃。
- **把通知与 stop-build 放进 check 流水线自己的 endStages**：不可信事件 `pull_request`
  的临时令牌没有 `repo-cnb-trigger:rw`，CNB_TOKEN_SCOPE 声明改不动它，stop-build 仍会
  403。沿用 [原决策](../process/2026-12-11-pr-ci-check-notify-and-review-stop.md) 的可信事件方案。

## Consequences

- `scripts/ci-failure-notify.test.mjs` 的 fixture 故意让 `CNB_PIPELINE_STATUS=error`、
  check 流水线为 `success`，断言不通知；红时才断言 stop-build 用构建号并 @ 作者。判定来源
  被测试锁住。
- 读 `get-build-status` 失败或缺 check 流水线时以 0 退出，最多漏一次通知，不改构建结论。
