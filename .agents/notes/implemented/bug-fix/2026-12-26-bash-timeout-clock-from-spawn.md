# Agent Note: bash 超时的计时起点与 shell 运行时长

Status: implemented

## Problem

上游 pi `12bc72fe5`（issue #11613 的 follow-up）修的是 `bash` 工具在「shell 已退出、后台进程仍握着 stdout/stderr 管道」时报告的运行时间：时钟在 `spawn()` 之后的 setup 完成后才启动，但 shell 从 `spawn()` 返回起就在跑。setup 慢 400ms 时，一条 `sleep 0.2` 会报 "after 0 seconds"。

nanopi 的 `packages/coding-agent/src/core/tools/bash.ts` 已经通过 `55c8acd60` 本地化了上游 `06aa6563e` 的退出码报告：本地后端抛 `ShellTimeoutError`（`message = timeout:<seconds>` + `exitCode`），工具把它格式化成 `Command timed out after N seconds and exited with code C`。沿用这套契约，而不是照搬上游把 `shellExit` 挂在错误上、另起一套文案。

## Decision

`createLocalShellOperations()` 在 `spawn()` 返回后立刻取 `startedAt = performance.now()`，再执行 stdin 写入和 `trackDetachedChildPid`；`child.once("exit")` 记录 `performance.now() - startedAt`。deadline 用 `Math.max(0, timeoutMs - (performance.now() - startedAt))` 抵消 setup 耗时，触发时快照当时的 `shellExitedAfterMs`：即使 `waitForChildProcess` 还在 100ms 的 stdio idle grace 中未 settle，exit 事件已记录的运行时长也会随 `ShellTimeoutError` 一起报出。

`ShellTimeoutError` 增加可选的 `exitedAfterSeconds`（0.1s 精度），仅在 shell 于 deadline 前已退出时设置；`createShellToolDefinition()` 在本地错误文案后追加 ` after ${exitedAfterSeconds} seconds, but background processes it started kept writing output until the timeout`。外部 `BashOperations` 抛裸 `timeout:N` 的行为不变，仍走原来的纯超时文案。

测试按本地契约重写，而非照搬上游用真实子进程的两个用例（本机 8 核下 `sleep 0.2` 与 idle grace 会被主机负载重排）：`11613-bash-shell-exit-time.test.ts` 与 `11613-bash-timeout-after-shell-exit.test.ts` 用假 `child_process.spawn` + 假时钟驱动，分别验证慢 setup 下 0.2s 的运行时间和退出码/文案；`bash-timeout-exit-code.test.ts` 补一条 `ShellTimeoutError` 带运行时长的格式化用例。

## Alternatives considered

- **直接套用上游 `12bc72fe5` 的两个回归测试**：否。上游断言 `The shell exited with code 3 after 0.\d seconds` 的完整句子，nanopi 本地契约是 `Command timed out after N seconds and exited with code 3`，且真实子进程在 CI 上会与 100ms idle grace 竞态（见 `implemented/testing/2026-12-15-bash-timeout-exit-code-test-virtual-clock.md`）。
- **把 shell 运行时长塞进 `ShellTimeoutError.message`**：否。消息是 `timeout:<seconds>` 的后端契约，自定义 `BashOperations` 与调用方按 `startsWith("timeout:")` 判定；增加独立字段更窄，也不影响外部后端。

## Consequences

- 慢机器上 `sleep 0.2` 的超时不再报 "after 0 seconds"，运行时间也不会超过 timeout 本身；deadline 与 shell 计时共用同一起点。
- 原先仅包含退出码的超时文案现在多出运行时长和后台进程说明，属于本地错误文本的变化；`packages/coding-agent/test/bash-timeout-exit-code.test.ts` 中 `exitedAfterSeconds` 缺省时仍保持旧文案。
- 只 pick 了 `12bc72fe5` 中 `coding-agent` 的部分；`packages/durable`、`packages/env` 在 nanopi 中不存在。
