# Agent Note: P1 修复排队消息、批次间 steering 和无界面问答

Status: implemented

## Problem

`todo.md` 的三条 P1 都是「消息进去了但没人执行 / 没人回答」：

- `/chat` 的 `queue:true` 把消息写入 `chatQueue`，但出队只挂在 `runDetached()` 上，而没有任何 transport 调用它。排队消息永远不会开始。
- `executeToolCallsSequential` 每个调用间隙都会轮询 steering。覆盖 `consumed` 会丢掉前一处取出的普通指令；后一个间隙收到中断指令时，提前返回也会丢掉已经取出的普通指令。
- `ask_user_question` 的无界面分支只要 bridge 模块存在就调用 `extraBridge.asks.ask()`。print/RPC 没有接收端，也没有把工具的 `AbortSignal` 传下去；abort 后 promise 仍不 settle。即使有 WebUI 接收端，abort 也只让工具返回，broker 里的那张卡还占着唯一的活动槽。

## Decision

- WebUI 把出队放进 `beginTurn` 的统一 `finish()`：锁已释放、turn 已 settle 后调用 `releaseQueuedTurn()`。`runDetached()` 保留接口但不再负责出队，所以出队不再依赖有没有 SSE reader。[插队 steering](../feature/2026-11-02-interrupting-steering.md) 的批次边界语义不变。
- 串行批次按出队顺序累积 steering，在批次结束时一次交给 loop，不额外出队。中断时先为未运行的工具生成错误结果（原因只引用中断指令），再把中断指令接到已取出的普通指令后面。工具结果已经齐备，下一次请求可带上全部指令，即使 SDK 的中断项指定了工具调用 ID。
- `ExtraBridge` 增加 `webuiServerActive`，由 `runWebuiMode` 启动时置位。ask-lite 的无界面分支只在标志为真时入队；print/RPC 立即返回 `no_ui`。`AskBroker.ask()` 接受可选 `AbortSignal`：abort 时从队列移除、发 `resolved` 事件并把 promise settle 为 `undefined`，activity slot 随即交给下一张卡。工具返回 `question cancelled`；错误枚举不变，仍用 `no_ui`。

## Alternatives considered

- **恢复 `runDetached()` 的调用并在 `/chat` 入队时调用它。** 这会让排队路径依赖「没有 reader」这一假设；带 SSE reader 的 turn 和 follow tab 都不走它，下一次还是漏。统一收尾点覆盖所有 turn。
- **把普通指令和中断指令一起传给生成跳过结果的逻辑。** 这样也可复用一份消息列表，但会把普通指令误写成工具中断的原因。合并应在错误结果生成之后。
- **在 ask-lite 里用 `ctx.mode === "webui"` 判断有没有接收端。** webui 模式只是模块标记，print 子进程也可能带着它，而真正能回答的是启动中的 server。显式标志把这个事实放在 bridge 上。
- **只在工具侧 race abort。** 能让工具返回，但 broker 中的卡仍占活动槽，后续问题永远排在它后面；所以取消必须下沉到 broker。

## Consequences

- 排队消息现在会作为无 reader 的 turn 运行，答案写入 transcript，原发送者不收到 SSE。等待队列的客户端应读会话，而不是等原来的响应。
- 一个串行批次中已经取出的指令会一起进入下一个回合；中断仍跳过批次里未开始的调用，不影响已执行的调用。
- 新增的 `webuiServerActive` 是进程级布尔值；同一进程只运行一个 WebUI server，与 `extraBridge` 的其它进程级状态一致。构建 flavor 把它 alias 成 inert stub 时，ask-lite 直接走 `no_ui`。
- 无 UI 的问答被 abort 时，工具结果文本区分 `question cancelled` 和 `UI not available`，但 `details.error` 仍是 `no_ui`，避免扩大 schema 的枚举。

## Testing

- `packages/coding-agent/test/webui-session-lock.test.ts`：恢复会话固定 `faux/alpha`，不从环境自动选模型；第一轮正常结束后，两个已接受的请求按序执行，逐条核对转录里的用户消息和模型回复。
- `packages/agent/test/steering-batch-boundaries.test.ts`：三个串行调用的两处间隙都取到指令，测试普通与中断混合时仍按顺序注入、跳过第三个工具、中断错误不引用普通指令。`packages/agent/test/agent-loop.test.ts` 保留单独的中断和普通连发回归。
- `packages/coding-agent/test/ask-lite-no-ui.test.ts`：无 server 时 print 立即失败；有 server 但无回答时 abort 立即 settle 工具。
- `packages/extra/test/ask-broker.test.ts`：abort 会移除活动请求、发 `resolved`、后续 answer 不再匹配。
