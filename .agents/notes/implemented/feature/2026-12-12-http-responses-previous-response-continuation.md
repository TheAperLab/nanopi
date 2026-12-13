# Agent Note: HTTP Responses 增量上下文续接（作用域校验 + previous_response_id）

Status: implemented

Related: [检查点续接提案（被否）](../../rejected/feature/2026-10-20-checkpointed-responses-continuation.md)、[请求级缓存诊断](2026-12-07-request-cache-diagnostics.md)

## Problem

Responses 适配器每轮都把完整历史当 `input` 重发。Codex 的 WebSocket 线已有连接作用域内的
`previous_response_id` 增量续接，但状态只活在内存里，断连、5 分钟 idle、进程重启后必然退回全量；
HTTP 的三条线（openai-responses / azure-openai-responses / openai-codex-responses 的 SSE）完全没有。

被否的四步方案里，第 3、4 步（落盘检查点、`store: true` 开关）的收益面太窄；这里只落地第 1、2 步：
作用域校验与失效信号，加上 HTTP 的 `previous_response_id`，不动 session 格式与落盘契约。

## Decision

`packages/ai/src/api/http-responses-continuation.ts` 仅给显式提供 `sessionId` 且启用缓存的请求
准备进程内续接状态。每个会话最多持有当前窗口的一份完整请求基线。进入新窗口时立即释放旧基线，
旧窗口里尚未完成的请求也无法重新写入。会话销毁时由 `registerSessionResourceCleanup` 释放状态。

检查点还匹配 API、实际请求 URL、模型和认证头的指纹。OpenAI 与 Azure 从 SDK 构造的小请求中读取最终
请求头和 URL，Codex SSE 使用自己构造的发送头。这个步骤在本地构建请求，序列化范围只含模型字段。
Cloudflare Gateway 轮换 `cf-aig-authorization` 会改变指纹，下一轮随即全量发送。状态只存认证头的
`shortHash`。

续接判定要求除 `input` 外整个 body 一致，且当前 `input` 以「上次完整 input + 上次响应输出」为前缀。
Codex 的 `client_metadata` 是例外：它每轮带 `turn_id`、`turn_started_at_unix_ms` 和
`x-codex-turn-metadata`，放进判定基线会让同一窗口内的下一轮永远无法命中。续接状态只存去掉
`client_metadata` 的 body，实际发送仍带原 metadata；WebSocket 线早就把这个字段排除在比较外，
HTTP 线跟它保持一致。window id 仍在 scope 内，所以压缩切窗不能借旧 response id 续接。
响应输出用「带/不带该 assistant 消息各转换一次 transcript 再取差集」得到，保证位置派生的消息 id
（`msg_pi_<n>`）和工具项与下一轮全量重放逐字节相同。`configurationUpdateEffort` 开启时
`convertResponsesMessages` 会在两次转换末尾各追加一个 `configuration_update` 标记项：存检查点和做前缀比对前
都要剥掉这个末尾标记，否则差集会丢掉 assistant 第一个 item、多带一个标记，前缀比对必然失败。assistant 自己
产出的 `configuration_update`（带的 `providerThinkingLevel`）仍算响应输出，只有回放专用的末尾标记要剥离。
前缀不匹配就全量重发，不猜。

三条 HTTP 线在拿到成功响应后按 `response.id` 存检查点；下一轮命中则带 `previous_response_id` 只发新增尾部。
服务端回 400/404 的 `previous_response_not_found` 时，清检查点并用完整 input 重试一次。此后同一会话
对该 API、URL、模型和凭据暂停续接五分钟。暂停跨窗口生效，期间的全量请求只发送完整历史。这样一个
始终丢弃 `store: false` 响应的端点每次进入暂停期只付出一次失败往返，临时丢失状态的端点也有恢复机会。
Codex SSE 的全量回退消耗一次请求预算，预算耗尽时仍保留一次额外尝试以完成回退。
全量请求基线在进入续接判定前先剥掉 `previous_response_id`
（`withoutPreviousResponseId`），所以 `onPayload` 或调用方即使带来上一轮的 id，404 回退也不会把失效 id
再发一次。Codex 的 WebSocket 线仍用原来的连接作用域续接，这条 HTTP 路径只在 `transport: sse` 上启用，
两者不混用。

`store` 保持 `false`，不新增开关：Codex 端点明确拒 `store: true`，其它线的服务端存储属于隐私语义变更。

## Alternatives considered

