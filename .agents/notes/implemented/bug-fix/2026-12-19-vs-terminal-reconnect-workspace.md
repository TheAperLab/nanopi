# Agent Note: VS 终端重连后重新初始化工作目录

Status: implemented

## Problem

Visual Studio 的终端以缓存的工作区判断是否需要重建终端目录。`Disconnect()` 清空 `terminalDirectory` 和当前会话，却保留 `terminalWorkspace`；同一工作区重连后，`TerminalClick` 发现工作区标签仍然匹配，于是跳过目录初始化，首个命令不发送 `cd`。无会话时服务端按进程启动目录运行 shell，输出却仍可能被当作当前工作区上下文接受。

## Decision

`Disconnect()` 同时清空 `terminalWorkspace` 与 `terminalDirectory`。重连后首次打开终端时标签不再匹配，终端重新设置目录并发送 `cd`。

## Alternatives considered

- **仅在 `TerminalClick` 中判断 `terminalDirectory` 为空时重新初始化。** 也能修复本场景，但会在断开后留下标签与目录不一致的状态；断开时一并清空更简单。
- **保留旧的 `terminalDirectory` 而不清空。** 用户可能在断开前切换过目录或会话，重连后应重新从当前工作区建立绑定。

## Consequences

收益：重连同一工作区后，终端命令仍落在当前工作区目录，终端输出归属与实际目录一致。

代价：断开重连会丢弃工作区标签，首次打开终端时会重建（原本就需要重建）。
