# Agent Note: 订阅制 OAuth 登录统一改为纯本地回调完成

Status: implemented

> 范围更新：原本只覆盖 Antigravity；按反馈「不只是 antigravity，是全部 login 中带有这个字段的 provider」，
> 同一决定扩展到 OpenRouter、OpenAI Codex、Anthropic browser、Sign in with ChatGPT。

## Problem

`antigravity.ts` 的登录在启动 loopback 回调服务器的同时，还跑一个 `manual_code` 提示让用户粘贴
重定向 URL（`"Complete login in your browser, or paste the redirect URL here:"`）。回调和粘贴
彼此竞速，谁先到谁完成登录（`waitForCallbackOrManualInput`）。用户（issue #972）要的是：去掉
这个粘贴步骤，浏览器授权成功后 nanopi 自动写入 oauth 凭据并提示登录成功。

这条路径和 [Antigravity 对齐官方客户端的改造](../../implemented/bug-fix/2026-11-26-antigravity-login-matches-agy-client.md)
是同一处登录，那篇笔记记的「手动粘贴的 URL 也校验 state」在本次改动里被收窄——手动入口不存在了，
state 只在 loopback 回调上校验。

## Decision

`packages/ai/src/auth/oauth/antigravity.ts`：

- 登录只依赖 loopback 回调。`startOAuthCallbackServer` 删掉「端口被占就放弃、走粘贴」的回退：先用
  固定端口 `51121`，被占再退回系统分配的空闲端口；两个都起不来就直接报错，不再给出手动入口。
- 删掉 `waitForCallbackOrManualInput` 调用与 `parseRedirectInput` 辅助函数，直接 `await callback.wait()`。
  不再发出 `manual_code` 提示，`auth_url` 的 instructions 改成「授权后自动保存凭据并完成登录」。
- `auth_url` 与 token 交换、`resolveProject`、返回 credential 的链路保持不变。credential 仍由
  `Models.login` 写入 `CredentialStore`，UI 的成功提示（`Logged in to Google Antigravity`）沿用现有的
  `completeProviderAuthentication`——「写入 oauth 信息并提示登录成功」由既有链路完成，登录流程本身
  不需要再加通知。

`packages/ai/test/antigravity-oauth.test.ts` 改为用真实 loopback 回调驱动登录：在 `auth_url` 事件里
按 `redirect_uri` + `state` 发一个 GET 到回调服务器，断言拿到凭据、回调页是 200、instructions 不再
含 `paste`，并让 prompt 一旦被调用就失败，从而锁死「不再有手动粘贴」。另加一条用例确认 state 不匹配的
杂散回调只会拿到 400 页面、不会触发 token 请求、也不会结束登录。

## Decision: 扩展到其他 provider

同一份 `manual_code` 竞速逻辑原本也存在下面四个 provider 的登录里。它们和 Antigravity 一样删掉
「回调 vs 手动粘贴」的竞速，只保留 loopback 回调：

- `packages/ai/src/auth/oauth/openrouter.ts`：删掉 `parseAuthorizationInput` 与
  `waitForCallbackOrManualInput`，直接 `await callback.wait()`；instructions 改为「自动保存并完成」。
- `packages/ai/src/auth/oauth/openai-codex.ts`：端口 1455 被 Codex CLI 占用时改成系统分配的空闲端口，
  两个都起不来就明确报错，不再退化成粘贴；删掉 `parseAuthorizationInput` 与竞速调用。
- `packages/ai/src/auth/oauth/anthropic.ts`：browser 登录固定端口 53692 被占时退回空闲端口，两个都起不来
  就报错；删掉竞速调用。`copy_code` 登录是用户在 `select` 提示里显式选择的 headless 路径，不是竞速，保留。
  `parseAuthorizationInput` 仍被 copy-code 复用，保留。
- `packages/ai/src/auth/oauth/openai-chatgpt.ts`：删掉 `authorizationResultFromManualInput` 与
  `Promise.race([callback.result, manualCode])`，改为只等回调。当时还用一个本地的回调服务器
  （signal 监听、固定端口 1455 被占回退到空闲端口），authorize URL 与 token 交换都用服务器实际绑定
  的 `redirectUri`。本地服务器后来并进了共享的 `startOAuthCallbackServer`，见
  [Sign in with ChatGPT 复用共享的 OAuth 回调服务器](../simplification/2026-12-15-shared-oauth-callback-server.md)。
  既有 reauthorization / state suffix 决定不变。

`waitForCallbackOrManualInput` 辅助函数在 `packages/ai/src/auth/oauth/callback-server.ts` 中已无生产调用方，
连同它在 `packages/ai/test/oauth-callback-server.test.ts` 的专属测试一并删除。`AuthPrompt` 的 `manual_code`
联合分支保留：`copy_code` 登录仍用它；`packages/coding-agent/src/core/provider-composer.ts` 的
`onManualCodeInput` 是给第三方扩展的兼容回调，也不在本次范围。

## Alternatives considered

- **保留手动粘贴但把提示文案改成「授权成功后自动登录」**：文案变了行为没变，输入框还在，`manual_code`
  提示依然存在；用户要的是去掉这一步，不是改叫法。
- **保留粘贴作为端口分配失败时的兜底**：这样就必须维持 `parseRedirectInput`、state 校验和
  `waitForCallbackOrManualInput`，手动入口没有真正删除。改动的价值就在于移除这条并行路径和它的测试面，
  宁可在无法绑定本地端口时明确失败，也不静默退化回手动模式。
- **去掉回调服务器，改为轮询 OAuth 端点**：授权码只会通过重定向交给客户端，没有回调就没有授权码；
  且轮询需要各 provider 额外的端点支持，超出本次范围。
- **保留 copy-code 登录也一并删掉**：那不是「回调与粘贴竞速」，而是 Anthropic 用户在 `select` 提示里
  主动选择的无浏览器路径；删掉它会移除 headless 场景下的唯一登录方式，超出 issue #972 的范围。

## Consequences

- 收益：Antigravity 登录只剩一条完成路径，UI 上不再出现让人粘贴 URL 的输入框，授权成功后自动收尾。
- 代价：这些 provider 都需要浏览器和 nanopi 在同一台机器（或能访问 loopback 地址）。SSH 等远端场景
  不能用粘贴绕过；若回调地址不可达，登录无法完成。Anthropic 的 copy-code 是显式选择的例外，仍可用于
  headless 场景。
- 代价：OpenAI Codex 与 ChatGPT 仍共用首选端口 1455；两者同时登录时后者会回退到空闲端口，
  authorize URL 里的 `redirect_uri` 随实际端口变化。
- state 校验仍保留，只是从「回调 + 粘贴」两处收敛到回调一处；杂散回调的既有语义不变——返回错误页面，
  不结束等待。
