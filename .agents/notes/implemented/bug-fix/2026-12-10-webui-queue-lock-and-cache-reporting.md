# Agent Note: 修 WebUI 出队锁空档与缓存零读误判

Status: implemented

Related: [P1 排队消息、批次 steering 与无界面问答](2026-12-09-p1-queue-steering-and-headless-ask.md)、[缓存统计区分未上报与零命中](2026-12-05-distinguish-unreported-prompt-cache.md)、[请求级缓存诊断](../feature/2026-12-07-request-cache-diagnostics.md)

## Problem

两个已勾选的行为在离线复现里仍能出错。

`beginTurn` 的统一 `finish()` 释放会话锁后调用 `releaseQueuedTurn()`，但该函数先 `await runtimeFor()` 和 `applyTurnSettings()`，才由 `startTurnOn()` 写入 `runningTurns`。假模型下，同会话的新 `/chat` 会在这个空档抢先启动，排队消息随后以 `Agent is already processing` 失败，既不落盘也不重新入队。

in-context compaction 把 `cacheReported=true && cacheUnknown=0 && cacheRead=0` 当作明确零读。Anthropic 兼容代理可以只报写入、不报读计数，此时 `input_tokens=0` 而读计数缺失，前缀即使匹配也会被标 `prefix_mismatch`；摘要本身成功，误报只影响诊断。

长会话 40 次工具循环测试显式关闭了自动压缩，无法发现压缩开启后误判或错误重试。

## Decision

`releaseQueuedTurn(sessionId?)` 在第一个 await 之前用 `claimTurn()` 写入 `runningTurns`，新 `/chat` 看到的始终是 busy。随后 `startTurnFor()` 加载 runtime、应用模型设置，并复用已认领的 holder 启动 `beginTurn()`，不再二次占锁。`runtimeFor` 失败或 `applyTurnSettings` 抛错时删除 holder，避免会话被悬挂锁卡住。每个 turn 的 `finish()` 只触发**本 session** 的后续出队（`releaseQueuedTurn(key)`），递归也固定在同一 session；别的 session 的 queued 条目不在这条链里。`startTurnFor()` 在 `runtimeFor()` 解析后改用 `target.session.sessionId` 作为唯一 key：认领 holder、二次校验、写 `runningTurnObjects`、以及 `onFinish` 的 `releaseQueuedTurn` 都用它，与 `startTurnOn` 的正常路径一致。若传入的是短 id 或别名，`runtimeFor` 会解析成完整 id；继续用原 id 出队会让按完整 id 保存的下一条永远不被拉起，队列卡死。`startTurnFor()` 在**每个** await 之后都校验 `runningTurns` 中仍是认领时的同一个 `turn_id`：先紧跟 `await runtimeFor()` 校验，再在 `await applyTurnSettings()` 后校验。身份不符时直接 `return`，不删除当前 holder（锁已属于新 turn 或已被 stop 释放），不调用 `beginTurn()`，也不写 `runningTurnObjects`，避免留下 `/chat/active` 看不到、`/chat/stop` 停不掉的孤儿 turn。`!target` 分支只在身份仍属于自己的前提下释放锁：`runtimeFor()` 返回空之前 holder 可能已被替换，若校验挪到 `!target` 分支内部才做，会用 `claimedTurnId` 匹配到同名的新 holder 并把它的锁删掉；把校验提前到分支之前即可让「释放自己的锁」无需再判断身份。

`hasKnownZeroCacheRead()` 把「明确零读」的规则收在一处：`cacheReported` 为真、显式 `cacheUnknown === 0`、且 `cacheRead` 为 0。不能用 `cacheUnknownTokens() === 0`：它把「已上报拆分但省略 `cacheUnknown`」的写入型代理回退成 0，正是要排除的误判。压缩逻辑只用它标记 `prefix_mismatch`；仅上报写入的响应不会被误判。

缓存守卫同时跑自动压缩关闭和开启两档；开启档把模型声明为支持 in-context compaction。新增一条小窗口用例，让同一循环真的触发阈值压缩，避免「开启档」只是名义上的参数变化。

## Alternatives considered

