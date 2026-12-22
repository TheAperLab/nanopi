# Agent Note: 模糊搜索按起始串对齐，型号词+版本号排对模型

Status: implemented

Ref: SekaiMoeAOSPDev/nanopi#1171

## Problem

`/model` 搜索里 `opus55`、`55opus`、`opus5` 把 Claude Sonnet 5.5 排在 Claude Opus 5.5 前面。搜索文本形如 `anthropic anthropic/claude-opus-5-5 ...`，从头贪心对齐会先从 `anthropic` 取 `o`/`p`、从 `claude` 取 `u`，Opus 反而比 Sonnet 得分差。

`55opus` 还有一个独立原因：本地 swapped query 只在主查询完全不匹配时才尝试，而长文本里主查询几乎总能匹配到，swapped 路径永远走不到。

上游 `b60ee7a4` 修了这个排序，`f2fd9fe4` 随后把它的两轮重试简化为一轮。本地 `fuzzy.ts` 还没有 `b60ee7a4` 的中间态，不能直接 cherry-pick `f2fd9fe4`（pre-image 不匹配）。

## Decision

一次性落地上游 v1.11.0 的 `fuzzy.ts` 最终形态，跳过 `b60ee7a4` 中间态：

- `scorePositions()` / `alignFrom()` 拆成两个 helper，打分与对齐分离。
- 单轮 anchor 对齐：anchor 是查询开头的连续 2+ 字母或 2+ 数字（`opus`、`55`），否则用整个查询。从 anchor 在文本中的每处出现做贪心对齐，取最好分数，不再分「起始串重试」和「连续出现重试」两轮——每段连续出现必然以 anchor 开头，已被这一轮覆盖。
- swapped query（`55opus` ↔ `opus55`）改为始终尝试，加 5 分后更优才采用；正则从 named groups 改成简单捕获组，行为不变。
- 不带 `getPenalty`：那是其他提交引入的 hook，本地无调用方，加入只是死参数。

## Alternatives considered

- **先手工移植 `b60ee7a4`，再应用 `f2fd9fe4`**：两次改动、历史清晰，但要维护一个只存在一版的中间态，且最终代码相同。直接落最终形态少一次返工。
- **cherry-pick `f2fd9fe4`**：它的 pre-image 是 `b60ee7a4` 之后的代码，本地没有对应中间态，补丁无法应用。
- **带入 `getPenalty`**：上游 `fuzzyFilter` 的签名一部分，但本地没有 provider 产生需要降级的重复条目，加入是无消费者的投机 hook。

## Consequences

- `opus55`、`55opus`、`opus5` 现在把 Claude Opus 5.5 排在 Sonnet 5.5 前；`codex52`、`52codex`、`opus46` 等查询排序不变。
- 分数口径与上游一致，anchor 对齐只是取更优分数，不改变原有匹配语义。
- 回归测试 `packages/tui/test/fuzzy.test.ts` 增加两条上游用例：型号词+版本号对齐、swapped query 始终取优。

## Testing

- `packages/tui/test/fuzzy.test.ts`：16 条用例全通过，含两条新增回归用例。
- `pnpm run check` 全通过。
