# Agent Note: Devin Cloud 个人凭据和 ACP 会话事件

Status: implemented

当前的会话权限处理见 [Devin Cloud 会话权限修复](2026-12-20-devin-cloud-session-access.md)。

## Problem

NanoPi 的 Devin 登录保存会话令牌。评审质疑该令牌能否用于 Cloud，因为公开 ACP 文档介绍的是个人访问令牌。GitHub Copilot 的流程由 GitHub 先接受用户凭据，再为会话签发中继凭据。Devin 的对应判断必须以 ACP 服务接受个人 OAuth 为依据。

ACP 可在本地提交前推送恢复会话的输出，也可在 `idle` 后更新既有工具。如果界面只渲染有本地提示词的回合，恢复时的输出会消失。只含状态的工具更新覆盖整行时，已显示的参数和输出也会消失。

`session/prompt` 可能在本地超时或失败时，远端回合仍在运行并继续推送无消息 ID 的更新。若此时允许提交下一条提示，适配器会覆盖本地当前回合 ID，旧回合的后续分片和 `idle` 会被记到新回合名下。

## Decision

`nanopi cloud --provider devin` 直接使用 NanoPi 保存的个人 OAuth，并沿用该账号的套餐检查。WebSocket 升级和 ACP v2 初始化成功后才会创建或恢复会话。升级失败时提示检查网络和该登录的 ACP 权限。

适配器按实体类型和 ID 保留会话片段。消息快照替换内容，文本块追加内容，工具更新只修改它携带的字段。后到的更新仍写入该实体最初所属的回合。恢复的前台活动有自己的回合 ID，CLI 据此显示输出并阻止提前提交。`idle(error)` 将错误写入记录。

CLI 记录已经收到 `idle` 的回合，未完成回合的 `part` 事件与运行状态都会保持 `active`，即使提交请求失败也继续阻止下一条提示，直到该回合到达 `idle`。适配器在同一时间只保留一个未决回合：已有未决回合时拒绝新的 `send`；请求失败且尚未收到任何远端更新时释放回合 ID，允许按提示重试；已收到更新则保留到 `idle`。

本笔记补充[初版设计](../feature/2026-12-18-devin-cloud-acp.md)。断线提示的调度见[断线修复](2026-12-18-devin-cloud-disconnect-notice.md)。

## Alternatives considered

- **增加个人访问令牌配置。** 这是公开 ACP 文档描述的入口，但实际握手和只读会话列表都接受现有个人 OAuth，再增加一套个人凭据入口没有必要。
- **使用 Devin CLI 的 `acp --cloud`。** 官方 CLI 能完成个人登录并中继 ACP，但用户要求 NanoPi 直接连接，避免安装另一个客户端。

## Consequences

- 个人账号沿用现有登录。现有实测只覆盖个人 OAuth，服务端仍决定每个账号的会话权限。
- 恢复后继续显示新到的事件。会话片段保留到断开，以便原位应用后到的状态和内容更新。

## Testing

`packages/coding-agent/test/cloud-devin.test.ts` 用模拟 WebSocket 和虚拟终端检查鉴权门槛、完整消息和分块顺序、工具字段清除、恢复期间的提交限制、已受理请求失败、自定义提交键和退出前的断线提示。适配器用例验证有远端更新后未决回合被保留到 `idle`、无更新失败可重试；CLI 用例验证回复先于失败确认到达时仍等待 `idle`。`packages/coding-agent/test/cloud-command.test.ts` 确认 `--org` 不会进入其他 provider 的认证流程。

2026-12-19 使用 NanoPi 保存的个人 Devin OAuth 对真实 `wss://api.devin.ai/acp/live` 执行了只读验证。服务端返回 HTTP 101，协商出 ACP v2，并返回有效的 `session/list` 结果。该账号的套餐记录为未付费。真实验证止于会话列表，创建、恢复和发送由模拟端覆盖。
