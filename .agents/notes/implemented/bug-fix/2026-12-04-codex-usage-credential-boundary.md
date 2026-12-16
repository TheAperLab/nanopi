# Agent Note: 用 Codex OAuth 查询 Codex 额度

Status: implemented

## Problem

[订阅用量命令](../feature/2026-12-03-usage-quota-command.md) 把 `openai` 的凭据发给 `chatgpt.com/backend-api/wham/usage`。
`openai` 的 Sign in with ChatGPT 只授权公开的 Responses API；模型可用时，查询仍会因凭据不匹配返回 401。
[登录菜单合并](../feature/2026-12-02-openai-login-display-group.md) 只改变展示，不合并凭据。

## Decision

`checkOpenAICodex` 只解析 `openai-codex` 的 OAuth 凭据，经现有 registry 刷新后，用同一 access token
里的 ChatGPT 账号 ID 填 `ChatGPT-Account-Id`。账号 ID 解析与 Codex OAuth 登录共享，不另读 `auth.json`。
缺少 Codex OAuth 时提示单独授权 Codex，缺少账号 ID 时提示重新授权。
`checkChatGPTLogin` 仅从 registry 读取保存的凭据类型，单独显示 Sign in with ChatGPT 状态并提示到网页看额度。
这条状态行不解析或刷新 token，不把另一账号或工作区的 Codex 用量归到 ChatGPT 登录上。

## Alternatives considered

- 取不到 Codex 凭据就复用 `openai`：用户可以少登录一次，但两种授权的目标接口不同，OAuth 和 API key 都不该作为回退。
- 所有 OpenAI 登录都只显示网页链接：不依赖 Codex 后端接口，但会丢掉有 Codex 凭据时的只读额度查询。

## Consequences

- 只有直接登录 ChatGPT 的用户不会再因查询方式不兼容看到 401；终端内查询仍需要单独的 Codex 登录。
- Codex 后端的变化仍可能影响其额度行，不影响模型请求或其他服务的额度行。

## Testing

`packages/coding-agent/test/usage-command.test.ts` 通过本地替身验证 Codex 请求带对应 token 和账号头，
并验证直接登录 ChatGPT、API key、缺少 Codex 账号 ID 时不发送查询。
