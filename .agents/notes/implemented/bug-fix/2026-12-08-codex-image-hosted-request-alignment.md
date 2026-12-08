# Agent Note: Codex hosted 出图请求对齐 oh-my-pi 的已验证形态

Status: implemented

Ref: shinytale/agent/nanopi#1017

Lite 请求和只按 `Content-Type` 分流的决定由 [Codex 生图使用普通 Responses](2026-12-08-codex-image-standard-responses.md) 取代；会话身份、工具配置和错误处理的约束不变。

## Problem

Codex 订阅会话调用 `generate_image` 仍报 `Codex image generation failed with HTTP 400`，而 oh-my-pi
用同一个 `/codex/responses` 端点能出图。之前的修复只把 `model` 从图片 catalog id 换成 chat carrier，
但没有对齐其余请求形态，而且失败信息只取 `response.error.message`：后端拒绝时拿不到响应体，无法判断
是头部、stream 还是工具配置的问题。

对比 `can1357/oh-my-pi` 的 `packages/ai/src/images/openai-hosted.ts`，可核对的请求差异集中在四处：
Codex 会话头（`session-id` / `thread-id` / `x-openai-internal-codex-responses-lite: true`）、流式请求、
请求体的 `instructions` 与 `tools[0]` 的 `action` / `output_format`，以及错误分支输出原始响应体。

## Decision

`openai-codex-images` 的请求形态向 oh-my-pi 的图片路径对齐：

- 头部：保留鉴权与 account id，新增 `x-openai-internal-codex-responses-lite: true`；`session-id`
  与 `thread-id` 从 `ImagesOptions.metadata["nanopi.requestIdentity"]` 读取（chat Codex provider 用的
  同一份身份），没有身份时在 API 内生成一份 uuidv7。会话头是 canonical 的：调用方/model headers
  不能覆盖它们，避免身份被顶掉。HTTP 路径不再发 `OpenAI-Beta: responses=experimental`——oh-my-pi
  只在 WebSocket 握手里发它。
- 请求体：`stream: true`，带 `instructions`，`tools[0]` 带 `action: "generate" | "edit"`（按是否有
  输入图片决定）和 `output_format: "webp"`；`size` 由 `aspectRatio` 或 `size` 解析成 `1024x1024`
  等具体尺寸后再带。底层仍由 chat 模型作 carrier（`model` 字段语义不变）。
- `reasoning.context: "all_turns"`：Lite 头启用后后端校验该字段，缺失会以 HTTP 400 拒绝并回
  `X-OpenAI-Internal-Codex-Responses-Lite requires reasoning.context to be all_turns`。上一轮补 Lite 头
  时漏了它，错误体透传上线后才拿到明确文案；两者必须成对出现——只带头不带头要求的 body 字段
  等于把 400 从「不知道哪错」变成「知道哪错但仍失败」。
- 响应：走 SSE，收集 `response.output_item.done` 的 `image_generation_call` 与
  `response.completed` 的 `output`；`response.failed` / `error` 事件当作失败。保留原有 JSON 响应
  兼容分支，以兼容代理把流式降级成 JSON 的情况。`isSse` **只**按 `content-type` 含
  `text/event-stream` 判定，不再用 `body.getReader` 兜底：所有带 body 的 `Response`（包括
  `application/json`）都有 `getReader`，把它当 SSE 会让只认 `data:` 行的解析器吞掉 JSON 响应，
  最终报 `no image` 并丢掉 `responseId`。
- 错误：`!ok` 时读原始响应文本，提取 `detail` / `error.message` 后拼进 `Codex image generation
  failed with HTTP <status>: <body>`；4xx 不重试，直接进入错误分支。这样下次 400 能直接看到 body。
  `HTTP <status>` 前缀**只**用于非 2xx：带内 SSE 错误（`error` / `response.failed`）随 HTTP 200 返回，
  此时 `failureMessage` 只输出后端纯文案（`Codex image generation failed with <detail>`）。评审指出
  无条件拼前缀会把带内失败误报成 `HTTP 200`，与「`HTTP <status>` 仅用于 Non-2xx 响应体」的语义冲突。

