# Agent Note: WebUI 问答和权限卡片属于创建它们的会话

Status: implemented

## Problem

会话 A、B 并行时，每个回合都订阅进程级问答和权限队列。A 产生的卡片会被 B 的 SSE 消费并标成 B，回答入口也不核对会话。结束一个会话可以清掉另一个会话的等待。另一个问题是 WebUI 创建后续会话时没有把启动时的模块配置带过去，后续会话可能根本不加载提问工具和权限门禁。

## Decision

- `ExtraBridge.promptsForSession(sessionId)` 为每个会话创建独立的问答和权限队列，各自只展示队首。问答工具、计划退出确认和权限门禁都从自己的宿主会话拿 ID；是否有 SSE 读者、哪个回合最后启动不决定归属。
- 两种卡片都使用进程内唯一的请求号。`/chat/user-input` 和 `/chat/permission` 同时匹配 `session_id` 与 `request_id`；不从工具名或 provider 的工具调用 ID 猜权限目标。解释仍保持同一张卡片，后续决定与原始请求关联，即使它早于门禁的第二次等待到达。
- WebUI 服务只订阅一次，向所属回合的 SSE 发送卡片及结算事件。重新附着时补发待答卡片；`/chat/active?session_id=…` 也返回该会话的卡片，因此没有 SSE 的计划确认不会丢失。无会话参数时只返回回合列表。
- 运行级 `AbortSignal` 只取消本回合的待答请求；关闭或替换会话只清它自己的队列。新 WebUI 运行时重放启动时的资源配置，并以 WebUI 模式绑定模块，保证新会话也实际加载问答和门禁。

这在 [WebUI 单会话视图](../architecture/2026-11-13-webui-is-one-conversation-not-a-chat-hub.md) 内工作：同一会话的两个标签可看到同一张卡。它不是新的用户权限边界，daemon 仍以同一个 bearer token 服务这些标签。

## Alternatives considered

- **在前端按 SSE 帧里的 `session_id` 过滤。** 改动少，但旧服务端正是在转发时把同一张卡标上不同会话 ID；前端无法恢复真实归属，也防不住错误回答或取消。
- **只给全局队列的条目标上会话。** 可以隔离事件和回答，但 A 等待确认时，B 的卡会排在看不见的全局队尾。每会话队列复用现有队首语义，允许独立结算。
- **复用工具调用 ID 作为权限卡片键。** 不需要新的字段，但不同 provider 请求可复用同一个调用 ID；生成请求号才能拒绝带旧卡片 ID 的回答。

## Consequences

会话之间不再串卡，也不互相阻塞或清理等待。进程仍保留每个运行中会话的内存队列，到会话关闭时释放，不写入转录。WebUI API 客户端需要和 daemon 同步使用新的卡片身份字段；运行模式开关仍是进程级设置。

## Testing

- `packages/coding-agent/test/webui-user-input.test.ts`：在两个并行会话中使用固定假模型，核对 SSE、主动查询、交叉回答拒绝和各自的工具结果；覆盖无 SSE 的问答。
- `packages/coding-agent/test/webui-permission-card.test.ts`：相同工具调用 ID 的两张卡并行等待，核对解释、重新附着、停止一个会话后另一个仍能答复，以及换目录后新会话仍加载门禁。
- `packages/extra/test/permissions.test.ts`、`packages/extra/test/webui-mode-wiring.test.ts`：解释后的即时决定、取消和按会话关闭。
- `packages/webui/test/chat-active.test.ts`：前端按会话解析轮询结果并携带两个身份字段回答。
