# Agent Note: Devin Cloud 由服务端判断会话权限

Status: implemented

## Problem

[初版 Cloud 集成](../feature/2026-12-18-devin-cloud-acp.md)在建立 ACP 连接前按个人套餐名拒绝 Free 和 Trial 账号。用户用 Free 账号在官方 CLI 的 Cloud 模式选择 SWE-2.1 Low (Preview) 并收到回复。同类账号在 NanoPi 会直接看到升级提示。该提示也会挡住指定组织或恢复会话的请求。

## Decision

NanoPi 复用已有的个人 OAuth 登录并连接 ACP。Devin 决定是否接受连接、创建或恢复会话。NanoPi 显示 ACP 请求返回的错误。套餐目录继续为 `/session` 提供显示信息。

[此前的只读验证](2026-12-19-devin-cloud-acp-session.md)已确认 Devin ACP 接受 NanoPi 保存的未付费账号 OAuth 并返回会话列表。

## Alternatives considered

- 保留本地检查能提前给出升级提示。Free 账号在官方 CLI 已经能完成 Cloud 对话，个人套餐名无法代表每个会话的权限。
- 将本地检查限定在默认组织的新会话可放行恢复和显式指定组织的请求。默认组织的新会话仍会因同一个套餐假设被拒绝。

## Consequences

Free 和 Trial 账号可以走到 ACP。实际权限错误需要等 Devin 响应，客户端仍会执行连接和请求超时。只读验证覆盖握手和会话列表，单个账号的创建与恢复权限由服务端决定。

## Testing

`packages/coding-agent/test/cloud-devin.test.ts` 通过模拟 ACP 验证 Free 账号可以创建会话并收到流式更新，也验证组织请求的拒绝消息来自 Devin。

用 Free 账号运行 `node ./nanopi-test.mjs cloud --provider devin`。Devin 返回会话 ID，TUI 显示 `Devin Cloud · free`。随后使用 `/exit` 断开，未发送提示词。
