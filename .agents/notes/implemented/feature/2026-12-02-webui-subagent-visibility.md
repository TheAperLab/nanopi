# Agent Note: webui 能看到 subagent 的进度和报告

Status: implemented

## Problem

ISSUE #978：webui 里能派发 subagent，但看不到它跑到哪一步，也看不到它返回的报告。

`pi-subagent-mini` 的状态本来只走两条 TUI 路径：一个每秒刷新的 widget channel（进度），
一个 `subagent-complete` custom message（最终报告）。webui 绑定模块时传的是 headless UI context，
widget 没地方画；转写读取只认 `message` entry，`custom_message` 被整体跳过；
`onEvent` 的 `message_end` 也只处理 assistant/tool。结果是任务在后台跑完，浏览器里只有一张派发卡和
一句模型自己的总结，用户无法核对子代理到底做了什么。

## Decision

把已有数据顺着 webui 自己的 transport 送进浏览器，不改子代理的运行方式：

- `ModuleWidgetChannelContext.subscribe(listener)` 成为 channel 的只读旁听口。它和 `transform` 分工：
  transform 把内容画成 TUI widget，subscribe 只把最新内容交给非 TUI 消费者，两者都收到当前值 replay。
  webui 在 `beginTurn` 时订阅 `SUBAGENT_VIEW_CHANNEL`，把 `SubagentViewEntry` 转成 `WebuiSubagentJob`
  后用 `subagents` SSE 事件发给这个会话的所有订阅者。首帧（`attach`/`follow`）各发一次快照，
  之后只在 channel 变化时发；`agent_settled` 再发一次终态，保证收尾状态不会停在 running。
  WebUI 的 headless 注册表连接同一个数据通道，`hasUI()` 仍表示是否能打开终端对话框。
- 子任务可以在父回合结束后继续运行。`GET /chat/active?session_id=…` 从该会话已打开的运行时读取同一份快照，
  供加载会话和空闲时更新。读取不启动运行时，也不延长运行时的空闲回收时限。浏览器发现运行中或排队的任务时，
  用现有的一秒轮询更新进度。没有活跃任务时恢复长轮询。回合内的更新仍走 SSE。
  轮询同时追踪[会话已结束的回合](../bug-fix/2026-12-11-webui-subagent-polling.md)，避免短回合从两次快照之间漏掉。
- `subagent-complete` custom message 在 `message_end` 上发 `subagent_report`，并在
  `readSessionMessages` 里把 `custom_message` entry 转成 `role: "subagent"` 的转写行。
  只认 `subagent-complete`，`btw` 等其他 custom 类型保持隐藏。
- 前端把 `subagents` 快照放进一个可折叠卡片。任务开始和全部收尾时更新默认展开状态，用户可以随时开合。
  收尾后显示成功任务数与总数。列表在输入框上方独立滚动，留出聊天记录和输入框的空间。
  `subagent_report` 和重载后的转写行渲染成独立 `subagent` 消息：
  状态、耗时、工具数、最近活动、brief 和报告都能就地展开。
- 文本增量和本轮用量只更新正在生成的 assistant 消息。`tool_output` 携带调用 ID 与完整输出快照，同一调用的新快照替换旧快照。并行任务的输出按调用 ID 分发。

## Alternatives considered

- **让 webui 自己实现 widget host，把 channel 内容画成终端行。** 最强理由：复用 TUI 那一套 contract，
  不碰 channel 接口。否决理由：webui 的 UI 是 React，不是 TUI 组件树；widget host 画出来的
  string/component 无处挂载，反而要再包一层假终端。
- **让 `subagent` 工具返回时直接把报告塞进 tool_result。** 最强理由：转写天然可见，不用新事件。
  否决理由：工具 `spawn` 立刻返回job id、报告在几分钟后由 custom message 送达；把两者合并会破坏
  `wait/status` 的契约，也覆盖不了任务在父会话空闲时结束的情况。
- **在 webui 后端轮询 session file 找 `subagent` archive entry。** 最强理由：不改运行时接口。
  否决理由：archive 是 `custom` entry，不进转写投影；每秒扫盘既慢又会和会话写入竞争，
  而且拿不到正在跑的 job 的进度。
- **为每个打开的会话单独维持一条进度 SSE。** 可以在 channel 更新时立即推送。活跃任务本身每秒刷新一次，
  `/chat/active` 已有会话范围和一秒轮询，直接挂载快照省去第二条连接的重连与清理。
- **custom message 直接映射为普通 assistant 行。** 最强理由：前端零改动。否决理由：报告和真正的
  模型回复混在一起，无法给出状态/scope/进度这类结构化信息，也难以区分哪些是子代理产出。

## Consequences

- 收益：用户在 webui 里能看到每个 job 的状态、scope、最近活动、brief 和报告；重载会话后报告仍在转写里。
- 代价：`ModuleWidgetChannelContext` 多一个 `subscribe`，所有提供自定义 UI context 的 mode 和
  test harness 都要补一个 no-op 实现（`interactive`/`rpc`/registry no-op/harness 已更新）。
- 代价：同一份 job 快照可能在 `subagents` 事件和 `subagent_report` 行里各出现一次；
  前者是进度、后者是转写记录，语义不同，前端分别放在卡片和消息里。
- 代价：父回合空闲但子任务活跃时，每个查看该会话的标签页每秒取一次快照。
- 验证：`packages/coding-agent/test/webui-subagent-stream.test.ts` 用 HTTP/SSE 验证非空任务快照和报告；
  同时验证父回合空闲时的快照、任务终态和会话范围。`packages/coding-agent/test/webui-session-lock.test.ts`
  验证 WebUI 按需打开的会话在回合之间也能读取快照；
  `packages/coding-agent/test/webui-subagent-history.test.ts` 钉住 custom message 到转写行的映射；
  `packages/webui/test/chat-usage-refresh.test.ts` 验证两个并行工具的输出、报告之后的模型回复和空闲会话的进度恢复。
