# Agent Note: CI 失败通知不再停整个构建，保住 error 红信号

Status: implemented

## Problem

PR #1069 评审 #2131271420026368000 指出两处问题：

1. `scripts/ci-failure-notify.mjs`（原 `ci-failure-notify.mjs`）调
   `cnb build stop-build --sn <prBuild.sn>`，停的是**整个构建号**。`check` 与 `review pr`
   并行跑在同一个构建号下（`.cnb.yml` 的 `$` 规则），`check` 失败后停构建会连刚判定失败的
   `check` 一起取消，构建状态从 `error` 变成 `cancel`，CI 红信号被抹掉。代码从
   `pipelinesStatus` 里取出 `pipeline.id` 却没用——`stop-build --help` 只接受 `--repo` 和
   `--sn`，平台没有按 pipeline id 停的接口。
2. 评审还称 `pull_request.target` 是**可信事件**，`CNB_TOKEN` 自带 `repo-cnb-history:r` /
   `repo-cnb-detail:r`，但脚本没用 `CNB_TOKEN_SCOPE` 申请，`get-build-logs` /
   `get-build-status` 会 403。该前提经官方文档
   （`zh/build/build-in-env.md` 的权限分配表、`zh/build/trigger-rule.md` 的不可信事件列表）
   核对**不成立**：`pull_request.target` 不在不可信事件列表中，属于「其他可信事件」，
   令牌默认就带这两个只读 scope，不会 403。而且 `CNB_TOKEN_SCOPE` 对临时令牌无效
   （见 [NPC 流水线 scope](../process/2026-12-09-npc-pipelines-import-secret-env.md)），
   申请也申请不来。

## Decision

`ci-failure-notify.mjs` 删除整段停构建逻辑，只保留：按 SHA + PR 号找同一次操作的
`pull_request` 构建、按提交去重、用 `--work-mode` @ 作者。通知正文不再声称
「已终止本轮 review」，改为只说构建/检查/测试失败。

因为 `get-build-status` 也不再调用，真实需要的 scope 只有 `repo-cnb-history:r`
（`get-build-logs`），由可信事件的 `CNB_TOKEN` 默认提供；脚本和 `.cnb.yml` 的注释明确写出
这一点，不再暗示要用 `CNB_TOKEN_SCOPE` 申请。`stop-build` 不再被任何路径调用，
CI 红信号保住。

## Alternatives considered

- **按 pipeline.id 只停 review**：更强的语义，但 `cnb build stop-build` 只接受 `--sn`，
  平台没有按 pipeline id 停的接口。放弃，不能为了「停 review」牺牲红信号。
- **给 `pull_request.target` 的 job 加 `CNB_TOKEN_SCOPE: repo-cnb-history:r,repo-cnb-detail:r`**：
  评审的建议。核对文档后确认该事件令牌已自带这些 scope，且 scope 声明对临时令牌无效。
  放弃，加了也是无效配置，反而误导后来人。
- **把「停 review」从需求里去掉，同时保留通知**：这正是采用的方案；缺陷只在「停」这半边，
  @ 作者通知本身成立，保留。

## Consequences

- `check` 失败后不再有 stop-build 调用，构建状态保持 `error`，CI 门禁信号完整。
- 同一次 PR 操作里仍在跑的 `review pr` 可能继续落评审结论；@ 作者修完推新提交会触发
  新一轮 review，这是可以接受的代价，优先于保住红信号。
- 回归测试 `scripts/ci-failure-notify.test.mjs` 断言任何路径都不调用 `stop-build`，
  并校验通知带真实构建链接、`--work-mode`、提交标记去重。
- 与 [PR check 通知原设计](../process/2026-12-11-pr-ci-check-notify-and-review-stop.md) 是部分取代关系：
  那条 note 的流水线形状、可信事件选型、work-mode 理由仍成立；「停 review」与 scope 的
  具体结论以本 note 为准。
- 与 [失败信号来源的修正](2026-12-11-pr-failure-notify-status-source.md) 分工：那条 note 负责
  「check 成败读哪条流水线的 status」，本 note 负责「红信号不能被 stop-build 抹掉」。
