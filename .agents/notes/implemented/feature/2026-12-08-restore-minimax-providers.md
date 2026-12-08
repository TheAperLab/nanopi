# Agent Note: 从历史提交恢复 MiniMax provider

Status: implemented

## Problem

ISSUE #1022 要求从历史提交恢复对 minimax provider 的支持。提交 `380ac78e1` 同时删除了
ant-ling、mistral、minimax、minimax-cn 四个内置 provider，还删掉了 `mistral-conversations`
API 与 ant-ling 的 thinking 变体。只回滚整个提交会连带复活另外两个厂商和已废弃的 API，
不符合本次范围。

## Decision

只恢复 `minimax` 与 `minimax-cn`：

- 复用历史提交里的两个 provider 工厂：`packages/ai/src/providers/minimax.ts` 与
  `minimax-cn.ts`。两者走 `anthropic-messages` API，base URL 分别是
  `https://api.minimax.io/anthropic` 和 `https://api.minimaxi.com/anthropic`，
  凭据用 `MINIMAX_API_KEY` / `MINIMAX_CN_API_KEY`。
- 在 `packages/ai/scripts/generate-models.ts` 中恢复 models.dev 的 `minimax` / `minimax-cn`
  目录处理，以及只保留 `MiniMax-M2.7`、`MiniMax-M2.7-highspeed`、`MiniMax-M3` 的过滤。
  生成的分片和 `models.generated.ts` 是 gitignored 构建产物，不入提交。
- 恢复 `KnownProvider` 条目、API key 映射、`builtinProviders()` 注册、
  `defaultModelPerProvider` 默认值、`buildconfig.json` 的 `all` / `presets` provider 集合、
  `--help` 环境变量表、provider 文档和 CHANGELOG。
- 不恢复 `mistral` / `ant-ling` 的 provider、API、thinking 变体或 smoke 脚本检查项。

## Alternatives considered

**回滚 `380ac78e1`。** 拒绝：它会连带复活 ant-ling、mistral 和两个厂商不需要的
`mistral-conversations` API，扩大本次恢复范围。

**只加回 `models.json` 自定义 provider 配置。** 拒绝：用户要的是内置 provider 支持；
自定义接入在删除提交之后仍然存在，无法满足 `KnownProvider`、默认模型和环境变量发现。

## Consequences

- `minimax` / `minimax-cn` 重新出现在内置 provider 列表，`/model` 可再次选择，
  默认模型是 `MiniMax-M2.7`。
- 模型目录重新生成后各包含 `MiniMax-M2.7`、`MiniMax-M2.7-highspeed`、`MiniMax-M3` 三个条目。
- `pnpm run check` 与 `node ./test.mjs` 通过。
