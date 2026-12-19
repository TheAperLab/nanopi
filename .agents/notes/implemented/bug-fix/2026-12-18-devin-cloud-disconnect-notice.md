# Agent Note: Devin Cloud 断线提示在 close 后仍能被事件流消费

Status: implemented

Ref: SekaiMoeAOSPDev/nanopi#1145

## Problem

`DevinCloud` 的 socket `close` 监听先 `#push({ kind: "notice", message: "Devin Cloud disconnected." })`，再调用
`close()`；而 `close()` 立刻把 `#ended` 置为 true。`events()` 的循环条件是 `while (!this.#ended ...)`，
于是等待中的生成器醒来时队列里虽有 notice，循环却直接退出，notice 永远不会被 yield。

CLI 侧 `runDevinCloud` 的 `stopped` 只监听 `chatSignal` 的 abort，远程断线不会 abort，
`monitor()` 的 `for await` 又卡在不会再产出事件的 `events()` 上。结果用户既看不到断线提示，
`await stopped` 也不 resolve，只能强杀进程。

## Decision

`events()` 不再用 `#ended` 作为退出条件，改用独立的 `#drained` 标志：循环先排空 `#queue`，
只有在队列为空且 `#ended` 为真时才退出，退出后置 `#drained = true`。这样 close 前入队的 notice
一定会被 yield 出来。

`close()` 拆出私有 `#close(remote)`：远程 socket close 调用 `#close(true)`，在置位前入队断线 notice；
本地显式 `close()` 走 `close(false)`，不再伪造成远程断线。`#close` 统一负责 `#failPending()`、
唤醒事件等待者、关闭 socket、resolve `closed`。

CLI 的 `stopped` 改为 `Promise.race([client.closed, abort 等待])`：远程断线 resolve `closed` 后，
`await stopped` 结束，`await watching` 等 `monitor()` 把 notice 消费完再返回。`statusText()` 只排队渲染，
所以监视循环在写入提示后调用 `ui.renderNow()`。终端收到这一帧后才拆掉 UI。本地退出仍走 abort。

`## Testing`：`packages/coding-agent/test/cloud-devin.test.ts` 新增远程 socket close 的回归用例：
生成器停在 waitForChange 时触发 close 监听，断言 notice 被 yield 且 `closed` resolve。另用虚拟终端确认提示实际写出。

## Alternatives considered

**只改 `events()`，`close()` 仍置 `#ended`。** 能保住 notice，但 CLI 的 `stopped` 仍只等 abort，
远程断线后 UI 不会退出，卡死问题只修了一半。

**让远程 close 只 abort `chatSignal`。** 会让 `monitor()` 在 notice 之前就因 `chatSignal.aborted`
提前 return（`if (chatSignal.aborted) return;`），提示反而丢失；而且 abort 语义混入了「用户主动退出」，
与断开后的状态渲染冲突。

**在 socket close 监听里直接 yield notice。** 生成器不能在回调里 yield；把推送和消费解耦到队列
是现有设计，保留队列、只修退出条件最小改动。

## Consequences

收益：远程断线时用户能看到 `Devin Cloud disconnected.` 提示，CLI 正常退出，不再挂死。

代价：`events()` 在 close 后会多产出队列里剩余的事件（当前只有断线 notice）再结束；这对消费者
是无害的尾事件，也正是提示得以显示的前提。`closed` 现在在远程断线时也会 resolve，调用方不能再
假定它只代表本地关闭，但本仓库只有 CLI 一处消费，已同步调整。
