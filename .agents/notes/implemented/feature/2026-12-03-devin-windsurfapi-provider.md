# Agent Note: Devin provider 只保留 WindsurfAPI dashboard OAuth 登录

Status: implemented

Ref: shinytale/agent/nanopi#988

> 登录与模型传输已由 [Devin 官网授权与 Connect 直连](../bug-fix/2026-12-03-devin-loopback-connect.md) 取代。以下记录旧网关方案的凭据边界和取舍。

## Problem

Issue #988 要求参考 `dwgx/WindsurfAPI` 给 nanopi 加 Devin API 登录和请求头支持。WindsurfAPI 是自托管网关：dashboard 用 Google/GitHub/password 登录 operator，对外 OpenAI 兼容端点只认网关自己的 `API_KEY`；上游会话 token（`devin-session-token$...`）只在网关账号池内部使用，连 Bearer 校验都过不了。

`nanopi auth login` 只接受 OAuth。先加的 API key 登录虽然能在 `/login` 交互填 key，却无法接入正常的 `auth login` 命令，等于两套入口。用户随后明确要求「只保留 devin oauth login」，所以最终实现只提供 OAuth 登录。

## Decision

**devin provider 只有 OAuth 登录，没有 apiKey auth。** provider id `devin`，走 `openai-completions` 适配器，默认 `http://127.0.0.1:3003/v1`。`auth login --provider devin` 打开 WindsurfAPI dashboard，让 dashboard 完成 Google/GitHub/password 登录；用户输入 dashboard password，flow 用 `PUT /dashboard/api/settings/credentials` 验证 operator 身份并读取生效的网关 key，存成 OAuth credential。请求时 `toAuth` 把该 key 作为 `apiKey`，从 credential 的 `DEVIN_BASE_URL` 或当前 `DEVIN_BASE_URL` 得到 `baseUrl`。

`DEVIN_BASE_URL` 只是 OAuth flow 的网关地址开关，不是 API key 环境变量：`DEVIN_API_KEY` / `WINDSURFAPI_API_KEY` 不再注册到 `env-api-keys.ts`，provider 也不提供 `auth.apiKey`。没有登录 credential 时 provider 不可用，`/login` 只显示 `Sign in with WindsurfAPI`。

**请求头只注入网关实际用于会话粘性的信号。** `withDevinHeaders` 在 `stream` / `streamSimple` 入口把 `options.sessionId` 写成 `x-session-id`，大小写不敏感地尊重调用方已设的值。WindsurfAPI 在带 API key 时主要用 body 里的 caller key 做路由，`x-session-id` 在本地部署下参与 dashboard session 粘性；不伪造内容、不覆盖调用方信号。

**模型目录来自 WindsurfAPI 的 catalog 快照。** `generate-models.ts` 的 `devinModels()` 列出常用 selector alias（`swe-2`、`claude-*`、`gpt-*`、`gemini-*`、`kimi-*`、`glm-*` 等）。网关只服务账号 live catalog 里的 selector，目录只是可输入的 alias，网关会拒绝不在目录里的模型。

## Alternatives considered

### 同时保留 API key 登录和环境变量

最强理由：自托管、无浏览器环境可以手动填 key，不依赖 dashboard 密码。否决理由：`nanopi auth login` 只走 OAuth，API key 登录进不了这条命令；两个入口还让用户误以为上游会话 token 也能直接填。用户明确要求只保留 OAuth，dashboard 本身也支持密码登录，不依赖 Google/GitHub。

### 在 nanopi 里实现上游 Devin Auth1 / Firebase 登录

最强理由：看起来更贴近「Devin API 登录」，能自己拿会话 token 入池。否决理由：WindsurfAPI 已经把这条链封装在 dashboard 里，对外端点只认网关自身的 `API_KEY`；让 dashboard 做上游 OAuth，nanopi 只保存/校验网关 key，避免维护第二套登录算法。

### 不建内置 provider，让用户写 models.json

最强理由：网关自托管，endpoint 因人而异。否决理由：用户得自己拼 OpenAI 兼容的 baseUrl、key、模型 selector 和会话头；内置 provider 把默认地址、OAuth 入口和会话头收在一处，models.json 仍可覆盖。

### 请求头写死在 api 适配器里，不包一层 ProviderStreams

最强理由：只有一处调用，少一层间接。否决理由：`withOpenCodeSessionHeader` 已有 provider 层包一层的先例；直接改适配器会碰到 OpenAI 兼容的公共路径，包装层还能离线单测头注入。

## Consequences

- `devin` provider 进 `builtinProviders()`。`auth.login` 与 `auth.check` 只认 OAuth credential，旧 API key 登录路径不存在；没有 credential 时模型不可用。
- `DEVIN_BASE_URL` 仍可由环境或 credential env 设置 OAuth 网关地址；生成的模型目录默认指向本地 WindsurfAPI，`DEVIN_API_KEY` / `WINDSURFAPI_API_KEY` 不再被 nanopi 读取。
- 会话头在 ai 包的 provider 层注入，不经过 coding-agent 的 `transformHeaders`；直接调用 `provider.stream` 也有这个头。
- OAuth flow 注册在 `scripts/oauth-flows.mjs`、`load.ts`、`bundled-oauth.ts` 和 `buildconfig.json`。`base` flavor 默认不含 OAuth flow，devin 登录不可用。
