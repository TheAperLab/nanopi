# Agent Note: PR 加构建检查流水线，失败时 @作者并终止 review

Status: implemented

## Problem

Issue #1065 要求 `.cnb.yml` 的 PR 事件补一条 check 流水线，跑构建、检查、测试；CI 红时
@ 提交作者并终止 review 工作流。补充约束：仓库的 PR 自动审查会点名 NPC 作者，@ 时必须
开工作模式（`#1035`：不带时 NPC 拿不到 `repo-code:rw`，推不动源分支）。

## Decision

在 `$` 下给 `pull_request` 事件加第二条流水线 `check`：`runner.cpus: 2`（2c4g），
`docker.image: node:24`，stages 依次 `npm install -g pnpm@12.15.0`、装系统依赖、
`pnpm install --frozen-lockfile --ignore-scripts`、`pnpm run build`、`pnpm run check`、
`node ./test.mjs`。步骤顺序与 GitHub 的 `.github/workflows/checks.yml` 对齐，但不跑 GitHub
专属的 workflow lint。pnpm setup 不能省：`node:24` 只有 npm，没有 pnpm（见
[bin 在镜像里](../bug-fix/2026-11-14-cnb-pipeline-node-from-image.md)）。

通知与终止放在可信事件 `pull_request.target` 的一条新流水线里，由 `scripts/ci-failure-notify.mjs`
完成：

- 失败判定读同一次 PR 构建详情里名为 `check` 的 pipeline 状态，仅当其 `status === "error"`
  时动作；按 `CNB_PULL_REQUEST_SHA` 找 `pull_request` 构建，按 PR 号（`eventUrl`）确认，
  按提交 SHA 在评论里去重。不能读本流水线的 `CNB_PIPELINE_STATUS`：那是平台给 endStages
  的变量，普通 stage 里不注入（评审指出此脚本挂在普通 stage，旧写法必然提前退出）。
- target 与 pull_request 由同一次操作几乎同时触发，本 stage 秒级就跑到判定点，而 check
  此时在 pending/start（还在装 pnpm、装系统依赖、pnpm install、分流检查）。脚本必须轮询
  同一次构建的 `get-build-status`，直到 `check` 进入终态（success/error/cancel）再判定；
  pending/start 直接退出会把「还没跑完」当成「不用通知」，导致失败时既不 @ 也不停 review。
  轮询有总时长上限（默认 30min），超时放弃，避免 API 异常把 stage 永久挂住。测试用
  `CI_NOTIFY_POLL_INTERVAL_MS` / `CI_NOTIFY_POLL_TIMEOUT_MS` 提速。
- 从该构建的 `pipelinesStatus` 里找 stage 名为 `review pr` 的 pipeline，调
  `cnb build stop-build` 停掉它，避免红构建上还落评审结论。
- 用 `cnb pulls post-pull-comment --work-mode` @ `CNB_PULL_REQUEST_PROPOSER`。`@` 的是 NPC
  时，工作模式让它拿到代码写权限推源分支；作者是人时该标志无副作用。

## 为什么不在 pull_request 的 endStages 里做

`pull_request` 是不可信事件，未开工作模式时 `CNB_TOKEN` 没有 `repo-cnb-trigger:rw`，
而停构建要这个权限。`.cnb.yml` 里的 `CNB_TOKEN_SCOPE` 声明改不动已下发的临时令牌
（`#1035`、`#1024` 的实测），所以 check 的 endStages 只做原有的失败报 Issue，
通知与终止交给可信的 `pull_request.target`。该事件与 `pull_request` 由同一次操作触发、
`CNB_PULL_REQUEST_SHA` 相同，按 SHA 定位不会误伤作者随后推的新提交。

## Alternatives considered

- **把通知和 stop-build 放进 check pipeline 的 endStages，用 `CNB_TOKEN_SCOPE` 申请权限**：
  看起来最直接，但不可信事件的临时令牌权限已固定，scope 声明改不动它，`stop-build`
  仍会 403。放弃。
- **复用已有的 `report-failed-check.mjs`（开 Issue @CodeBuddy）**：它投递的是 Issue，
  不是 PR；而需求明确要 @ PR 作者并终止本轮 review，两者触发关系不同。保留原有钩子，
  不把它塞进新的语义。
- **读本流水线的 `CNB_PIPELINE_STATUS`**：该变量是 endStages 专属，普通 stage 里没有；
  旧实现据此判定会一直提前退出，通知和停 review 从不触发。改为从目标 `pull_request`
  构建的 `get-build-status` 详情里看 `check` pipeline 的终态，与停 review 复用同一次请求。
- **target 侧第一次读到 check 是 pending/start 就当无事可做退出**：target 与 pull_request
  同时触发，本 stage 跑得比 check 快，必然一上来就命中「nothing to do」提前退出；
  check 真红时也收不到通知、review 不会被终止（评审在本 PR 的第三轮指出）。改为轮询到
  终态再判定。
- **把通知放进 check pipeline 的 endStages 读 `CNB_PIPELINE_STATUS`**：endStages 确实在
  stages 跑完后执行、能拿到本流水线终态，但 `pull_request` 是不可信事件，令牌没有
  `repo-cnb-trigger:rw`，停 review 的 `stop-build` 会 403；scope 声明改不动内置令牌。
  保持通知在可信的 target 侧，靠轮询解决时序。

## Consequences

- PR 创建/源分支 push 后，CNB 上会多跑一条 2c4g 的 check 流水线；失败时产生一条带
  `--work-mode` 的 PR 评论并停掉同一次操作的 review pipeline，按提交去重不会重复刷屏。
- `pull_request.target` 仍会跑原有的 merge-result / verify-agent-notes 检查；新增的 followup
  job 独立成一条 pipeline，不把两者揉进一个 stage。
- 通知脚本对 API 失败一律以 0 退出（endStages 不影响构建状态）；权限或网络出问题时最坏
  情况是没通知到，而不是把构建结果改红。