- **把 `applyTurnSettings()` 移到 `/chat` 入队时执行。** 排队时会话可能还没有 runtime，且模型切换会写入共享默认；延迟到真正出队才能保持和即时 turn 一致的语义。
- **在 `startTurnOn()` 里再次 `runningTurns.set()`。** 那会覆盖出队到启动之间已经登记的信息；现在 `startTurnFor()` 直接复用 `runningTurns` 里的 holder，锁的 identity 从认领到启动保持不变。
- **把 holder 校验只放在 `!target` 分支内（旧写法）。** 那样 `runtimeFor()` 的空返回路径会用 `claimedTurnId` 去匹配当前 holder；若加载窗口里 stop 释放了旧 holder、新 `/chat` 又以同一 `request_id` 占锁，就会删掉新 turn 的锁，`/chat/active` 立即看不到它。现在把身份校验提前到分支之前，身份不符直接返回，`!target` 只释放确定属于自己的锁。
- **`startTurnFor` 全程用传入的 `sessionId`（旧写法）。** `runtimeFor` 能把短 id/别名解析到 `target.session.sessionId`，而 `beginTurn.finish()` 按后者释放锁；两者不一致时 `onFinish` 用短 id 出队，按完整 id 入队的下一条永远不被拉起。现在解析后就把认领重挂到 canonical id，出队链与 `startTurnOn` 用同一个 key。
- **重挂 canonical id 时直接覆盖已有 holder。** 别名 lookup 期间若某个 turn 以 canonical id 占了锁，覆盖会让同一 transcript 同时跑两个 turn。现在先把别名条目退回 `chatQueue`（按 canonical id），由那个 turn 结束时拉起，不丢消息也不并发。
- **holder 消失时仍启动 turn。** 那样 `beginTurn()` 会用旧 holder 的 turnId 写 `runningTurnObjects`，但锁已被新 turn 或 stop 拿走，结果是一个不受 `/chat/active` 观察和 `/chat/stop` 控制的孤儿 turn；现在校验失败即放弃启动。
- **`finish()` 递归时全局 `findIndex()` 找下一条可跑的 queued 条目。** 注释说别的 session 不能被本 session 的 turn 挡住，但全局找会反过来：A 的 turn 结束时递归启动 B 的 queued 条目，即使 B 此时已有 turn 在跑。现在按 sessionId 过滤，找不到就返回。
- **在 `compactInContext()` 内联判断零读。** 判定规则还需给其它调用方复用，放进 `usage-totals.ts` 后才能和缓存统计共享同一口径。
- **只把长会话测试参数改成 `compaction.enabled=true`。** 若 faux 模型不被声明为支持 in-context compaction，开启档不会走到有问题的路径；小窗口用例确保自动压缩真的发生。

## Consequences

- 排队消息在被认领后到真正启动前，会以已登记 holder 出现在 `/chat/active`；新请求按 busy 入队而不是抢占。认领失败会立即释放，不影响下一次出队。holder 在加载窗口被替换或释放时不启动 turn，因此没有孤儿 turn。
- 一个 session 的 turn 结束只推进本 session 的队列；别的 session 的 queued 条目仍由其自己的 turn 结束时启动，不会被并行拉起。带短 id/别名的 queued 请求在 `runtimeFor` 解析后统一改用 canonical id，出队链不会因 key 不一致而卡死。
- 仅报写入的代理不再被 in-context compaction 误标 `prefix_mismatch`；成功的摘要不被丢弃或重试。明确零读和显式零命中仍按原规则标记。
- 缓存守卫多跑一遍 40 次工具循环，CI 时间增加约一倍；换来自动压缩开启时的覆盖。

## Testing

- `packages/coding-agent/test/webui-session-lock.test.ts`：在 `applyTurnSettings` 中插入可控延迟，验证排队消息已认领时同会话新请求按 busy 入队，且最终转录按排队顺序落盘；另验证 holder 在加载窗口被 stop 释放时不产生孤儿 turn；session 限定的出队链由代码保证并靠这两条用例覆盖的认领/释放时序守住。canonical id 一致性由 `startTurnFor` 内的 key 重挂保证；当前 `/chat` 入队时已用 `target.session.sessionId`，短 id 只在 `runtimeFor` 查找阶段出现，黑盒 API 难以构造出队 key 分歧，故未加独立用例。
- `packages/coding-agent/test/cache-diagnostics-stats.test.ts`：覆盖明确零读、仅写入的未知拆分、未上报和正读四种 `Usage` 组合。
- `packages/coding-agent/test/suite/agent-session-in-context-compaction.test.ts`：四类代理响应只给明确零读标记 `prefix_mismatch`，包括省略 `cacheUnknown` 的写入型代理；成功摘要全部保留。
- `packages/coding-agent/test/suite/cache-telemetry.test.ts`：40 次工具循环在自动压缩关闭和开启下都保持尾部命中率与前缀稳定；小窗口用例触发真实阈值压缩，验证守卫不会因参数空转而失效。
