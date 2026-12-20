# Agent Note: Devin Cloud 的斜杠命令

Status: implemented

## Problem

[Devin Cloud 初版](2026-12-18-devin-cloud-acp.md)在 `/` 菜单提供 4 个命令。[GitHub Copilot Cloud](2026-12-13-github-copilot-cloud.md) 有 18 个。用户希望两边数量一致。在 Devin 会话内切换模型或恢复另一会话，原来需要退出 NanoPi 或使用另一个客户端。

## Decision

Devin 的命令表同时驱动补全和执行，共 18 项。与 Copilot 共用的操作保留相同命令名。Devin 的 `/org`、`/repo`、`/platform`、`/open` 和 `/cancel` 对应云端配置、网页会话和取消。`/init` 和 `/review` 继续作为原始提示发送。

配置菜单读取 `session/new`、`session/resume` 和 `config_option_update` 提供的值。实际 ACP 会话以 `devin_version` 公布模型列表，并提供 `org_id`、`repos` 和 `platform`。配置写入用 `session/set_config_option`，界面显示服务端确认的选项。`/usage` 复用现有 Devin 额度查询并采用会话组织。`/context` 使用 ACP `usage_update` 的窗口数据。

`/resume` 在第二条连接上恢复目标会话，成功后再关闭原连接并清理原会话的终端记录。失败时原连接仍可继续聊天。`/retry` 只在 Devin 明确标记最新回合失败后重新发出该提示。提示请求超时可能发生在服务端已受理之后。

## Alternatives considered

- 逐个复刻 Copilot 命令名可减少切换 provider 时的记忆成本。实测 Devin Cloud 没有公布 Copilot 的 Plan 和工具审批设置，以 ACP 提供的会话操作填充菜单才有实际功能。
- 在同一 WebSocket 上恢复另一会话可省一次握手。现有客户端将通知、回合和命令状态归属到一条会话连接，独立连接让恢复失败和两边同时发来的通知有明确归属。

## Consequences

用户可以在当前终端选择模型、查询会话、查看额度和管理回合。模型和沙箱的可选项取决于会话和组织，通常应在首个提示前配置仓库和平台。两个会话连接在切换期间短暂并存。

## Testing

通过真实 Devin ACP 握手只读验证 `session/list` 和 `session/resume` 返回的选项。`packages/coding-agent/test/cloud-devin.test.ts` 使用虚拟终端和模拟 ACP 服务验证补全、命令请求和会话切换。
