# Agent Note: Devin 官网授权与 SWE 模型直连

Status: implemented

Ref: shinytale/agent/nanopi#988, shinytale/agent/nanopi#996

## Problem

旧的 `nanopi auth login --provider devin` 把浏览器送到自托管 WindsurfAPI 的 `/dashboard`。没运行网关时地址打不开；能打开时拿到的也只能是网关凭据，不是 Devin 账号凭据。用户要在 `/model` 里使用 SWE，且不依赖另一个进程提供模型接口。

## Decision

`devin` 仍是只有 OAuth 的模型 provider。`packages/ai/src/auth/oauth/devin.ts` 在 `127.0.0.1` 绑定空闲端口，打开 Devin CLI 官网授权页，用一次性 `state` 和 PKCE 在本机回调完成交换。授权码和令牌只发往各自固定的上游地址，不跟随重定向；客户端限定的凭据不作为 nanopi 会话使用。

`packages/ai/src/api/devin-connect.ts` 走上游 `GetChatMessage`，在发送时组装 Devin Connect 请求头和 protobuf，而不是给 OpenAI 请求加网关头。登录发回的会话凭据和其认证请求头仅发往固定的 Devin Connect 端点。`swe-2` 默认映射 `swe-2-medium`，切换思考档位时使用对应原生 selector；`swe-1-7-medium` 可直接选择。工具仍由 nanopi 的执行层管理。

授权参考 [WindsurfAPI 的本机浏览器登录](https://github.com/dwgx/WindsurfAPI/blob/v4.0.2/src/dashboard/devin-browser-login.js)，请求参考 [Connect 适配器](https://github.com/dwgx/WindsurfAPI/blob/v4.0.2/src/devin-connect.js)。不把官网授权入口等同于公开第三方模型 API；上游仍决定回调、凭据和模型是否获准。网关旧方案见 [WindsurfAPI provider](../feature/2026-12-03-devin-windsurfapi-provider.md)。

## Wire 校验

成功结束帧必须省略 `error`；字段存在但不是合法错误对象时按非法帧拒绝。`onPayload` 在发送前收到已编码请求帧的副本；返回 `undefined` 时发送原帧，显式替换只能是 `Uint8Array`，并复用单帧 16 MiB 上限、长度校验和未压缩请求标志。它和 `onResponse`/`onErrorResponse`、`fetch` 的等待都受请求信号约束，读取循环也用信号中断挂起的 `read()`；自定义传输不响应取消时不会永久等待。同一帧的多个用量子消息按顺序合并后汇总和计价，失败结束帧仍保留 `totalTokens` 与费用。工具结果按 schema 写入 `tool_result_is_error`（字段 9），工具调用的 `invalid_json_err`（字段 5）写入 `argumentsError`。provider-neutral 的 `toolChoice` 只接受 `auto`/`none`；运行时传入其他值直接报错，不静默降级为自动选择。 失败结束帧的错误码若不在 `unauthenticated`/`permission_denied`/`resource_exhausted`/`unavailable` 四类中，错误信息带上上游 `code`（如 `Devin Connect rejected the request (code: model_not_found)`），但不回显 `message`，避免把响应体里的凭据渲染给用户；四类已知码仍映射为面向用户的提示。

## Alternatives considered

- **改网页登录但保留网关调用**：可以复用网关的协议转换和账号池；但 Devin 会话令牌不是网关 `API_KEY`，模型调用仍要求另一实例和凭据。
- **通过 `devin acp` 委派任务**：CLI 可以自管登录和权限，但得到的是另一个 agent 的执行过程，不能作为 `/model` 的 SWE 模型驱动 nanopi 的工具。

## Consequences

- 模型和登录不依赖 WindsurfAPI 或官方 CLI 进程。浏览器需要能访问 nanopi 的本机回调；旧网关凭据或过期的 Devin 会话需要重新登录。
- `packages/ai/test/devin-provider.test.ts` 用真实 loopback 和模拟上游验证登录、凭据存储、CLI 请求头、SWE selector、流解析、工具结果与错误标志、结束帧校验、`onPayload` 副本/替换/取消、请求帧大小与标志、多用量子消息合并、自定义 `fetch` 取消、不支持的 `toolChoice` 拒绝以及失败结束帧的用量汇总。另用模拟上游未知错误码的结束帧覆盖 `Devin Connect rejected the request (code: ...)` 且不回显 `message`。未用真实 Devin 账号验证端到端。
