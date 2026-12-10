# Agent Note: /newtree 在新 git worktree 中开新会话

Status: implemented

Ref: shinytale/agent/nanopi#1047

## Problem

`/new` 只重置会话，进程仍停在当前目录。想要一个隔离的改动环境时，用户只能先手动 `git worktree add` 再重启 nanopi，或者接受在同一棵工作树里混着上一个会话的未提交改动。

## Decision

新增交互式 `/newtree` 命令：先用 `createNewSessionWorktree()` 在仓库旁建一棵 detached-at-HEAD worktree，再把新会话的 runtime 整体验证到那棵树上（cwd-bound services、session manager header、session_start 事件都跟着新目录走）。`/new` 本身不变，仍是当前 worktree。

worktree 路径由 `git rev-parse --show-toplevel` 定位仓库根后派生为 `<parent>/.<repo>-new-<8 hex>`，短 id 由 `randomUUID()` 生成，避免占用用户可能已有的目录或分支。用 `git worktree add --detach` 而不是 `-b`：命令只负责隔离工作树，不为用户预设分支名，提交时由用户决定分支。若路径或 git 操作失败，命令显示错误并保留当前会话不变；若会话切换失败，已建的工作树保留并在错误里报出路径，便于人工检查。`startNewSession()` 默认仍用 `handleFatalRuntimeError()` 退出进程；`/newtree` 传 `fatalOnError: false`，把切换错误抛给命令层，由命令层连同 worktree 路径显示后保留当前会话。这个例外只让 `/newtree` 可恢复，`/new` 与其它运行时入口的 fatal 行为不变。

`AgentSessionRuntime.newSession()` 新增可选 `cwdOverride`；只有显式提供时才覆盖 `SessionManager.create()` / `inMemory()` 的 cwd，并把新 runtime 的 cwd 设为 session manager 解析后的 cwd。这样 `/newtree` 不需要改 runtime 工厂，普通 `/new` 的路径保持不变。

## Alternatives considered

- **给 `/new` 加 "current worktree / new worktree" 选择提示**：会改变日常 `/new` 的交互节奏；需求要的是单独命令，提示式改动也会让脚本化调用更难预测。
- **建树时同时 `-b nanopi/new-<id>`**：会替用户制造一条分支，且分支名策略属于提交流程，不属于会话启动；detached HEAD 更轻，用户提交时再 `git switch -c`。
- **让 `/newtree` 直接调 shell 拼接命令创建树**：绕开统一的 git 参数构造与错误处理，也不利于单测。

## Consequences

- 新增命令出现在补全列表与内置命令冲突检测中；扩展同名命令会被识别为冲突。
- 新建的工作树不会自动清理。它与仓库并列、名字带 `-new-` 与短 id，用户提交后可按普通 git worktree 流程删除。
- 非 git 目录执行 `/newtree` 只显示错误，不影响当前会话；`session_start` 的 reason 仍是 `new`，各扩展按 `/new` 的方式清理状态。
- `/newtree` 的会话切换失败不会触发 `recordCrash`，也不会退出进程；这与其它 fatal runtime 入口不同，是 worktree 可人工恢复的代价。
- 测试：`packages/coding-agent/test/new-worktree.test.ts`、`packages/coding-agent/test/newtree-runtime.test.ts`、`packages/coding-agent/test/interactive-mode-newtree-command.test.ts`。`pnpm run check` 通过。
