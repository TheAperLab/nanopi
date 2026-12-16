# Agent Note: 主屏绘制时防止自动换行导致工具行错位

Status: implemented

## Problem

一次 `generate_image` 的会话记录只有一对调用和结果，终端却可能同时显示 `Running generate image` 和 `Ran generate image`。`ToolExecutionComponent` 确实复用同一行；错位发生在终端画出这一行时。在 95 列的模拟终端中，把 `•`、`…` 和 `└` 解释为双宽，应用按单宽计算并补齐的文本就会触发额外换行。应用随后按自己的行数移动光标，`Ran` 写到旧标题下面。

## Decision

`TuiMainScreen` 在输出完整帧或差分帧时用 `CSI ?7l` 关闭终端自动换行，继续用显式 `CRLF` 控制行位置，写完用 `CSI ?7h` 恢复自动换行。切换放在现有的同步输出边界内。若差分绘制检测到超宽布局并停机，先结束输出帧；写出的大块数据可能已经关闭了自动换行。

生图使用 `pi-ui` 的通用工具行：执行时显示 `Running`，完成时用同一调用 ID 对应的组件绘制 `Ran` 与结果。工作状态行不追踪生图，Codex 的[出图标签与请求](2026-12-02-codex-image-hosted-tool-model-field.md)不变。

## Alternatives considered

- **隐藏进行中的工具行，将生图进度移到 Working 行**：能规避标题残留，却让用户在原位置看不到进行中的调用和参数，也不修复其他工具的光标错位。
- **缩短生图参数预览或去掉末尾补齐空格**：会减少原例的换行机会，但其他满行文本仍可能因字符宽度分歧触发隐式换行。
- **像备用屏幕一样，在整个主屏会话里关闭自动换行**：进出只切换一次，但关闭期间也会影响不由渲染帧发出的终端文本。主屏只在绘制时关闭。

## Consequences

绘制与游标更新共享一套行坐标，无需重放整个会话来覆盖旧状态。终端和应用仍可能不同意某个字符的显示宽度，此时内容可能在右边界截断，而不会多出一行。此修复不改变终端滚动或历史清理策略。

## Testing

- `packages/tui/test/tui-render.test.ts` 模拟双宽字符，验证 `Ran` 出现在 `Running` 原位、无旧行或全屏重绘，帧结束后终端恢复自动换行。
- `packages/coding-agent/test/pi-ui-image-progress.test.ts` 驱动实际工具行组件，覆盖成功和失败后原位更新。不发起生图请求。
