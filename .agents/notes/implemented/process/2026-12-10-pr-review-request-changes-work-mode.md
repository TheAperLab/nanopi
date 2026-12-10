# Agent Note: 点名 NPC 作者的评审要带 --work-mode

Status: implemented

## Problem

PR 自动审查发现属实问题后，[评审循环笔记](2026-12-07-pr-review-loop-pipeline.md)要求用
`@<作者>` 点名作者修。PR #1035 的作者是 NPC（CodeBuddy），OCI 用
`cnb pulls submit-review --event request_changes --body '@CodeBuddy …'` 点了它，却没有带
`--work-mode`。结果被召唤的作者 NPC 跑在 `pull_request.comment@npc` 事件里、工作模式为关，
`CNB_TOKEN` 只有 `repo-code:r`。它在 PR 里连续十几条评论反复尝试，用内置 `CNB_TOKEN`、
`CNB_TOKEN_FOR_CODEBUDDY`、密钥仓库 PAT、git credential helper 都推不动源分支：远端一律回
`Your token does not have the repo-code:rw scope required to push`（403）。

[导入密钥仓库 PAT 的笔记](2026-12-09-npc-pipelines-import-secret-env.md)在这条路上也救不了：
`CNB_TOKEN_SCOPE: repo-code:rw` 改不动已下发的临时令牌，imports 的变量又被同名内置 `CNB_TOKEN`
压掉，而密钥仓库是 secret repo，只读令牌连 `env.yml` 都读不到。根因不在变量名，而在工作模式
这个开关没打开。

## Decision

在 [`.agents/prompts/pr-cnb.md`](../../../prompts/pr-cnb.md) 的第 7 步写死：`request_changes`
的评审命令必须带 `--work-mode`。`cnb pulls comment` / `cnb issues comment` /
`cnb pulls submit-review` 的 `--work-mode` 对应评论编辑器右上角的「替我上班」，平台据此以
工作模式启动被 @ 的角色。开启后该次 `pull_request.comment@npc` 事件的 `CNB_TOKEN` 拿到
`repo-code:rw` / `repo-pr:rw`，作者 NPC 才推得动源分支、闭环修完再触发下一轮审查。

等价于把人工在评论区开「替我上班」的动作，前移到审查机器人提交评审的那条命令上：作者是人时
这个标志不影响对方，作者是 NPC 时它是推代码的必要条件。`approve` 分支不 @ 人，保持不带。

## Alternatives considered

- **靠 `CNB_TOKEN_SCOPE: repo-code:rw`（现状）**：声明改不动临时令牌的既有权限，官方权限表按
  「事件类型 × 工作模式」签发，`pull_request.comment@npc` 未开工作模式时就是 `repo-code:r`。
  这正是 #1035 里反复撞的 403，不能再当作解。
- **让密钥仓库的 PAT 注入会话后显式调用**：imports 同名变量被内置 `CNB_TOKEN` 压掉，改成不同名
  又需要密钥文件的 `allow_events` 放行 `pull_request.comment@npc`（官方明确不建议），且 PAT 的
  scope 还要自行保证含 `repo-code:rw`。链路长、暴露面大，而工作模式开关是平台原生路径。
- **让评审结论只写普通评论、由人手动在 PR 里 @ 并开工作模式**：把循环重新变回人工驱动，违背
  [评审循环笔记](2026-12-07-pr-review-loop-pipeline.md)「推新提交自动触发下一轮」的初衷。

## Consequences

- 审查机器人对 NPC 作者提 `request_changes` 时，该 NPC 以工作模式启动，能推源分支；对作者是人
  的 PR，`--work-mode` 只是给评论打标志，不改变对方权限。
- `request_changes` 是唯一会 @ 人的分支，也只有它需要 `--work-mode`；`approve` 不 @ 人，保持
  原样，避免给无意义的评审附加工作模式标志。
- 工作模式按云原生开发-CPU 核时 + AI Credits 计费（见评审循环笔记），NPC 作者被点名后会多消耗
  一次工作模式会话；这是闭环修代码应付的代价，与 #1035 里只读会话反复空转相比更省。
- 改审查口径仍只动 `.agents/prompts/pr-cnb.md` 一处；`.cnb.yml` 的 `pull_request` 流水线只读该
  文件，不需要同步改配置。
