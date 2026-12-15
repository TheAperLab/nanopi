# Agent Note: bash 超时退出码的两条用例改为虚拟时钟驱动

Status: implemented

## Problem

`packages/coding-agent/test/bash-timeout-exit-code.test.ts` 里有两条用例跑真实的 bash：

```bash
( while :; do printf x; sleep 0.01; done ) & disown; exit 3
```

背景循环在被 deadline 的组击杀掉之后仍然握着继承来的 stdout 管道，所以 `exit` 立刻到、
`close` 永远不来，`waitForChildProcess` 只能靠 100ms 的 idle grace 放行。用例指望 deadline
（200ms）先于 grace 触发，从而走进「shell 已经退出、带 exit code 3 的超时」那条分支。

这两条用例的断言是 `expect(captured).toBeInstanceOf(ShellTimeoutError)` 和
`executeFailureText` 不抛 `expected the command to fail`。CPU 被占满时，子进程两次写入的
间隔可能超过 100ms（本机实测 12 路满载下 12 次里有 9 次），grace 于是先到，`exec` 直接
返回 `{ exitCode: 3 }`，用例报 `expected the command to fail`。PR #1110 只改了两个 markdown
文件和一段 prompt 字符串，却因此红了 `route checks by changed files → pnpm test`。

## Decision

这两条用例不再跑真实子进程，改用假子进程加虚拟时钟驱动：`vi.mock("child_process")`
替换 `spawn`，返回一个 `EventEmitter` + `PassThrough` 的假 shell；测试自己 `emit("exit", 3)`
并在每一步虚拟时间里往 stdout 写一个字节，让 grace 定时器一直被重置，deadline 因此必定先到。
`process.kill` 被 stub 成 `() => true`，因为假进程没有进程组，组杀不能打到真实 pid。
只 spy 不换实现不够：`vi.spyOn` 默认仍调原函数，写死的假 pid 4242 会收到真 SIGKILL，
长跑 runner 上恰好存在这个 pid 时就会打死无关进程。

时钟只伪造 `setTimeout` / `clearTimeout`（`toFake`），`fs` 仍是真实 I/O：本地后端在 spawn
之前 `await fsAccess(cwd)`，所以驱动前要先等 `spawn` 真的被调用。第一版用
`setImmediate` 轮询 50 个 tick 等它，CI 上 4c8g 跑全量测试时轮询先跑完、`fs.access` 的回调
还没到，用例报 `the local backend never spawned a shell` 并把这轮 `exec` 留在后台，同文件
另外两条跟着超时（`cnb-4vi-1k9sksb3k`，3 条全红）。现在把等待改成事件驱动：mock 的
`spawn` 实现里 resolve 一个 `Promise.withResolvers()`，测试 `await` 它。等不到不再有
「轮询次数用完」这个提前失败，而是落到 vitest 的用例超时上。本机 12 路 CPU 满负载下，
旧代码 6 次红 5 次，改完 8 次全绿。

两条断言一字未放松：仍然是 `ShellTimeoutError`、`exitCode === 3`、`message === "timeout:0.2"`，
以及模型看到的 `Command timed out after 0.2 seconds and exited with code 3`。变异验证：
把 `bash.ts` 里 `ShellTimeoutError` 的第二个参数改成 `null`，或把
`child-process.ts` 的 `EXIT_STDIO_GRACE_MS` 从 100 改成 10，这组用例都会红。

「shell 被 deadline 杀掉」那条仍跑真实 `sleep 30`：那里组杀之后 `close` 立刻到，不涉及
grace，任何负载都排不出竞态。`spawnMock` 默认转发给真实的 `spawn`，只在这条之外的
`mockImplementation` 里换掉子进程。

## Alternatives considered

- **保留真实子进程，把 deadline 拉大、grace 拉近**：只是把 race 的窗口搬远一点，CI 机器
  的停顿没有上界，窗口总会再被撞上；而且「10 次连续绿」正是原用例注释里的写法，已经
  证明它不是保证。
- **放宽断言成 `toContain("timed out")`**：那等于删掉「退出码要跟着超时一起报给模型」这条
  唯一能证明的契约，而这正是 `#640` 修复的东西。
- **把假时钟的思路搬进 `waitForChildProcess` 的等待逻辑（`vi.useFakeTimers` 全量）**：
  同文件已按 `#5303` 的做法用假子进程 + 假时钟，这两条照同一条路走即可，不需要动生产代码。
- **给 `createLocalShellOperations` 加注入点（时钟、shell 路径）**：为测试改生产契约，
  成本高于测试侧 mock `child_process`。

## Consequences

- 这组用例对主机负载免疫：12 路 CPU 争抢下连跑 8 次全绿，无负载下连跑 10 次全绿。
- 代价是测试文件多了 `vi.mock("child_process")` 与 `process.kill` stub；`spawnMock` 必须默认
  转发给真实 `spawn`，否则同文件的 `sleep 30` 用例会挂死（实测 30s 超时）。
- 真子进程的行为（`exit` 后 stdout 仍被持有、grace 放行）仍由
  `packages/coding-agent/test/suite/regressions/5303-bash-output-truncation.test.ts` 用假子进程覆盖，安装两端
  仍然配套。
