# Agent Note: Devin Cloud 复用 Devin OAuth 并拦截免费套餐

Status: implemented

登录入口见 [Devin Cloud 专用登录](../simplification/2026-12-31-devin-cloud-only.md)。

当前的命令和会话切换见 [Devin Cloud 命令](2026-12-20-devin-cloud-slash-commands.md)。

Ref: SekaiMoeAOSPDev/nanopi#1143

个人账号的凭据入口和 ACP 事件处理见[后续修复](../bug-fix/2026-12-19-devin-cloud-acp-session.md)。
套餐校验决策由 [Devin Cloud 会话权限修复](../bug-fix/2026-12-20-devin-cloud-session-access.md)取代。

## Problem

`nanopi cloud` 只接了 GitHub Copilot 和 OpenAI Cloud。Devin 已有浏览器回调 OAuth（`nanopi auth login --provider devin`）和一个通过两个零计费 Connect RPC 读取账号目录/套餐的适配器，但这些能力没有进入 cloud 子命令。用户要求新的 cloud provider 直接复用 Devin 的 OAuth 登录；已登录即直接用，不再增加第二套 PAT/环境变量入口；免费套餐在连接前提示无权限并建议升级。

## Decision

新增 `--provider devin`，走 Devin ACP v2 WebSocket（`wss://api.devin.ai/acp/live`，JSON-RPC 2.0 text frames）。客户端在 `packages/coding-agent/src/cloud/devin.ts`，TUI 循环在 `packages/coding-agent/src/cli/devin-cloud-command.ts`，结构和 OpenAI cloud 对齐（CloudTranscript + composer + 统一 CloudTurn）。

鉴权只走 `devin` provider 的 OAuth credential：`AuthStorage.read("devin")` + `ModelRuntime.getAuth("devin")`，token 过期由 ModelRuntime 统一刷新。ACP upgrade 头携带 `Authorization: Bearer <devin-session-token>`。不引入 `DEVIN_PAT`/`cog_` 输入，也不做新的交互登录。

套餐门禁复用 credential 上的 `devinCatalog.plan`（登录时 GetUserStatus 写入）。连接前调用 `runtime.refresh({ providers: ["devin"], allowNetwork: true })` 更新套餐，失败时保留旧快照。`free`/`free_trial`/`trial` 直接抛 `no permissions: Upgrade your Devin plan to a paid subscription for Devin Cloud.`，在打开 socket 之前返回。付费套餐才建 ACP 连接。错误类型继承 `CloudError`，使 `runCloudCommand` 能按用户友好文案输出。

CLI 参数：`--org <id>` 通过 `session/new` 的 `_meta["cognition.ai/orgId"]` 指定组织，`--resume <session-id>` 走 `session/resume`；两者互斥。ACP 初始化 `protocolVersion: 2`，实现 `session/new`、`session/resume`、`session/prompt`，并把 `session/update` 里的 `agent_message_chunk`、`tool_call`/`tool_call_update`、`state_update` 映射成 CloudTurn 的 markdown/tool 部分与 active/idle 状态。服务端主动请求返回 `-32601`；文本 delta 按 messageId 追加，工具按 toolCallId upsert。TUI 渲染沿用 OpenAI cloud 的 composer/transcript，`/init` 和 `/review` 直接作为 prompt 透传，`/session` 显示恢复命令，`/exit` 断开。

入口预算 `check-entry-graphs.mjs` 的 `.` 从 551 调到 553：新增的 cloud 客户端和 CLI 经 `main.ts` -> `cli/cloud-command.ts` 进入根导出图，注释标明来源。

## Alternatives considered

- **PAT/`cog_` 环境变量或单独登录命令**：官方 ACP 文档给的是 PAT，看起来最直接。否决：用户明确要求复用已有 Devin OAuth，第二套凭据会让「已登录 devin 就直接用」失效，也让套餐判定没有账号目录可依赖。
- **REST Sessions API（v3）**：建会话/轮询消息更简单、文档标稳定。否决：非流式，无法复用 cloud 的流式 transcript 和工具渲染；ACP 与现有 cloud 的事件模型一一对应。
- **在 `auth login --cloud` 里加 devin**：OpenAI 的 `--cloud` 是在 OAuth 流程里额外绑定 cloud 环境。否决：Devin OAuth credential 本身就是 cloud 凭据，不存在额外的 cloud 绑定，重复登录没有收益。
- **直接 `fetch` 套餐接口**：可以少一次 runtime refresh。否决：套餐数据已有 provider 的零计费探测和缓存，复制请求逻辑会产生第二处 wire 字段解析。

## Consequences

- `nanopi cloud --provider devin` 只在 `cloud` 构建组件开启、且已 `nanopi auth login --provider devin` 时可用；免费账号在连接前看到升级提示。
- 每次连接 Devin Cloud 会跑一次套餐刷新（两个只读 Connect RPC，只发往 `server.codeium.com`，不发送聊天内容、不计费）；失败时退回上次快照。
- ACP 端点被官方标为 unstable 且不保证完全符合规范；协议常量和事件解析集中在 `src/cloud/devin.ts`，便于跟进。
- 官方 ACP 文档介绍 `cog_` 个人访问令牌。NanoPi 保留个人 OAuth 直连，真实握手和只读会话列表的结果见[后续修复](../bug-fix/2026-12-19-devin-cloud-acp-session.md)。
- 首版不含重连：`session/update` 收到 close 会停止事件流并提示断开，用户可用 `--resume <session-id>` 重新打开。官方建议的 ping + `session/resume` 自动重连留待后续。
- 首版不支持 `/model`、`/permissions`、`/plan`、`/usage` 等 GitHub 专有命令；工具权限由 Devin 端处理。

## Testing

- `packages/coding-agent/test/cloud-devin.test.ts`：未登录直接拒绝且不创建 socket；free/free_trial 拦截、pro 放行；ACP 初始化、session/new、文本/工具/状态更新映射；错误文案带升级建议。
- `packages/coding-agent/test/cloud-command.test.ts`：更新 provider 选择错误文案；既有 OpenAI/GitHub cloud 用例保持通过。
- 运行 `pnpm run check`（含 typecheck 和 entry-graph 预算）与三个 cloud 测试文件，全部通过。
