# Agent Note: 写代码的两条 NPC 流水线按需导入密钥仓库 PAT

Status: implemented

## Problem

Issue #1024 的自动循环修复要能推代码。CNB 临时令牌 `CNB_TOKEN` 的权限由「事件类型 × 工作模式」决定，
`.cnb.yml` 里的 `CNB_TOKEN_SCOPE: repo-code:rw` 改不动已下发的临时令牌；`pull_request` 与未开工作模式的
评论场景拿到的仍是 `repo-code:r`，推代码必然 403。用户已在密钥仓库 `shinytale/keys` 的 `env.yml` 注入
个人访问令牌 `CCNB_TOKEN`，但原来只有 `main.push` 的镜像 job 导入了该密钥文件，两条会写代码的 NPC
流水线（`issue.comment@npc` / `pull_request.comment@npc`）都没有 imports，会话里看不到 `CCNB_TOKEN`。

## Decision

在 `issue.comment@npc` 与 `pull_request.comment@npc` 的 `npc go` stage 上加 `imports`，引用
`https://cnb.cool/shinytale/keys/-/blob/main/env.yml`，把密钥仓库里的 `CCNB_TOKEN` 注入会话。

关键取舍：

- imports 放在 `npc go` stage 而不是整条 Pipeline：只有这个 stage 需要密钥，`install git hooks`
  等无关 stage 不该拿到。密钥仓库一旦被引用，文件里所有 key 都会注入，作用域越窄暴露面越小。
- 沿用变量名 `CCNB_TOKEN`，不复用内置 `CNB_TOKEN`：官方语法里 `env` 与 `imports` 的 key 冲突时
  `env` 优先，而任务级 env 又会覆盖 imports。用不同名才能确保注入的 PAT 不被内置临时令牌压掉；
  `cnb` CLI 与 git credential helper 默认读 `CNB_TOKEN`，所以脚本里必须显式拿 `CCNB_TOKEN` 去调用
  API / 认证，不能指望改名自动生效。
- 不改 `pull_request` 自动审查流水线：它只提交评审（`repo-pr:rw`），职责不是推代码，自动循环修复
  按 [PR 自动审查流水线](2026-12-07-pr-review-loop-pipeline.md) 的既有分工走工作模式触发。

## Alternatives considered

- **在整条 Pipeline 级加 imports**：写法更短，但会把密钥注入 `install git hooks` 等所有 stage，
  扩大暴露面；密钥就近到使用它的 stage 更稳。
- **把 PAT 注入成 `CNB_TOKEN` 覆盖内置令牌**：`env` 与 Job 级 env 会覆盖 imports，同名注入必被
  内置临时令牌压制，且 `CNB_` 是系统保留前缀，自定义变量不应占用。
- **继续只靠 `CNB_TOKEN_SCOPE` 申请写权限**：文档与实测都表明该声明对临时令牌无效，权限仍按事件
  和工作模式签发，解决不了推代码 403。

## Consequences

- 两条 NPC 会话里能读到 `CCNB_TOKEN`。后续要让 NPC 真用它推代码，还需在 NPC 的提示词或脚本里显式
  读取该变量（如 `git -c http.extraheader` 或 `cnb` CLI 的令牌参数）调用 API / 认证；仅注入不会
  自动改变 `cnb`/git 默认使用的 `CNB_TOKEN`。
- 密钥文件 `env.yml` 的 `allow_events` 必须放行 `issue.comment@npc` 与 `pull_request.comment@npc`，
  `allow_slugs` 要包含 `shinytale/agent/nanopi`，否则平台权限检查会拒绝引用，构建里依然看不到变量。
  官方明确不建议对这两个 NPC 事件放行（流水线配置由 NPC 提供方控制），此处是用户明确要求后接受的风险。
- 若 `CCNB_TOKEN` 的 scope 不含 `repo-code:rw`（以及 `npc-start --workMode` 需要的
  `repo-npc-start:rw`），推代码仍会 403；这属于密钥内容问题，需要用户在密钥仓库里确认/补齐 scope。
