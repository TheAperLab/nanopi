# Agent Note: 缓存统计区分未上报与零命中

Status: implemented

Related: [`/status` 显示跨会话累计用量](../feature/2026-11-11-status-cross-session-usage-totals.md)

## Problem

未上报缓存拆分的响应和明确上报零命中的响应都可能落成 `cacheRead: 0, cacheWrite: 0`。只看这两个计数，`/status` 既不能识别零命中，也会把混合历史中的未知输入当成未命中。例如，300 个命中 token、100 个已知未命中 token 和 50 个未知 token 的命中率应是 75.0%，不是 66.7%。

## Decision

`packages/ai/src/types.ts` 的 `Usage` 用可选的 `cacheReported` 区分明确上报和未知，用 `cacheUnknown` 记录未知的输入 token 数。适配器在给缺失计数补零之前读取这个区别；Chat 仅上报写入、Anthropic 缺失计数的规则见[部分缓存计数与代理边界](2026-12-05-report-partial-prompt-cache-usage.md#decision)。只有写入计数，没有读命中计数时，已知写入照计，剩余输入保留为未知。分类器仍按原规则对全部输入计费；只有读写都明确为零才记为已知拆分，未纳入计费桶的正数不能当作零命中。

`packages/coding-agent/src/core/usage-totals.ts` 的 `combineUsage` 先分别推断并加总未知 token，再合并用量。仅当每一笔都上报拆分时，合并结果的 `cacheReported` 才为 true；账本仍按 `cacheUnknown` 保留其中的已知部分。旧记录没有标记时，才用正数的缓存读写计数推断曾上报拆分。`Usage.cache` 由[宿主请求诊断](../feature/2026-12-07-request-cache-diagnostics.md#decision)填充，不由适配器填充，也不随多笔用量合并。

`/status`、`/session` 和 `/token-usage` 用 `cacheRead / (input + cacheRead + cacheWrite - cacheUnknown)`。分母没有已知 prompt 时不显示百分比；明确上报零读命中且分母为正时显示 `0.0%`。`/session` 在现有命令内加总未知量，不改 RPC；`/token-usage` 的跨会话统计和 `/status` 都读标准 sessions 目录，不加日期过滤。

## Alternatives considered

- 只写 `cacheReported`。单请求用一个布尔值足够简洁，但 compaction 或工具合并多笔响应后，无法区分其中多少输入属于已知部分。
- 把未知 token 从 `input` 挪到一个独立计费桶。分类互斥更容易计算，但现有价格和 prompt 总量都以 `input` 包含这部分为前提，必须改动计费和历史读取方。

## Consequences

- `cacheUnknown` 仍计入 `input`，不改变 token 总量、历史金额、会话版本或账本增量解析。
- 新记录多存两个可选字段；旧记录若只有零计数，无法恢复当时是未上报还是明确零命中，只能显示未知。

## Testing

- `packages/ai/test/openai-completions-provider-stream-event.test.ts` 和 `packages/ai/test/openai-responses-terminal-event.test.ts` 用离线响应覆盖缓存计数缺失、显式零和正数，并校验原有用量与计费。
- `packages/coding-agent/test/usage-ledger.test.ts` 用 JSONL 验证混合历史、显式零、各用量来源和增量刷新。
- `packages/coding-agent/test/usage-pricing-snapshot.test.ts` 验证合并保留未知计数和历史价格，不复制请求诊断；`packages/coding-agent/test/session-manager/file-operations.test.ts` 验证 `false`、`0` 和缺省值的往返。
- `packages/coding-agent/test/interactive-mode-session-command.test.ts` 和 `packages/coding-agent/test/pi-extensions-port.test.ts` 验证现有命令区分未上报和零命中，并保留计费用量。
