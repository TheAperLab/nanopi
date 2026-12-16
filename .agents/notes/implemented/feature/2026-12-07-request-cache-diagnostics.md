# Agent Note: 请求级缓存诊断与账本

Status: implemented

Related: [未知缓存用量](../bug-fix/2026-12-05-distinguish-unreported-prompt-cache.md)、[跨会话账本](2026-11-11-status-cross-session-usage-totals.md)、[in-context compaction 请求重放](../architecture/2026-11-27-in-context-compaction-replays-captured-request.md)

## Problem

用量拆分可以区分漏报与零命中，但不能解释缓存为什么失效。仅用前一轮的 prompt 大小计算重计费，会把切模型、整理上下文和上游漏报一并算成客户端浪费；拿当前目录价重算也会改写历史金额。

## Decision

Agent 在 context transform、工具声明投影和归一化之后观察请求，在 `message_end` 前把诊断加进该响应的 `Usage.cache`。默认 SDK 路径由 `ModelRuntime.streamSimple` 在鉴权准备完成时报告有效模型和缓存策略；显式 retention 优先于合并后的 provider env。诊断不接收这一步解析得到的 key、headers 或 env，也不另查一次鉴权。自定义流不报告准备结果时，使用循环的归一化请求和发起时间。

`packages/coding-agent/src/core/cache-probe.ts` 对 system、实际声明顺序的工具及消息内容做 SHA-256。对支持行中更新的适配器，已经发送的首段保持不变，追加的 system 和工具更新留在消息指纹里。按对象引用复用消息摘要，滚动链只重哈希变化后的部分。`transformContext` 和 `convertToLlm` 须替换修改过的消息对象，不能原地改写内容或其工具声明。JSONL 不写 prompt 原文或整条链；NanoPi 转发完整 transcript 时也不发宿主诊断。

主请求只与活动分支上同来源的上一笔比较。摘要和缓存预热分别采集，不充当主请求的前一笔；预热同样用鉴权后的 scope，匹配的预热能刷新该前缀的空闲时间。合并摘要的用量仍只计一次，每笔摘要的诊断另存于 `details.cacheAttempts`。整理和分支摘要重置比较边界；显式编辑和回退标记为预期变化。`deferred` 不能成为比较基线，不能消耗一次回退标记。

`packages/coding-agent/src/core/cache-stats.ts` 用落盘的上一笔 entry ID 回算：只有两笔拆分完整、模型和策略相同、已有缓存活动且消息前缀有重叠时，才为非预期 system、tools 或 body 变化估算重计费。估算以此前上报的缓存读写 token 为上限；改写从未缓存的尾部不算丢失复用。冷启动、自然过期、provider 未归因和旧记录都不计客户端浪费。读价取实际 cache-read 成本或请求级价格快照，付费价取实际 input/write 成本（包含长时写入溢价）；缺历史读价则标为金额不可用。旧的 `computeCacheWaste` 仍提供原来的启发式估计，不作为归因统计。

`/session` 显示原因、热命中率（排除冷启动的主请求）、估算浪费与摘要成本。统计索引在会话内复用，在会话失效时释放其条目引用。`/status` 保留累计用量，按用量条目发生的本地月份汇总当月浪费与原因，继续使用文件 size/mtime 增量重读。缓存 miss 提示默认关闭，开启也只提示达到既有阈值的非预期、客户端可控损失。

## Alternatives considered

- 对最终 HTTP/WS payload 整体取哈希。更接近线上字节，但会把随机路由元数据、鉴权与请求内容混在一个不可解释的变化里，也不能按消息引用增量计算。宿主边界保留可解释的三个指纹，对不可见的适配器转换不做保证。
- 探测前单独解析鉴权。无需改分发接口，但两次鉴权可能得到不同的路由和策略，也会重复运行凭据解析。分发路径只报告实际采用的设置。
- 读 JSONL 时根据相邻记录推断上一笔。省一个 ID，但分支、摘要和预热在文件里交错，相邻记录未必是对照请求。采集时记录准确的比较对象，重放时只读取同文件里已经出现的记录。
- 把此前整个已知 prompt 视为可复用。在隐式写入的 provider 上可能覆盖更多损失，但两笔都完整命中同一缓存前缀时，它仍把从未缓存的尾部当成损失。新估算只用观察到的读写量；不改变旧启发式。
- 零命中时否决 in-context 摘要并重试。能避开不匹配的重复请求，但第一次已可能计费，零读命中也不证明指纹变化。成功摘要仍保留，仅在 outcome 标记 `prefix_mismatch` 这个观察。

## Consequences

- 指纹反映宿主请求形状，不等于 provider 缓存键；存在 payload 改写钩子、换线或无复用证据时不估算客户端浪费。已归因金额是历史费率下的估计，不能用来替代实际账单。
- 进程内复用消息摘要仍要遍历消息引用。重开会话可由上一笔 body 长度和哈希验证追加；没有旧链时，定位不到第一条变化消息也不会猜。旧 JSONL 不改写，格式版本不变。
- 长工具循环的 CI 门禁验证 faux provider 的真实前缀复用，不把模拟的命中率当作线上指标。

## Testing

- `packages/coding-agent/test/cache-probe.test.ts` 验证顺序、替换消息后的指纹失效、追加千条消息后的增量哈希和归因优先级。
- `packages/coding-agent/test/suite/cache-telemetry.test.ts` 验证鉴权后缓存策略与显式覆盖、JSONL 往返、延迟响应后的回退标记、compaction 重置和 40 次工具调用尾段命中率不低于 90%。
- `packages/coding-agent/test/cache-diagnostics-stats.test.ts` 和 `packages/coding-agent/test/usage-ledger.test.ts` 验证分支、未知拆分、缓存复用上限、历史价格、月份和增量账本。
- `packages/coding-agent/test/suite/agent-session-in-context-compaction.test.ts` 验证重放前缀、payload 改写、零读和独立尝试；`packages/ai/test/nanopi-messages.test.ts` 验证请求不携带宿主诊断。
- `packages/coding-agent/test/cache-warmer.test.ts` 验证预热诊断使用鉴权后的 scope；`packages/coding-agent/test/interactive-mode-session-command.test.ts` 验证会话内复用统计索引，会话失效后即使未完成重绑定也释放索引。
