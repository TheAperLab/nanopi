# Agent Note: Codex 会话用订阅额度出图

Status: implemented

Ref: shinytale/agent/nanopi#947

## Problem

`pi image` 在 Codex 登录的会话里报「没有生图工具」。工具本身（`generate_image`）在，guideline 也在，
但 `resolveImageModel()` 从会话 provider 和全局 `getAvailableOfType("image")` 拿到的是空：tree 上
唯一的图片 API 是 `openrouter-images`，ChatGPT OAuth 会话没有可用的 image model。模型看到的状态
就是这样，回一句「没有生图工具」是对它视野的准确描述。

根因是 [autonomous-generate-image](../feature/2026-11-14-autonomous-generate-image.md) 当时的明确取舍：
只 port 了 `pi-image` 的 tool 两个文件，把 #753 的 provider 侧（`openai-codex-images` / hosted Responses
钩子）留在外面，因为当时的目标是「给模型一个出图入口」，而 `openrouter-images` 已注册就够。
那次取舍对当时的目标成立，但留下一个确定的空缺：用 Codex 订阅登录的人永远画不了图。

## Decision

新增 `openai-codex-images` 图片 API：走 Codex Responses 端点的 hosted `image_generation` 工具，
用当前 ChatGPT OAuth 订阅额度出图。这是独立的图片 API，不把 chat 模型伪装成 image 模型——
`ImageModel.type="image"` 的契约要求模型只经 `generateImages()` 使用。

请求形状与 Codex chat 的 SSE 请求共用鉴权语义（Bearer token 解出 `chatgpt_account-id`、
`originator`、`OpenAI-Beta: responses=experimental`），但用非流式 `/codex/responses`：hosted 工具
把结果放进 `image_generation_call` 输出项的 `result` 字段（base64 PNG），Responses 流协议不把它
当图片块往外发。`tool_choice` 强制选中该工具，`store:false` 与 chat 路径一致。usage 从响应的
`input_tokens`/`output_tokens` 读出，`calculateCost()` 按 catalog 计价——但 catalog 的 price 是占位
0，因为账单走订阅而不是 token，保留 token 计数即可，不虚构美元成本。

catalog 侧给 `openai-codex` 加一条 `gpt-image-1` 的纯 image 条目，只进 `IMAGE_MODELS`、不进 chat
catalog。`getAllAvailable()` 对非 chat 模型不做 `filterModels` 过滤，所以即便账号的 `/models` 列表
不含图片模型，它仍然可用——订阅出图不走账号的 chat 模型白名单。`buildconfig.json` 的 `endpoint`
API 集加入 `openai-codex-images`，`full` 靠 `__ALL__` 覆盖；`base`/`minimal` 仍显式关掉
`module/pi-image`，维持「最小构建只给 bash」的边界。

`KnownImageApi` 增加 `"openai-codex-images"`；images registry 与 provider 的 `images` 映射各自注册
该 API；`scripts/build-apis.mjs` 的 `apiModulePath()` 把它和 `openrouter-images` 一并当作「直接替换
实现模块」处理，保证裁剪构建里 lazy 包装器与实现都被 stub 顶掉。新增 disabled stub 保持导出面一致。

**不动 token 预算。** 用户明确要求不增加 token 预算：`sku-prompt-budget` 的 PINNED 钉值靠 system
prompt 与工具声明的文本长度。本次不改 `generate_image` 的 description、guideline、参数 schema，
也不碰 system prompt——工具早已注册、guideline 早已写好，缺的只是可用模型。行为变化全部落在
`generateImages()` 的 dispatch 与 catalog 上，不进任何发给模型的提示词。

## Alternatives considered

- **用当前 chat 模型作 carrier，打 `/responses` 带 `image_generation` 工具**：oh-my-pi 的 OpenAI-hosted
  路径就是这么做的。但 nanopi 的 `ImageModel` 与 `Model` 是两套类型，carrier 方案要么让 chat 模型
  冒充 image 模型（破坏 `type` 判别），要么在 tool 里绕过 `modelRegistry.generateImages()` 手写一条
  请求（绕开鉴权解析、usage 记账与 provider 抽象）。独立 image API 让现有通路原样工作。
- **只补诊断信息，不接出图**：issue 的诉求是让 `pi image` 真能画，不是把「没有工具」说得更清楚。
  tool 早有 `no image model` 的报错文案，补诊断不改变「画不出来」这个事实。
- **接 OpenRouter 图片模型作为兜底**：OpenRouter 路径已经可用；问题恰恰是没有 OpenRouter key、只有
  Codex 订阅的会话。加兜底不覆盖这个场景。
- **扩大 `base`/`minimal` 的 `module/pi-image`**：那会让最小构建多出一个工具和一条图片 API，直接顶到
  token 预算与体积预算，与用户的约束相反。

## Consequences

- ChatGPT OAuth（Codex）会话里 `getAvailableOfType("image", "openai-codex")` 现在返回 `gpt-image-1`，
  `generate_image` 得以用订阅额度出图；`pi image` 不再因缺 image model 而失败。
- `Models.getModelsOfType("image")` 现在同时能列出 openrouter 与 openai-codex 的图片模型；写死
  「所有图片模型都属 openrouter」的断言要放开（`packages/ai/test/images-models.test.ts` 已更新）。
- catalog 的图片价格为 0，accounting 只保留 token 计数，不产生美元成本；若将来订阅也能报单次费用，
  在这里补 price 即可，不影响 dispatch。
- `base`/`minimal` 构建里该 API 被 stub 顶掉，不含 hosted 图片实现；只有 `full` 与 `endpoint` API
  集的构建能用。

## Testing

- `packages/ai/test/openai-codex-images.test.ts`： hosted 工具请求形状（鉴权、account header、
  `tool_choice`）、base64 解码、usage 解析、无图/后端错误/中止的失败形态，以及通过内置 provider 的
  `Models.generateImages()` 端到端 dispatch。
- `packages/ai/test/images-models.test.ts`：放开「图片模型只属 openrouter」的断言。
- `pnpm run check` 全绿；`node ./test.mjs` 全绿；`packages/coding-agent/test/sku-prompt-budget.test.ts`
  的 PINNED 值未变，确认 token 预算未增加。

## Follow-up

请求体 `model` 字段后来发现必须填 chat 模型，不能填图片 catalog 的 `gpt-image-1`，否则 ChatGPT 账号
的 Codex 端点报错。改为由会话 chat 模型作 carrier，见 [Codex 出图必须带 chat 模型](../bug-fix/2026-12-02-codex-image-hosted-tool-model-field.md)（#971）。
