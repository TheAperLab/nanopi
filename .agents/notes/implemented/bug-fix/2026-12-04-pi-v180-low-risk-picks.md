# Agent Note: pi v1.8.0 第二梯队的两处低风险移植

Status: implemented

Ref: shinytale/agent/nanopi#1000（承接 PR #999 的第一梯队）

## Problem

Issue #1000 列出上游 `earendil-works/pi` `v1.7.0...v1.8.0` 剩下的四个候选：`c0b022eb1`、`12a7ca7ee`、`9063e9d1f`、`49e0b0065`。前两个是纯缺陷，后两个分别改 `SessionManager.open()` 的行为契约和扩展 API。一次全做会把 breaking change 和 bugfix 混进同一个 PR，评审和 release note 都说不清。

两处缺陷在本地都能复现：

- 两个 `prompt()` 在同一 tick 到达空闲会话，会各自通过一次 `isStreaming` 检查后都进 `_startRun()`；第二个在 `agent.prompt()` 抛 `Agent is already processing a prompt`，并且已经发过 `before_agent_start`、消费过待发消息、发过 `agent_settled`。
- `/tree` 选中 user message 回退时，新 leaf 是选中消息的父节点，但摘要收集到选中消息为止，于是离开上下文的 prompt 反而没被总结（`hello` / `hi` / `migrate the parser…` / `Done.` 选第二个 prompt，摘要里只剩 `Done.`）。

## Decision

分两处改写本地对应文件，保留 nanopi 的方法名与包结构，不照抄上游 diff。

`c0b022eb1`（同 tick 双 prompt）：`prompt()` 在模板展开后、`_startRun()` 前各查一次 `isStreaming`，两处都走新的 `_queuePrompt()`。第二次检查紧跟 `_startRun()`，中间没有 `await`，所以只有一个 prompt 能启动 run。本地没有上游的 `_preparePrompt` / `_validateModelAndAuth` 拆分，extension command、输入事件、模板展开都内联在 `prompt()` 里，因此不引入那两个方法；本地也没有 `_promptPreflightCount`，run 活跃状态由 `_isAgentRunActive`（`isStreaming`）表达。保留本地 `_queueSteer` 的 `steerInterrupt` 参数，`_queuePrompt()` 一并转发。

`12a7ca7ee`（`/tree` 摘要选中 prompt）：新增并导出 `resolveTreeNavigationTarget(entry)`，把「新 leaf + 编辑器文本」的计算集中到一处。`navigateTree()` 先算 `newLeafId`，再用它调 `collectEntriesForBranchSummary()`，使离开上下文的 user/custom message 进入摘要；`collectEntriesForBranchSummary()` 第三参数从 `string` 放宽到 `string | null`，`null` 表示根（`getBranch(undefined)` 会返回当前分支，所以根路径必须是空数组）。交互层 no-op 判断也复用该 helper：选中 leaf 上的 user message 不再被当成「已经在这」。选 assistant message 仍是 no-op。

`9063e9d1f` 只移植「记录自定义 session dir」的一半：`SessionManager` 记住创建时的非默认目录，`usesDefaultSessionDir()` 读这个字段；runtime 在 `/new`、fork、resume、import 里传 `getCustomSessionDir()` 而不是当前 `getSessionDir()`。这样显式 `--session-dir` 的意图在这些路径上不会丢。`SessionManager.open(path)` 不带 `sessionDir` 时仍从文件父目录派生，本地不引入上游的 breaking change（新会话改到 header cwd 默认目录）、推迟建目录、或 resume hint 格式改动。`49e0b0065` 仍是 feature，要先确认 subagent 费用是否真的要计入父 session。

## Alternatives considered

- **整包 cherry-pick 这四个上游提交**：上游 `agent-session.ts` 有 `_preparePrompt` / `_validateModelAndAuth` 拆分和 `_promptPreflightCount`，本地没有；扩展体系是 `src/core/modules/` 而非上游的 `src/core/extensions/`。硬贴会带进本地不存在的契约，冲突成本高于逐处改写。
- **整包做 `9063e9d1f`**：它改 `SessionManager.open(path)` 的公开行为，SDK 调用方需要显式传 `sessionDir` 才能保留旧行为；还连带推迟建目录、改 resume hint、runtime 与交互层十几处接线。本地已有更早的「session cwd 不存在」处理（`session-cwd.ts` + `forkToCwd`），用户在 cwd 消失时可选 fork 到当前目录并把选择落盘，覆盖上游 trace 的主要场景。整包更彻底但更贵，且要把 breaking change 和两处 bugfix 混进同一 PR。
- **把 `49e0b0065` 一起做以「顺手补齐」**：本地 `SessionManager.appendUsage()` 和 cache-warmer 已在用，缺的是扩展面接线，但本地没有确认的 subagent 计费需求；没有消费者的 feature 会增加 API 面却无法验证语义。
- **只加第二次 `isStreaming` 检查，不抽 `_queuePrompt()`**：两处排队逻辑会复制三份（steer / followUp / preflightResult），后续改排队语义容易漏改其中一处。

## Consequences

- 同 tick 的两个 `prompt()` 只产生一个 `agent_start`，第二个按 `streamingBehavior` 排队；第二个不带 `streamingBehavior` 时明确报错，且不影响第一个 run。排队协议对「从 async `input` handler 同时释放的多个 prompt」也成立。
- `/tree` 分支摘要现在包含被放弃的 user/custom prompt；选中第一个 prompt 会回到根并把该 prompt 写进摘要；`session_before_tree` 的 `entriesToSummarize` 与 `commonAncestorId` 跟着新 leaf 计算。选 assistant message 的行为不变。
- 移植时把 custom message 的断言从「摘要文本包含它」降级为「它进入 `entriesToSummarize` 且编辑器文本恢复」：本地 `generateBranchSummary()` 用 `convertToLlm(messages)` 的默认 codecs，未注册 codec 的 custom type 会被投影丢弃，这是本地既有行为，不属于这次修复范围。
- 回归测试：`packages/coding-agent/test/suite/agent-session-prompt.test.ts`、`packages/coding-agent/test/suite/regressions/12576-tree-summary-selected-user-message.test.ts`、`packages/coding-agent/test/interactive-mode-tree-navigation.test.ts`。`pnpm run check` 通过。

`9063e9d1f` 的自定义 dir 记录由 `packages/coding-agent/test/session-manager/file-operations.test.ts` 和 `packages/coding-agent/test/suite/agent-session-runtime.test.ts` 覆盖：显式目录会被记录，`/new`、resume 后仍落在该目录；`open()` 不带目录仍从文件父目录派生，旧行为不变。