- 落地完整四步方案（含检查点落盘与 `store: true`）。收益只覆盖订阅登录 + 长会话 + 跨重连/重启这个交叉口，
  而要新增 session entry 类型、落盘契约与隐私开关。本改动刻意停在第 2 步，把落盘与 `store` 的决定留给原提案。
- 只做作用域校验、不做 HTTP 续接（原提案里"内存两道作用域已挡住串号"的论点）。它对落盘场景成立，
  但 HTTP 线每轮重发完整历史是真实开销；这里的作用域校验是启用续接的前提，而非多余的防御。
- 用上一轮响应对象直接构造 `input`。 assistant 消息的 id、tool item 形态依赖转换上下文，单看响应对象无法复现
  下一轮全量重放的字节。对两次转换取差集才能避免 `previous_response_id` 配上错位前缀导致 400。
- 按长度取尾部差集（`withItems.slice(withoutItems.length)`）而不处理末尾标记。评审复现指出 effort 模型两次
  转换各带一个 `configuration_update`，长度切片会错位；只在比对时剔除也不够，存进检查点的 `responseItems`
  本身也会带错标记。提取与比对都用同一个 `withoutTrailingConfigurationUpdate` 才对齐。
- 404 直接失败。 `store: false` 时响应随时可能被服务端回收，直接失败会把可自愈的续接变成用户可见错误。
  一次全量重试的代价远小于失败。
- 维护无状态端点名单。名单可以省去首次失败往返，但代理配置和数据保留策略可按账号改变。根据
  实际的缺失响应退避，可以让同一 URL 下的不同凭据独立工作。
- 回退时保留 `fullParams` 原样（含 `previous_response_id`）。评审复现指出 `onPayload` 能把上一轮 id
  带进基线，回退请求会重复失效 id；这等于没回退。基线只描述一条独立请求，因此必须在进入判定前剥离。
- Codex SSE 回退后执行 `attempt--` 恢复完整重试预算。评审指出一次性标记只阻止再次回退，却挡不住后续 retry
  继续全量重发；持续错误时单个 turn 会成倍放大请求。回退本身就是一次正常请求，应消耗预算。
- 直接删掉 `attempt--` 后 `continue`。默认 `maxRetries` 为 0，循环随即结束，全量回退永远不会发出；
  原有用例会失败。因此只在预算已耗尽时留一个一次性额外尝试，既不丢回退，也不重开预算。

## Consequences

- 命中续接时请求 `input` 只有新增尾部，长会话不再每轮重发完整历史；未命中、换作用域、服务端丢响应都退回全量，行为正确。
- 每个会话只保留最近写入的一份基线。交替使用两个模型的会话可能更常全量发送，保留的完整请求体
  数量固定为一份，压缩后的旧工具输出与图片可以随窗口释放。
- 状态进程内：重连、idle 超时、重启后第一轮仍全量重发。这是已知边界，不是缺陷；要跨重启续接需重新评估落盘提案。
- 成功拿到 `response.id` 且续接可用时写入检查点。普通失败可留下原检查点，下一轮前缀一致时仍可命中。
- 三条线各自的集成测试覆盖增量、作用域失效与 404 全量回退；Codex WebSocket 续接的既有断言保持不变。

## Testing

- `packages/ai/test/http-responses-continuation.test.ts` 验证作用域、前缀匹配、404/400 识别、窗口淘汰、
  旧窗口延迟写入和五分钟退避到期。
- `packages/ai/test/openai-responses-continuation.test.ts` 捕获更换 Gateway 认证头、会话 ID 缺省时关闭缓存
  和缺失响应后的实际请求体。
- `packages/ai/test/openai-responses-continuation.test.ts`、`packages/ai/test/azure-openai-responses-continuation.test.ts`、
  `packages/ai/test/openai-codex-http-continuation.test.ts` 验证增量发送、window 变化失效与服务端丢响应的全量回退；
  Codex SSE 用例用 `nanopi.requestIdentity` metadata 覆盖真实 agent 每轮换 turn id / startedAt 的路径；
  另有一例用 `maxRetries: 2` 断言全量回退后只再消耗一次重试预算；默认 0 次预算时的回退由既有用例覆盖。
  另有一例用 `github-copilot` `gpt-6-sol` + `reasoningEffort` 覆盖 `configuration_update` 开启时的增量续接：
  断言续接请求只带新 user turn 和新的末尾 effort 标记，且命中 `previous_response_id`。
