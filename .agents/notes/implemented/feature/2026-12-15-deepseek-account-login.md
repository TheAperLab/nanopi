# Agent Note: DeepSeek 账号登录

Status: implemented

Ref #1102

## Problem

DeepSeek 平台给 Harness 客户端签了一把不可见的 app-managed API Key（平台 `/api_keys` 里显示为
「Harness / Managed by Harness」，`key_type === 'DSH'`）。deepseek-harness 拿它的方式不是读
`DEEPSEEK_API_KEY`，而是浏览器 OAuth：`auth_init` 生成 `/dsh/authorize` 页 → 回环
`/oauth/callback` 收 code → `auth_exchange` 换出一把 token，此后以 `x-dsh-auth-token` 头发请求。
nanopi 的 `deepseek` provider 只有 `DEEPSEEK_API_KEY` 一条路，所以用户没法用账号余额，只能自己
去平台建一把普通 key。

## Decision

`packages/ai/src/auth/oauth/deepseek.ts` 复刻 dsh 的协议，挂在 `deepseek` provider 的
`auth.oauth` 上（`isSubscription: false`，它花的是账号在平台上的余额，不是订阅额度）。

- 登录：`generatePKCE()` + `startOAuthCallbackServer`（`127.0.0.1:0/oauth/callback`，校验 `state`）
  → `POST /auth-api/v0/dsh/auth_init`（`code_challenge`/`S256`、`state`、`redirect_uri`、`locale`、
  `login_source: "web"`）→ 浏览器开 `authorize_url`（只接受 `platform.deepseek.com/dsh/authorize`）
  → `POST auth_exchange`（`code`、`code_verifier`、`redirect_uri`、`device_id`、`device_model`、
  `os_version`）→ 存 `{type:"oauth", access: token, refresh:"", expires: MAX_SAFE_INTEGER}`。
- `device_id` 取 `LoginOptions.getDeviceId()`（TUI/WebUI/CLI 都传安装级 UUID），缺省 `randomUUID()`。
- 平台的 `{code, data:{biz_code, biz_msg, biz_data}}` 包装在 `requestPlatform()` 里解一次，
  `biz_code !== 0` 直接报错并把 `biz_msg` 带出来（实测假 code 拿到的是 `INVALID_CODE`）。
  平台客户端头 `x-client-platform/-bundle-id/-locale/-timezone-offset` 统一由 `clientHeaders()` 生成，
  `/dsh/auth_exchange` 缺 `x-client-platform` 会 422。
- 登录中途失败或取消时 `auth_cancel` 撤销远端授权，失败不影响本地结果。
- `toAuth` 返回 `{ headers: { "x-dsh-auth-token": access, Authorization: null } }`。`Authorization: null`
  是必需的：token 不是 key，OpenAI SDK 默认的 `Authorization: Bearer <apiKey>` 占位必须被删掉，
  否则服务器按 key 路径鉴权（实测混发时服务器只认 `x-dsh-auth-token`，但占位值本身没有意义）。
- `openai-completions` 的 `getClientApiKey()` 把 `x-dsh-auth-token` 认成已有的请求认证，和
  `authorization`/`cf-aig-authorization` 同一档，返回 `"unused"` 占位给 SDK。
- token 没有过期也没有 refresh（dsh README 的 Known Limitations 写明），`refresh` 是恒等返回；
  `expires: MAX_SAFE_INTEGER` 让 `Models` 的 OAuth 调度器不去调它。
- 注册：`load.ts` / `bundled-oauth.ts` / `scripts/oauth-flows.mjs` / `buildconfig.json` 的
  `oauth/deepseek` / `packages/coding-agent/src/build-components.ts` 的 `OAUTH_FLOW_IDS` 各加一条。

## Alternatives considered

**把 token 写进 `DEEPSEEK_API_KEY` 或存成 `api_key` 类型凭据。** 能少改 `getClientApiKey()` 一行，
但 dsh 本身就拒绝这么做：账号 grant 与用户 API key 是两条路，`DEEPSEEK_API_KEY` 里放一个不是 key 的
值，任何照着 `Authorization: Bearer` 走的调用点（`auth print-api-key`、`models.json` 的 key 引用、
用户手抄到别处）都会静默失效。分开存才可能同时支持「账号登录」和「自己的 key」。

**让 token 走 `Authorization: Bearer`。** 实测 `api.deepseek.com/chat/completions` 用
`Authorization: Bearer dsh_...` 会被当 api key 判 401（`****fake is invalid`），只有
`x-dsh-auth-token` 才进账号鉴权分支，协议上不可换。

**复刻 dsh 的 Host 内嵌 `/oauth/callback` 路由。** dsh 的 Host 本来就跑着 webServer，随手挂一条路由；
nanopi 的登录是单进程 CLI，`callback-server.ts` 的一次性回环服务已经覆盖所有浏览器 flow，
`redirect_uri` 用 `http://127.0.0.1:<port>/oauth/callback`，平台 `auth_init` 接受任意 loopback。

**模拟 dsh 的 `login_source: "desktop"`。** 那只影响平台授权完成后给用户展示哪种页面（web 收尾
跳 `/dsh/authorized?login_source=desktop`），nanopi 不需要那层；用 `web` 是平台对任意浏览器客户端的默认。

## Consequences

- `nanopi auth login --provider deepseek`、TUI `/login`、WebUI 的 OAuth 卡片和 `/logout` 自动出现，
  不需要在 coding-agent 侧加特例。
- `auth.json` 里 `deepseek` 同时只能有一条凭据（`api_key` 或 `oauth`），登录后要回到 key 得先 `/logout`。
- `x-dsh-auth-token` 被 `getClientApiKey()` 认作认证头后，任何 provider 只要带这个头就能绕过「无 key」报错；
  它只在 DeepSeek 的 flow 里产生，影响面限于自家 token。
- 平台若改了协议（字段名、头、biz 包装），登录会在第一次调用时报出来，不会静默拿到空 token。

## Testing

`packages/ai/test/deepseek-oauth.test.ts` 覆盖：PKCE/回调/`auth_exchange` 字段与客户端头（含
`code_challenge` 由 `code_verifier` 复算）、`biz_code` 非 0 的失败同时落到 callback 页(502)与 login、
非平台 `authorize_url` 被拒并触发 `auth_cancel`、取消时撤销远端授权、通过 `createModels` 解析账号
凭据后请求带 `x-dsh-auth-token` 且裸 `Authorization` 为 null、header-only 认证的直连路径。
`packages/ai/test/oauth-auth.test.ts` 钉住 `toAuth` 形状与 `isSubscription` 不为 true。
`packages/coding-agent/test/build-components.test.ts` 的 flow 列表随 `OAUTH_FLOW_IDS` 更新。
