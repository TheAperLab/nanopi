# Agent Note: MiniMax 论文对应的 harness 效率改造

Status: implemented

Related: [用隐藏内置模块把多次工具往返压成一次](2026-11-24-hidden-batch-tool-module.md)、[请求级缓存诊断与账本](2026-12-07-request-cache-diagnostics.md)

## Problem

ISSUE #1094 对照 MiniMax Code 论文指出四处可直接落地的效率缺口：`execute_many` 注册为 hidden 后模型永远看不到声明，等于死工具；没有 provider 无关的 tool_search，注册工具只能在系统提示里列一行或全量声明；skill catalog 没有预算，装到几百个会把前缀撑大；coordinator/worker 没有模型路由，`/status` 也没有把 token 和请求数配成一对。

## Decision

`execute_many` 改为 `model-only`：声明给模型、由 agent loop 执行，但不进 `ctx.executeTool()` 的可调用集合，避免工具递归批处理自己。

`tool-search` 模块提供 `tool_search`：注册时即声明，按名称/描述给注册工具打分，命中后调用 `setActiveTools()` 在下一请求携带完整 schema。搜索目录排除 `mcp__*` 工具：主会话的 extra 拦截器一律 block 这些工具，且系统提示要求用 `mcp` shell；把它们列为可激活会让模型多背一份无法调用的 schema。MCP 仍保持 wrapper + 子会话的隔离契约，避免外部 payload 进入主会话；本改动不改那条路径。

skill catalog 在 `formatSkillsForPrompt` 增加字符预算，默认取上下文窗口的 2% 且不超过 5k，按输入顺序截断到第一个超限项，始终保留第一个 skill。工具声明与 skill 目录属于不同 section，变化走后续 system message，不改写已缓存的前导消息。

subagent 的 `spawn/continue` 在未显式传 `model` 时读取 `settings.modelRouting.worker`，把 worker 固定到便宜模型，主会话保留强模型作为协调者。`/status` 增加 Efficiency 行，显示每请求输入 token、缓存读与缓存写。

## Alternatives considered

**保持 batch 为 hidden，另加一个可见的编排工具。** 会多一个近似重复的声明，且把“哪个入口可调用”变成两个概念。直接改变 exposure 更小，也不影响 `ctx.executeTool()` 的安全边界。

**把 tool_search 做成 provider 开关。** 论文里 Tool Search 的价值在 harness 层；OpenAI Responses 的 `defer_loading` 只覆盖一个 provider，其他路径依然要付全部声明成本。这里选择 provider 无关的注册表搜索。

**为 MCP 加一条主会话直接调用路径（`mcp_invoke`）。** 能省掉每次调用的 spawn 与子会话前缀，但会推翻 [MCP 子会话调用隔离](../../../implemented/architecture/2026-11-24-mcp-subagent-call-isolation.md) 的既有契约：外部 payload 不进主 transcript。该取舍属于 ISSUE #1094 的第 4 项，不在本次分配范围，因此没有实现。

**用 skill 使用记录做衰减排序。** 论文用 30 天衰减使用度，但本机没有使用事件表，新增持久化与隐私边界的成本大于收益。当前只做预算截断，顺序仍由加载顺序决定。

**只在启用 tool_search 的子会话里放行 `mcp__*`（或让搜索识别会话是否可调 MCP）。** 子会话本来就只会声明指定的工具，没有延迟声明成本；搜索的价值主要在主会话。extra 的拦截规则在包边界之外，搜索模块不能可靠判断某个会话是否允许调用 MCP，因此直接在 catalog 层按 `mcp__` 前缀排除。

## Consequences

- `execute_many` 现在占用一条工具声明；它的结果仍只在父调用的返回里出现一次，子调用继续走 hooks 与权限检查。
- `tool_search` 激活工具是下一请求生效：当前回合仍需按已声明工具行动。`mcp__*` 工具保持 `defaultActive: false`，只能由命名启用，主会话搜索不会列出它们，调用仍走 `mcp` wrapper。
- skill catalog 截断可能让排在后面的 skill 不可见；用户仍可用 `/skill:<name>` 显式加载文件内容。
- worker 路由只在没有显式 `model` 时生效；显式参数仍优先。

## Testing

- `packages/coding-agent/test/batch-tool.test.ts` 验证 exposure 与批量调用语义。
- `packages/coding-agent/test/tool-catalog.test.ts`、`packages/coding-agent/test/tool-search.test.ts` 验证摘要、排序、激活、空查询目录与 MCP 工具排除。
- `packages/coding-agent/test/skills.test.ts` 验证预算截断与零预算下至少保留一个技能。
- `packages/coding-agent/test/status-command.test.ts` 验证 Efficiency 行。