公共契约上，`ImagesOptions` 新增 `codexRequestIdentity?: { sessionId, threadId }`，`generate_image`
工具从 `ctx.sessionManager.getSessionId()` 传入；直接调用图片 API 且没传身份时，API 自己生成一份
uuidv7，保证头始终存在。usage、计价、`AssistantImages` 形状不变。

## Alternatives considered

- **只补头部，保留 `stream:false` 与非流式 JSON**：能排除头部差异，但 oh-my-pi 只在流式路径验证过
  hosted 图片，`stream:false` 仍可能被后端按不同的 schema 校验而 400；这次直接对齐已验证的路径。
- **把 chat 的 `openai-codex-responses` provider 搬过来做 carrier**：需要把 `ImageModel` 转成
  `Model`，绕开 `modelRegistry.generateImages()` 的鉴权与 usage 记账；API 内部对齐请求形态更可控。
- **把错误体塞进异常让上层 catch**：现有 `generateImages()` 契约是返回 `AssistantImages` 错误结果，
  不改契约；把响应体拼进 `errorMessage` 既能定位又不影响调用方。
- **硬编码会话 id 常量**：同一账号并发会话会被后端按同一 session 归并，影响缓存与配额统计；
  从会话元数据或 uuidv7 取真实身份。
- **不发 Lite 头以绕开 reasoning 校验**： Lite 标记是 oh-my-pi 已验证路径的一部分，去掉它虽然能
  躲过这次 400，但会偏离验证过的请求形态，把问题推到下一个未知差异；保留头并补齐它要求的字段。

## Consequences

- 请求头/体更接近 oh-my-pi 的 Codex 客户端，400 时错误信息带响应体，可直接判断根因。
- 图片输出格式从 `image/png` 改为 `image/webp`（`output_format: "webp"`），`generate_image` 落盘
  扩展名与 transcript 展示随之使用 `.webp`。
- `session-id` / `thread-id` 每次工具调用可能变化（直接 API 调用生成的 uuidv7），但同一 agent 会话
  内稳定（来自 sessionManager）；与 chat 请求共享同一份 requestIdentity 时完全一致。
- 流式解析只覆盖 hosted 图片需要的事件（`response.output_item.done` / `response.completed`）；
  后端若发其他事件会被忽略，不会误报失败。
- SSE 分帧不变量：`readSseEvents` 必须交付每个 chunk 中的所有完整行，空行与 `[DONE]` 只跳过、
  不提前返回。一次 `reader.read()` 可以包含 `response.output_item.done` 和 `response.completed`；
  停在第一行会把后续事件留在 buffer 里，丢掉完成事件。

## Testing

- `packages/ai/test/openai-codex-images.test.ts`：断言新头部、`stream:true`、`instructions`、
  `tools[0].action` / `output_format` / `size`，以及 SSE 响应的图片收集、错误体透传与 4xx 不重试。
- `packages/coding-agent/test/pi-image-tool.test.ts`：断言工具把会话 id 作为 `codexRequestIdentity`
  传给 provider；跨 provider 不受影响。
- 单 chunk 多事件回归用例：3 张图 + completion 塞进同一个 Response body，确保分帧不丢事件。
- `pnpm run check`、`node ./test.mjs` 与包级相关测试全绿。
- JSON 降级回归用例：`content-type: application/json` 的合法 `CodexImageResponse`（带
  `image_generation_call.result` 与 `id`）必须原样带回图片与 `responseId`，防止 `getReader`
  兜底把代理降级响应误判成 SSE。
- 带内错误回归用例：`error` 与 `response.failed` 两种 SSE 事件在 HTTP 200 下必须输出纯后端文案，
  断言不含 `HTTP 200`；非 2xx 用例继续断言 `HTTP 400` 与响应体同时出现。
- 原 `reasoning.context=all_turns` 回归用例由后续普通 Responses 的请求形态断言取代。
