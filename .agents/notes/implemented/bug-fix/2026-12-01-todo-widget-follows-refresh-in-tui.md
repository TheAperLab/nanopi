# Agent Note: TUI 里 step 只由 Working 行显示

Status: implemented

## Problem

Issue #930 里同一组计划步骤出现了两遍：输入框上方是 `● #1 / ○ #2 / ○ #3` 的 todo widget，
下方是 working 行里的 `0/3 检查 PR #66 的 diff...`。用户要的是 step 只由下面的渐变行承担。

pi-ui 原有 `suppressTodoWidget`，但它只在 `session_start` 写一次
`ui.redrawWidget("todo", undefined)`。todo-lite 的模块顺序在 pi-ui 之后，它的
`session_start` handler 紧接着用 `renderWidgetLines()` 写回同一个 key；之后每次 todo tool 调用的
`refreshDisplay()` 又会写一次。因此一条会话开始时的抑制记录盖不住后续刷新，widget 一直存在。

## Decision

重复显示的根因在生产者，pi-ui 无法靠一次性覆盖解决。todo-lite 的 `refreshDisplay()` 在
`ctx.mode === "tui"` 时始终 `setWidget("todo", undefined)` 并立即返回，不再生成 widget 行；
非 TUI 模式保持原有 widget 输出，`/todos` 命令和 tool result 的列表视图保持原样。
pi-ui 的 `suppressTodoWidget` 及其调用一起删除，避免留下一个永远被覆盖的写入和误导性的注释。

## Alternatives considered

- **让 pi-ui 在每次 todo 刷新后再清一次 widget。** 需要 pi-ui 监视 todo 的 `tool_result` 并
  猜调用顺序；生产者仍然在不断写无用内容，两次写入谁先谁后也难维护。拒绝了。
- **把 `redrawWidget("todo", undefined)` 永久留在 runtime 记录里，并依赖 replay 压过所有写。**
  replay 只在 session 切换、host 重建 widget 表时发生，不参与一次会话里的每次刷新；这与本次
  现象直接冲突。拒绝了。
- **彻底不画任何 todo UI。** `/todos` 命令给出完整列表，working 行只给当前 step，两者用途不同；
  删掉前者会丢失查看全量计划的入口。保留了非 TUI 与命令路径。

## Consequences

TUI 里只有 working 行显示当前 step，todo 列表不再挤占编辑器上方行数；新计划、状态更新和
session 恢复后都不会重新长出 widget。pi-ui 不再对另一个模块的 widget key 做隐式写入。

**验证**：`packages/coding-agent/src/modules/todo-lite/src/__tests__/tool-rpc.test.ts` 的
TUI 用例断言 add/update/session_start 三条路径都把 `todo` widget 清成 `undefined`，RPC 用例
确认非 TUI 仍生成 widget；`packages/coding-agent/test/pi-ui-working-step.test.ts` 继续覆盖
working 行的 step 文案与折叠。
