# Agent Note: bash 超时的计时起点与 shell 运行时长

Status: implemented

## Problem

上游 pi `12bc72fe5`（issue #11613 的 follow-up）修的是 `bash` 工具在「shell 已退出、后台进程仍握着 stdout/stderr 管道」时报告的运行时间：时钟在 `spawn()` 之后的 setup 完成后才启动，但 shell 从 `spawn()` 返回起就在跑。setup 慢 400ms 时，一条 `sleep 0.2` 会报 "after 0 seconds"。

nanopi 的 `packages/coding-agent/src/core/tools/bash.ts` 已经通过 `55c8acd60` 本地化了上游 `06aa6563e` 的退出码报告：本地后端抛 `ShellTimeoutError`（`message = timeout:<seconds>` + `exitCode`），工具把它格式化成 `Command timed out after N seconds and exited with code C`。沿用这套契约，而不是照搬上游把 `shellExit` 挂在错误上、另起一套文案。

后台 `sleep` 也能让输出管道保持打开。如果总期限落在 shell 退出后的 100ms 等待期内，命令超时，管道里可能没有新数据。

## Decision

`createLocalShellOperations()` 在 `spawn()` 返回后立刻取 `startedAt = performance.now()`，再执行 stdin 写入和 `trackDetachedChildPid`；`child.once("exit")` 记录 `performance.now() - startedAt`。deadline 用 `Math.max(0, timeoutMs - (performance.now() - startedAt))` 抵消 setup 耗时，触发时快照当时的 `shellExitedAfterMs`：即使 `waitForChildProcess` 还在 100ms 的 stdio idle grace 中未 settle，exit 事件已记录的运行时长也会随 `ShellTimeoutError` 一起报出。

`ShellTimeoutError` 的可选字段 `exitedAfterSeconds` 精确到 0.1s。shell 退出事件先于超时回调时，本地后端把这个字段交给 `createShellToolDefinition()`。工具报告退出时间和输出管道未在期限前关闭。这个字段记录的是退出时间，无法证明后台进程持续写入。外部 `BashOperations` 抛裸 `timeout:N` 时仍使用普通超时文案。

测试使用虚拟时钟驱动子进程。`packages/coding-agent/test/suite/regressions/11613-bash-shell-exit-time.test.ts` 用同一时钟推进 400ms 的初始化延迟，检查 1s 期限和 0.9s 的退出时间。`packages/coding-agent/test/suite/regressions/11613-bash-timeout-after-shell-exit.test.ts` 分别覆盖退出后仍有输出和管道安静的情况。`packages/coding-agent/test/bash-timeout-exit-code.test.ts` 覆盖带运行时长的格式化。

## Alternatives considered

- **直接套用上游 `12bc72fe5` 的两个回归测试**：否。上游断言 `The shell exited with code 3 after 0.\d seconds` 的完整句子，nanopi 本地契约是 `Command timed out after N seconds and exited with code 3`，且真实子进程在 CI 上会与 100ms idle grace 竞态（见 `implemented/testing/2026-12-15-bash-timeout-exit-code-test-virtual-clock.md`）。
- **把 shell 运行时长塞进 `ShellTimeoutError.message`**：否。消息是 `timeout:<seconds>` 的后端契约，自定义 `BashOperations` 与调用方按 `startsWith("timeout:")` 判定；增加独立字段更窄，也不影响外部后端。

## Consequences

- deadline 和 shell 计时都包含 `spawn()` 返回后的初始化。退出时间根据 Node 收到 `exit` 事件的时刻计算，仍受事件循环调度影响。
- 本地错误文本可包含运行时长和管道等待原因。`exitedAfterSeconds` 缺省时仍使用原有文案。
- 只 pick 了 `12bc72fe5` 中 `coding-agent` 的部分；`packages/durable`、`packages/env` 在 nanopi 中不存在。
