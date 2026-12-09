# Agent Note: Codex 出图必须带 chat 模型而非图片模型 ID

Status: implemented

Ref: shinytale/agent/nanopi#971

## Problem

Codex 登录的会话调用 `generate_image` 报：`The 'gpt-image-1' model is not supported when using Codex with a ChatGPT account.`

根因在 [Codex hosted image generation](../feature/2026-12-01-codex-hosted-image-generation.md) 落地的
`openai-codex-images`：`/codex/responses` 请求的 `model` 字段用了图片 catalog 条目的 id（`gpt-image-1`）。
但 Codex 的 hosted `image_generation` 工具是在一个 **chat 模型**下运行的——`model` 是编排这次请求、
调用工具的 chat 模型，实际出图模型由工具后端选择。把图片目录 id 放进 `model`，
ChatGPT 账号的 Codex 端点按 chat 模型校验，直接拒绝。

## Decision

`openai-codex-images` 的 `model` 字段改为取一个 Codex chat 模型 id：

- `generate_image` 工具在调用 `generateImages()` 时，把当前会话 chat 模型（`ctx.model`）作为
  `ImagesOptions.carrierModel: { provider, id }` 传入，前提是它的 provider 与选中的图片模型一致。
- `openai-codex-images` 用 `carrierModel.id` 填 `model`；provider 不匹配或没有 carrier 时回落到
  内置 chat 模型 `gpt-6.1-sol`，保证直接调图片 API 的调用方也不会再发出图片模型 id。
- `carrierModel` 加到公共 `ImagesOptions`，provider 各自解释：不需要 carrier 的 `openrouter-images`
  忽略它。校验 provider 一致，避免把 openrouter 的模型 id 塞进 Codex 请求。

catalog 里的 `gpt-image-1` 是 hosted 图片入口的逻辑 ID，不是后端确认的模型名。它保留在目录和
结构化结果中；`generate_image` 的结果摘要显示 `Codex（服务端选模）`。usage 计价、鉴权、请求头、
`tool_choice` 不变。

## Alternatives considered

- **把 catalog 图片条目的 id 改成 chat 模型 id**：会让 `getModelOfType("image")` 返回的东西名不副实，
  也丢掉图片目录 ID；`AssistantImages.model` 就不能再标识处理请求的图片入口。
- **在 `generate_image` 工具里用 `onPayload` 改写 `body.model`**：能修，但工具就得知道 Codex 的 wire
  格式，把协议细节从图片 API 泄漏到调用端。carrier 作为 provider-neutral 选项更干净。
- **不设回落，缺 carrier 就报错**：直接调图片 API 的调用方（测试、extension）没有会话模型，会全部失败；
  一个已知可用的 chat 模型默认值更符合 `ImagesOptions` 其他字段的宽容风格。

## Consequences

- Codex 会话生图不再报 `gpt-image-1 is not supported`；`model` 用会话当前 chat 模型，与 oh-my-pi 的
  hosted 路径一致。
- `ImagesOptions` 多一个可选字段，对现有调用方无破坏；`openrouter-images` 忽略它。
- 回落的 `gpt-6.1-sol` 需在 Codex 账号下可用；正常会话总会带 carrier，回落只覆盖无会话模型的直接调用。

## Testing

- `packages/ai/test/openai-codex-images.test.ts`：断言请求体 `model` 是 chat 模型而非 `gpt-image-1`，
  覆盖传入 carrier、跨 provider carrier 被忽略两条路径。
- `packages/coding-agent/test/pi-image-tool.test.ts`：断言工具把会话 chat 模型作为 carrier 转发，
  跨 provider 的会话模型不转发，且摘要不把逻辑 ID 当作出图模型显示。
- `pnpm run check` 全绿；`pnpm run check:agent-notes` 无新增提醒。
