# Agent Note: 上游复核只 pick 低风险空洞：ask-lite 的 CSI-u 与 todo-lite 的回放

Status: implemented

Ref: shinytale/agent/nanopi#1032

## Problem

Issue #1032 让复核 ask-lite、todo-lite、pi-rewind、pi-simplify 与上游的差距，挑值得 pick 的部分。
（PR 评审后追加：空洞 1 的回放源从 `getBranch()` 再收紧到 `buildContextEntries()`，候选 3 的
旧 completed 列表自动清理落为 `every(completed)` 条件，`nextId` 语义保持不变。）

逐条对比的结论：pi-rewind 上游 HEAD 仍是 v0.5.0、pi-simplify 上游与本地源码只有类型/包重命名差异，两者都无新 commit，不动。ask-lite（vendored rpiv-ask-user-question 1.20.0，上游 rpiv-mono 2.16.0）大量未 pick 的改动里，绝大多数已被
[ask-lite 不跟随上游的六条交互改动](../../rejected/feature/2026-11-03-ask-lite-upstream-gaps-we-do-not-pick.md)
和 [ask-lite 在校验前解码双重编码的提问参数](2026-11-28-ask-lite-prepare-arguments.md)覆盖或明确不跟；真正新增且本地有对应路径的只有上游 #287（CSI-u 终端下 Space / n 失效）。
todo-lite（0.5.0，npm 上游 0.11.13）方向已经分叉（本地四态 + silent status + TUI 不挂 widget，上游三态 + 外部依赖 + GUI widget），整包替不回，只有三个真空洞。

## Decision

只 pick 两个低风险空洞，逐条落回本地已有路径：

1. ask-lite 的 CSI-u 按键匹配。`state/key-router.ts` 原来用 `data === " "` / `data === "n"` 裸比较，
   CSI-u / Kitty 协议下终端发的是 `ESC[32u` / `ESC[110u`，裸比较必然失配，多选的 Space 切换和
   带 preview 选项的 notes 进入都按不出来。改成 `matchesKey(data, Key.space)` /
   `matchesKey(data, NOTES_ACTIVATE_KEY)`：这两个 helper 同一套逻辑既认裸字符也认 CSI-u 编码，
   且不会把 shift+n 当成 notes 键。`NOTES_ACTIVATE_KEY` 保持可配置常量，不引入上游的 notesKey
   解析/校验/回退机制。
2. todo-lite 的上下文快照回放。`handlers.ts` 的 `reconstructState` 原来用
   `ctx.sessionManager.getEntries()` 回放并 `splice` 掉旧快照。但 `getEntries()` 返回的是
   `fileEntries.filter()` 的浅拷贝，`splice` 改不到真实 session；rewind 后撤子树里的 todo 快照
   仍会被回放成当前状态。改用 `ctx.sessionManager.buildContextEntries()`（活跃分支 +
   `selectContextEntries` 的压缩视图），只回放当前上下文里最后一条 todo toolResult，删掉无效的
   splice GC。

   不用裸 `getBranch()`：压缩点之前的 toolResult 在 raw branch 上仍在，但已被摘要替换、不进模型
   上下文，用它们回放会得到"比模型记得的更旧"的列表；反过来 `branchWithSummary` 导航过去的
   路径上没有 todo toolResult，扫 raw path 会回放成空列表。`buildContextEntries()` 正是这两件事
   的交集，且已是 `SessionManager` 的公开方法，不需要新加接口。
3. todo-lite 的脏数据 guard。`model.ts` 的 `migrateTodo` 原来直接 cast，`null` / primitive /
   脏 id / 脏 text 的历史数据会污染 `state.nextId`（变 NaN），后续 add 出的 id 全坏。改成
   无效条目返回 `undefined`，`reconstructState` 过滤掉这些条目；`nextId` 用回放后 todo 的
   max id 兜底，忽略非有限或小于 max 的脏 `nextId`。渲染侧同时去掉 `getDisplayStatus` 里的
   逐次 `migrateTodo`：进 state 的 Todo 都已迁移过，`render.ts` 直接读 `t.status`。

4. todo-lite 旧 completed 列表的 add 内联清理。`model.ts` 的 `addTodos` 在旧列表
   `every(t => t.status === "completed")` 时开新列表，不再等 `agent_end` 的 2 轮延迟 auto-clear
   ——那个窗口里 add 出来的新任务会和上一轮的完成项挤在同一份列表里。条件只认 `completed`：
   `cancelled` 是"这次不做"的终态，老任务放弃不等于列表可以清空；未完成的 `isVerification` 项
   同样让条件不成立，不会误清。`nextId` 不重置，编号跨列表连续；只有显式 `clear` 才把 nextId
   打回 1。

## Alternatives considered

- **整包升级到上游**。ask-lite 上游已迁到 `@earendil-works/pi-coding-agent`，带 blocked/answer
  事件、transcript renderer、inline dialog 等本地明确不跟的交互改动（见上面两篇 ask-lite note）。
  todo-lite 上游从 0.7.0 起是三态、去掉 clear 与提醒机制、换外部依赖和 GUI widget 协议，与本地
  四态（cancelled 不可恢复、isVerification）方向相反。逐条 pick 只补本地真实存在的缺口。
- **todo-lite 继续用 getEntries + splice**。splice 作用于 filter-copy，本就无效；非活跃分支快照
  照样回放。这条改动正是要修掉它，不保留。
- **migrateTodo 抛错、由调用方 try/catch 单条跳过**。没有调用方需要区分"迁移失败"和"非 todo
  数据"，返回 `undefined` 更直接，也不需要异常路径。拒绝了。
- **addTodos 内联清理时把 nextId 重置成 1**。模型上下文里刚出现过的 `#1` 会突然换主人，
  `/todos` 与 GUI 里看到的编号也不再连续。目前没有观察到编号回退引起的问题，保持现状：
  内联清理沿用当前 `nextId`，只有显式 `clear` 才 reset。
- **pi-rewind / pi-simplify 跟上游**。两者上游 HEAD 无新 commit（v0.5.0 / `86cbbbb`），本地 diff
  全是已知适配（ModuleApi 重命名、root→repoRoot、快捷键替换等），无缺口可 pick。

## Consequences

CSI-u / Kitty 终端下 ask-lite 的 Space 多选切换和 n 进入 notes 恢复正常，普通终端行为不变；
todo-lite 在 rewind / 压缩后不再复活被撤分支或已被摘要替换的 todo 状态，脏历史条目被跳过且不再
把 nextId 打成 NaN，旧列表全完成时新任务不再与上一轮的完成项混在一起。改动只动局部路径，
不引入新依赖、不改模块对外契约。

**验证**：
- `packages/coding-agent/test/ask-lite-key-router-paging.test.ts` 新增 4 个用例：CSI-u 编码的
  Space 与 n、裸字符回归、shift+n 不误触发。
- `packages/coding-agent/src/modules/todo-lite/src/__tests__/steer.test.ts` 的 mock 改用
  `buildContextEntries()`，新增活跃分支快照、非活跃分支不回放、摘要替换后不回放旧快照、脏数据
  跳过四个用例；`todo.test.ts` 覆盖 migrateTodo 对 null/primitive/脏 id/脏 text 返回 undefined，
  以及 addTodos 的四种列表边界（全 completed 开新列表、有 in_progress 保留、cancelled 保留、
  未完成 isVerification 保留）；`tool-rpc.test.ts` 的 ctx 补 `buildContextEntries`。
- `pnpm run check` 全绿；ask-lite key-router 7 个测试、todo-lite 6 个 suite 共 109 个测试通过。
