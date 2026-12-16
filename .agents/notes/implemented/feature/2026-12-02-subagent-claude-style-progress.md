# Agent Note: subagent 的树形进度与只读任务弹层

Status: implemented

## Problem

subagent 的运行区把 job scope 当作主会话的 `Search` 行；收到任意报告或主会话结束时，
整个 Exploring 区都会收起。两个子代理同时运行时，第一个报告会让另一个仍在运行的任务
离开屏幕。查看器的左右双栏又把窄终端的任务说明挤成几个字符，只能看到打开时的快照。

CLI 的任务预览和运行状态采用 Claude Code Best 的展示方式：树形进度、单列任务列表、
独立的只读详情；任务执行和报告交付仍由原来的 runner 负责。

## Decision

- `shared-channels.ts` 的 `SUBAGENT_CHANNEL` 传 pending jobs，`SUBAGENT_VIEW_CHANNEL`
  传全部 jobs。两者都使用 `SubagentViewEntry` 数据，不再传 ANSI 行再反向解析出任务。
  前者绘制 editor 下方的 live tree，后者向查看器提供快照，不能合并成一个 widget。
- `pi-ui/src/subagent-presentation.ts` 共享状态、计数和树形行。job 保留自己的
  `Agent (scope)` 标题、id、耗时和最近工具活动，不混入主会话的探索历史。live tree 只随
  pending job 集合消失，不随主会话 `agent_settled` 或另一个 child 的报告消失。
  终端行数不足时压缩为每 job 一行，并提示被省略的任务数和查看入口。
- `pi-subagent-mini/src/progress.ts` 只观察已有 NDJSON 事件：`tool_execution_start`
  增加工具计数，保留最近三个工具摘要；assistant `message_end` 更新 tokens，口径为
  最近一次 input/cache 加各轮 output。它不参与成功判定、重试、依赖释放、报告文本或归档
  usage。没有观测值的外部 CLI 和恢复任务不伪造工具计数；已有 usage 仍可展示。
- `description` 用于任务标题，完整 brief 单独放进 `prompt`。标题不再把 runner 添加的
  `Task:` 包装当作用户任务的一部分；描述可复用归档已有的 scope 字段，不新增归档版本。
- 查看器采用 `Background tasks` 单列列表，Enter 在同一个 overlay 内进入详情。
  详情按 Progress、Prompt、Result/Error 分节；Esc 返回列表，再按 Esc 退出。
  channel 更新保留当前选中的 job id，并更新已经打开的详情，不重新创建 overlay。
- `/subagents` 与空编辑框的 Down 入口保留。导航、确认、退出和提示读取已有的
  `tui.select.*` / `tui.editor.*` 键位；查看器不提供 stop/continue，也不写编辑框或主 transcript。

参考实现来自实际克隆的 [Claude Code Best](https://github.com/claude-code-best/claude-code/tree/27589d0eb97c57c5c5e7bb066e35b4f2df925d01)：
`src/components/AgentProgressLine.tsx`、`src/components/tasks/BackgroundTasksDialog.tsx`、
`src/components/tasks/AsyncAgentDetailDialog.tsx`。采用其布局与层次，颜色继续使用 nanopi 的 Theme token。

## Alternatives considered

- **只替换 Exploring 行的文字和颜色。** 改动最小，原有 channel 和查看器都不用调整。
  但 ANSI 反向解析仍会把 queued 行和任务说明当作 Search，主会话结束仍会隐藏运行中的
  child；必须让任务数据和主会话探索区分离。
- **把完整 child stdout 流接入主 transcript。** 能获得最接近子会话的展示，也能复用
  主会话的消息组件。但中间工具结果不是父模型的报告，会扩大上下文和展示面。
  已有事件足够产生有界的进度摘要，完整报告继续走原交付路径。
- **给列表和详情各开一个 overlay。** 可以复用旧的两个组件，但 Enter 关闭列表后
  再开报告会丢失列表位置，Esc 也没有真正的返回目标。一个 overlay 的两种视图保留选择
  和焦点归属，不需要重新走主编辑器输入分发。

## Consequences

- 收益：多个 job 的状态彼此独立；工具数、耗时和最近活动可直接查看；详情在窄终端中按
  显示宽度折行，长报告可翻页到结尾，状态更新不必退出重开。
- 代价：live/view channel 的内部 payload 同步变更，生产者和皮肤必须一起更新。
  工具活动来自原生 nanopi 的事件，外部 CLI 没有相同事件时只显示其可用状态/usage。
  进度每秒刷新，恢复后的活动列表与工具数不从归档重建。
- 验证：`packages/coding-agent/test/pi-ui-subagent-viewer.test.ts`、
  `packages/coding-agent/test/pi-ui-subagent-presentation.test.ts` 和
  `packages/coding-agent/test/subagent-progress.test.ts` 覆盖布局、窄屏、翻页、键位和观测口径；
  `packages/coding-agent/test/suite/regressions/subagent-display-progress.test.ts` 用 faux harness
  与本地假 child 验证运行中快照、最终报告和归档 usage 的分离。

## Related decisions

- [只读 subagent 查看器](2026-11-28-subagent-readonly-viewer.md)：部分重叠。保留双通道、
  只读和编辑框入口契约；布局与打开时固定快照由本文替代，原有取舍不改写。
- [Transcript row contracts](../architecture/2026-11-04-transcript-row-contracts.md)：部分重叠。
  继续通过 row renderer/channel/custom overlay 扩展点绘制，不修改组件原型。
- [报告维持纯文本](../../rejected/feature/2026-11-07-subagent-report-stays-plain-text.md)：
  报告 schema 不在本次变更范围；进度是展示数据，不是新的结构化报告。
