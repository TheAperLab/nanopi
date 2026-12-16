# Agent Note: 宿主中止时关闭用量窗口

Status: implemented

## Problem

[用量窗口](../feature/2026-12-03-usage-quota-command.md) 在宿主中止后不再接收报告，但窗口仍显示加载中。`/usage` 继续等待窗口关闭，也占着扩展对话框队列，直到用户手动关闭。

## Decision

`showUsageDialog` 在入队前和创建组件时检查宿主信号。已中止时不查额度；加载中收到中止时关窗，不等报告返回。手动关窗仍中止查询，并用同一个本地信号移除宿主中止监听器。

`showExtensionCustom` 关闭自己持有的 overlay 句柄，而不是弹出栈顶。挂载前完成只结算对话框，不移除其他窗口；已挂载的窗口被其他 overlay 盖住时也是独立关闭。

## Alternatives considered

- 只在窗口里监听中止并调用 `done()`：改动局部，但旧宿主会弹出栈顶，即使本窗口尚未挂载，或上方是另一个窗口。
- 保留窗口并显示取消状态：用户能看到取消原因，但命令和扩展对话框队列仍要等用户关窗，即使查询已不再进行。

## Consequences

宿主中止不再等待用户输入或用量请求。队列仍按顺序轮到已取消的工厂；工厂直接结束，不挂载窗口，也不启动查询。

## Testing

`packages/coding-agent/test/usage-dialog.test.ts` 使用 TUI 宿主和虚拟终端，覆盖入队前、待挂载和加载中的中止，以及关闭时保留其他 overlay。`packages/coding-agent/test/usage-command.test.ts` 固定 ChatGPT 链接与 Codex 登录提示的独立显示条件。
