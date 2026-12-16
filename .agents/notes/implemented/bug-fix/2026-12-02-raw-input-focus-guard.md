# Agent Note: raw input listeners only claim keys when the editor is focused

Status: implemented

## Problem

ISSUE #964：权限确认对话框与 subagent 同时在运行时，输入框为空；pi-ui 的
`ui.onTerminalInput` 在原始输入层看到 ↓（`tui.editor.cursorDown`）就 `consume`，
打开 subagent viewer。焦点其实在权限选择框上，↓ 本应用来移动选择，于是用户按 ↓
选到 “Allow this session” 再回车，对话框没有收到方向键，界面直接跳到 subagent viewer。

旧条件 `getEditorText().length === 0` 把“编辑器为空”当成“编辑器拥有键盘”，
但对话框、overlay 都可以覆盖在一个空编辑器之上。

## Decision

- `TerminalInputHandler` 的第二个参数携带 `{ isEditorFocused(): boolean }`。
  interactive mode 在把 handler 接到 TUI 输入监听时，用
  `renderer.getFocusedComponent() === this.editor` 计算它，而不是看编辑器文本。
- 所有 raw input listener 必须在声明一个导航键之前检查这个信号。pi-ui 的
  subagent viewer bridge 先检查 `context.isEditorFocused()`，再检查 ↓ 键位、
  草稿文本和 job 列表；焦点不在编辑器就不再吞按键，对话框照常收到 ↓/Enter。
- `getEditorText()` 继续只表达“草稿是否为空”，不再承担焦点语义。没有 TUI 的
  mode 不受影响：它们的 `onTerminalInput` 仍是 no-op。

## Alternatives considered

- **把焦点状态写进 `ModuleUIContext.getEditorText()` 的返回值或另加一个字段。**
  改动面更小，但会让下游所有调用者重新解释一个文本 getter，或把一次性输入上下文
  变成需要维护的 UI 状态。否决：焦点是每次按键时的瞬时事实，应该随事件传入。
- **让权限对话框调用 `stopPropagation()` 并放在 subagent listener 之前。**
  TUI 的输入分发已按 listener 注册顺序运行，但对话框是聚焦组件，raw listener
  在它之前执行；要求每个对话框改分发顺序既脆弱又会重演同类问题。否决：
  守卫放在“抢占按键”的 listener 一侧，才能覆盖所有覆盖层。
- **只让 `pi-ui` 调用 TUI 内部 `getFocusedComponent()`。**
  能修当前 bug，但模块表层没有 TUI 引用，破坏模块边界。否决：通过宿主提供的
  输入上下文传递焦点，模块不改依赖。

## Consequences

- 收益：空编辑器上的权限/确认对话框可以正常用 ↓/Enter；编辑器为空且真正聚焦时，
  原有的空输入框按 ↓ 打开 subagent viewer 入口保持不变。
- 代价：`TerminalInputHandler` 签名新增一个参数；现有外部模块如果用
  `(data) => ...` 形式实现则天然兼容，读取焦点的模块需要按新参数改。
- 验证：`packages/coding-agent/test/pi-ui-subagent-viewer.test.ts` 覆盖焦点在
  对话框时 ↓ 不再打开 viewer、焦点回到编辑器后仍可打开；
  `packages/coding-agent/test/interactive-tui.test.ts` 覆盖 raw listener 收到的
  `isEditorFocused()` 随真实 TUI 焦点变化，退订后不再收到事件。
