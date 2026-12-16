# Agent Note: Codex 生图使用普通 Responses

Status: implemented

Ref: shinytale/agent/nanopi#1017

## Problem

Codex 生图把 `image_generation` 作为服务端托管工具发送。启用 Responses Lite 后，补齐 `reasoning.context: "all_turns"` 和 `parallel_tool_calls: false` 只能通过参数校验；真实接口随后返回 HTTP 400，明确指出 Lite 只支持函数、自定义工具和客户端执行的工具搜索。

同一端点走普通 Responses 能返回图片，但响应可能没有 `Content-Type`。实测 HTTP 200 的正文以 `event: response.created` 开头，图片在 `response.output_item.done` 内，`response.completed.output` 为空。只根据响应头选解析器会错把这段 SSE 当 JSON，并把含图片数据的响应正文当成报错。

## Decision

`openai-codex-images` 使用普通流式 `/codex/responses`。合并调用方和模型头后去掉 Lite 头，避免它们重新打开不兼容的协议。请求不注入 Lite 专用的 `reasoning.context`，并显式指定 `parallel_tool_calls: false`；鉴权、会话头、chat carrier 和 `image_generation` 工具声明不变。此形状与 [oh-my-pi 的 hosted 图片路径](https://raw.githubusercontent.com/can1357/oh-my-pi/main/packages/ai/src/images/openai-hosted.ts) 一样不主动开启 Lite。

响应声明 `text/event-stream` 时按块解码；否则读正文，用开头的 SSE 字段区分错误标注的 SSE 和 JSON。两种 SSE 来源共享 `data:` 行解析和图片收集逻辑；完成事件未带图片时仍使用 `output_item.done`。真正的 JSON 响应继续按 JSON 解码。

本决定只取代[请求对齐记录](2026-12-08-codex-image-hosted-request-alignment.md)中的 Lite 和响应分流；会话身份、计价与 carrier 选择不变，不涉及聊天传输。

## Alternatives considered

- **补全 Lite 校验字段**：改动最小，也能解决 `parallel_tool_calls` 报错；真实请求仍因工具类型被拒绝，无法完成出图。
- **按 `stream: true` 一律用 SSE 读成功响应**：可以不信任响应头、直接流式解析，但会吞掉代理返回的合法 JSON 图片，重现原来的 JSON 降级回归。只在正文可识别为 SSE 时走同一个事件解析器。

## Consequences

- 生图不需要先走一次必然失败的 Lite 请求。聊天 provider、鉴权和错误重试策略不动。
- 声明为 SSE 的响应不需要收齐正文；未声明 SSE 的成功响应按原 JSON 路径缓冲文本，再识别格式。后一种路径的临时内存随正文大小增长，换来对代理 JSON 和无类型 SSE 的兼容。

## Testing

- `packages/ai/test/openai-codex-images.test.ts` 覆盖模型和调用方的 Lite 头不能重新启用 Lite，以及没有类型头或误标为 JSON 的 SSE 与真正的 JSON 响应。
- `packages/coding-agent/test/pi-image-tool.test.ts` 验证上层工具契约不变。
- 使用已登录账号从修复后的源码发起一次 Logo 请求。普通 Responses 返回 HTTP 200，没有 `Content-Type`，provider 从 SSE 提取 WebP 并写出可解码文件。
