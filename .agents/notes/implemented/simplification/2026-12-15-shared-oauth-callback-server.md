# Agent Note: Sign in with ChatGPT 复用共享的 OAuth 回调服务器

Status: implemented

## Problem

`packages/ai/src/auth/oauth/` 里有两份 loopback OAuth 回调服务器：`callback-server.ts` 的
`startOAuthCallbackServer` 供 Anthropic、OpenAI Codex、OpenRouter、Antigravity、Devin 使用；
`openai-chatgpt.ts` 自己再写了一个 `startCallbackServer`，也 import 了 `node:http`。

两份实现已经分叉：ChatGPT 版没有 `frame-ancestors` CSP 头，错误页与成功页
各写一套文案，`close()` 自己调 `closeAllConnections()`，而共享版的 `close()` 只调 `server.close()`。
issue #1104 问「为什么 ts 源码里既有 `node:http` 又有 `node:http2`，能不能统一一下」。

`node:http` 与 `node:http2` 不能互相替代：ChatGPT、Anthropic 等 provider 的 OAuth 回调是浏览器重定向
和 `fetch` 打的 HTTP/1.1 请求，`webui-server.ts` 也是 HTTP/1.1 + SSE；`cloud/openai-grpc.ts` 是
OpenAI Cloud 的 gRPC 客户端，gRPC 的帧与 `grpc-status` 靠 HTTP/2 的 stream 和 trailers，HTTP/1.1 发不出去。

能统一的是同一协议下的重复实现：把 ChatGPT 的回调服务器并回 `startOAuthCallbackServer`，
`packages/*/src` 里就只剩一份自建 HTTP 服务器代码（`webui-server.ts` 是另一个东西，不动）。

## Decision

`openai-chatgpt.ts` 改用 `startOAuthCallbackServer`，删掉本地的 `createServer`、`sendHtml`、
`CallbackServer` 类型和 HTTP 回调处理器。ChatGPT 的回调有两条其他 provider 没有的规则，共享服务器
为此加两个可选项：

- `state` 接受 `string` 或 `(received: string | null) => boolean`。ChatGPT 传匹配器，接受
  [onboarding 后缀](../bug-fix/2026-11-27-openai-oauth-onboarding-state-suffix.md) 的 state。
- `invalidCallbackMessage(url)` 在路由、state、code 检查之后、`claimed` 之前跑。返回消息就在
  浏览器页面上写 400，**不 claim、不结束登录**。ChatGPT 用它校验 `client_id`：另一个 client 的
  回调只拿到错误页，登录继续等待正确的回调。
- `complete(code, url)` 的第二个参数是完整回调 URL，ChatGPT 用它在完成时取出 `clientId`。

对 ChatGPT 而言可观察变化只有页面文案与响应头：

- 失败页 `OAuth state mismatch` → `State mismatch.`（共享服务器的统一文案，与 Anthropic 相同）
- 成功页 `ChatGPT authentication completed. You can close this window.` →
  `Signed in to ChatGPT. You may now close this page.`
- 回调页多出 CSP 头（`default-src 'none'; style-src 'unsafe-inline'; frame-ancestors *`）

`redirectHost` 固定为 `127.0.0.1`，与绑定 host 覆盖解耦，和原来的 redirect_uri 一致。

ChatGPT 原 `close()` 里的 `closeAllConnections()` 没有搬进共享版：验证过 Node 24 的
`server.close()` 已经会关掉空闲 keep-alive 连接，一条带 keep-alive agent 的临时脚本在调不调
`closeAllConnections()` 两种情况下都是同样的结果（socket 被销毁、`close()` 回调触发），没有
可观察差异，所以共享版只调 `server.close()`。

## Alternatives considered

- **保留 ChatGPT 自己的回调服务器，只统一页面文案**：重复实现的代价就是这次暴露的这些问题——
  它没有 CSP 头、自己重复渲染 oauth 页面。文案统一不解决实现分叉。
- **把 `client_id` 校验扔进 `complete` 抛错**：共享服务器把 `complete` 的异常渲染成
  502 `ChatGPT sign-in failed.` 并结束登录。原行为是 400 页面、登录继续等待（用户可能重走
  authorize 或换账号重试），两者不可互换，所以需要「拒绝但不 claim」的钩子。
- **改成一个通用的 `validate(url): string | undefined` 返回已 claim 标志之类的大钩子**：目前只有
  ChatGPT 需要，第二个调用方出现前不设。
- **让 `node:http` 与 `node:http2` 共用一套封装**：两者协议不同（HTTP/1.1 服务端 vs HTTP/2
  gRPC 客户端），没有共同形状可抽象；强行合并只会得到一个转发模块。

## Consequences

- 收益：`packages/ai/src` 的 `node:http` 只剩 `callback-server.ts` 一处；ChatGPT 登录获得共享
  服务器的 `frame-ancestors` CSP 头与统一的关闭/中止逻辑。
- 不改变的：ChatGPT 登录仍不设回调超时，`openai-chatgpt.ts` 的 `startOAuthCallbackServer` 调用
  不传 `timeoutMs`，与 Anthropic、Codex 一致；只有 OpenRouter 与 Devin 传了它。
- 代价：ChatGPT 回调页文案与其他 provider 统一，依赖旧字样的脚本/文档（如有）需要跟着改。
  测试同步更新为 `State mismatch.`。
- 上限与重访信号：`invalidCallbackMessage` 与 `state` 匹配器是为 ChatGPT 开的两口子。若再出现第三个
  需要「回调被拒绝但登录继续等待」的 provider，改为让 `complete` 自己决定页面与是否结束登录，
  而不是继续往 options 里加回调。
- 验证：`packages/ai/test/oauth-callback-server.test.ts` 覆盖 state 匹配器 + `complete` 收到 URL、
  `invalidCallbackMessage` 拒绝后仍可被正确回调完成；`packages/ai/test/openai-chatgpt-oauth.test.ts`
  覆盖 onboarding 后缀、未知后缀、重复后缀、错误 client ID、重试换 client ID 的全流程。
