# Agent Note: agent 级重试读取服务端 retry-after

Status: implemented

## Problem

agent 级重试只看 `baseDelayMs * 2^(attempt-1)`：默认的 15s / 30s / 60s 退避从不读服务端
在限流响应里要求的等待时间。#574 见过一次 429 带 `retry_policy.retry_after: 30`（要求等 30 秒），
第一次重试却在 15 秒就发出，继续撞在同一堵限流墙上。

服务端提示此前只在 provider 级重试里被读取（`retry-after` / `retry-after-ms` 头），
但 provider 级默认 `maxRetries: 0`，绝大多数请求根本走不到。provider 级的等待结果也不会传给
agent 级：一次 429 最终成为 `AssistantMessage.errorMessage` 里的自由文本，agent 级无法结构化地
知道服务端让它等多久。上次调整默认退避的笔记
[agent 级重试默认退避改成 15s/30s/60s](2026-11-07-agent-retry-backoff-default.md) 把这条留作
「改类型面、单独设计」，本笔记落地该设计。

## Decision

`AssistantMessage` 新增可选 `retryAfterMs`：毫秒数，只在失败轮次出现，由 adapter 从限流响应的
HTTP 头填入。agent 级退避在算完指数值后取 `max(指数退避, retryAfterMs)`，再受原有
`maxAgentDelayMs`（默认 60s）封顶。

`retryDelayMs(policy, attempt, retryAfterMs?)` 是唯一计算点，接受可选第三个参数；调用方
`retryAssistantCall`（包内）和 `AgentSession._prepareRetry`（coding-agent）各自把失败消息的
`retryAfterMs` 传进去。第三参数缺省、NaN、Infinity 或负数时按无提示处理，不改变既有行为。
短于指数退避的提示不会缩短等待；长于 cap 的提示被截断，agent 不会为一次请求等超过 60 秒。

Codex adapter（`openai-codex-responses.ts`）目前是唯一填充方：SSE 的非 2xx 响应经
`getRetryAfterDelayMs` 解析后，在最终失败轮次写入 `output.retryAfterMs`。每次开始新的 provider
尝试时清除上一响应的提示。例如 429 的提示已经等完，下一次 503 未给提示，agent 就采用自己的
指数退避。收到超过 provider 等待上限的提示时，provider 会立即退出，把未消费的提示交给 agent。WebSocket 路径的
`CodexApiError` 也可能携带 `payload`，本次不从 payload 里猜 `retry_after` 字段，避免在多种
服务端格式间误判。

## Alternatives considered

- **正则解析 `errorMessage` 里的 `retry_after: 30`**：#574 讨论提过，上篇笔记明确否掉。
  429 body 由各 provider / 网关自由拼装，正则抓错会把等待算成任意数字；结构化字段让 adapter
  在拿到原始响应时就决定提示值，agent 只消费整数毫秒。
- **打开 provider 级重试的默认 `maxRetries`，让它去读 `retry-after`**：provider 级重试挡在
  agent 的 quota / usage-limit 处理之前，默认必须保持 0；直接打开会把之前专门规避的坑踩回来。
- **把 `retryAfterMs` 存进 `errorMessage` 旁的自由文本约定**：agent 仍需解析，问题与正则方案相同；
  公开类型字段让下游（SDK、其它宿主）能类型安全地读取。
- **让每条 adapter 都填 `retryAfterMs`**：本次只接 Codex SSE 这一条已知路径，其它 provider
  的 429 仍靠原退避。逐条适配是后续工作，不在本次范围。

## Consequences

- 一次带 `retryAfterMs` 的失败轮次，agent 至少等到服务端要求的时间才重试；之前会在 15 秒就重试。
- `retryAfterMs` 是公开类型上的可选字段，旧消息没有该字段时行为不变；序列化进 session 后
  多一个数字字段，老 session 仍可读。
- 服务端要求超过 60 秒时，agent 只等 cap 指定的 60 秒，而非服务端原值：这是有意保留的等待上限，
  防止单个限流响应让 agent 长时间挂起。需要更长等待时应调 `maxAgentDelayMs`。
- `retryAfterMs` 的数值只在失败轮次有意义；成功或 aborted 轮次即使存在也忽略。
- 验证：`packages/ai/test/retry.test.ts` 用显式 hint 断言 `max(hint, 退避)`、cap 与非法值；
  `packages/ai/test/openai-codex-stream.test.ts` 断言 429 + `retry-after-ms` 写入失败消息；
  `packages/ai/test/openai-codex-http-continuation.test.ts` 断言一次已等待的 429 后只传递最终 503 的提示；
  `packages/coding-agent/test/agent-session-retry.test.ts` 断言 agent 级 `auto_retry_start.delayMs`
  取 hint 而非更短的退避。
