# Agent Note: webui 委派和 LSP 改写要像写文件一样先审批

Status: implemented

## Problem

issue #965 反馈 webui 里 agent 能免审批写代码、改文件、运行命令。核对后，`bash`/`edit`/`write` 本来就在门禁里，
真实缺口是两条旁路：

- `subagent` 派出去的子进程以 `--output json -p` 运行，没有 UI。`session_start` 把 `gated` 设为
  `ctx.mode === "webui" || ctx.hasUI`，所以子进程里所有受门禁工具直接放行（见
  [无 UI 会话不再一律拒绝受门禁工具](2026-10-29-unattended-session-permissions.md)）。主会话只看到一张派发卡，
  看不到子代理实际改了哪些文件；用户无从批准这件事。
- `lsp_edit` 的 `apply: true` 会跨工作区重写符号，但它不在 `GATED_TOOL_NAMES` 里，webui 下默默执行。

## Decision

权限门禁的判据由「工具名白名单」改成「工具名白名单 + 按参数判断的写入意图」：

- `subagent` 加入 `GATED_TOOL_NAMES`。无论 `wait`/`status`/`kill` 还是 `spawn`，主会话都先弹卡，卡片展示 brief
  和工具清单。派发是父进程唯一能代表子进程征询用户的时刻，此时批准才对应子进程随后发生的写入。
- `lsp_edit` 只在 `apply === true` 时走门禁；`apply` 缺省或 false 的 dry-run 不改磁盘，保持无提示，和只读 LSP
  工具一致。

判据集中在 `needsPermission(event)`，`tool_call` 只调用它。子进程的 headless 放行策略不变：改的是主会话的入口，
不是「无 UI 会话该不该全拒」这个旧决定。

## Alternatives considered

- **子进程也强制弹卡**：print/json 会话没有 UI 也没有输入框，结果是所有子代理写入被拒或卡死，直接推翻
  [无 UI 会话不再一律拒绝受门禁工具](2026-10-29-unattended-session-permissions.md) 的取舍，并让自动化流程不可用。
  在父会话拦截派发可在保留子进程可用性的同时给用户决策点。
- **只给 `subagent` 的 `spawn` 带写工具时弹卡**：`tools` 参数可省略，默认是只读工具，但 `bash` 仍能写；按工具名
  猜测意图会漏。整体拦截更简单，也让用户看到 complete brief。
- **`lsp_edit` 全部弹卡**：dry-run 是只读预览，弹卡会把「看看会改什么」变成一次审批，违背它存在的目的。
- **在 LSP 模块里自己弹卡**：权限走同一条 `tool_call` 管线才能复用解释、会话放行和 AI 裁决，模块层没有入口。

## Consequences

- 收益：webui 里所有能改工作区的入口（写工具、shell、付费生图、子代理派发、LSP 应用改写）都要经过同一张审批卡，
  用户能读到子代理 brief 和工具清单再决定。
- 代价：webui 里任何 `subagent` 调用都会多一次确认，包括只读派发；`allow_session` 只记住 `subagent` 这个工具，
  下一次派发不同任务仍需确认。TUI 也一样，因为门禁在跨前端的 extra 模块里。
- 回归：`packages/extra/test/webui-mode-wiring.test.ts` 用假扩展 API 钉住三个判据（subagent 弹卡、
  lsp_edit apply 弹卡、preview 不弹卡）；`packages/coding-agent/test/webui-permission-card.test.ts` 用真实 HTTP/SSE
  钉住 webui 下 subagent 卡片出现且拒绝会拦下调用。
