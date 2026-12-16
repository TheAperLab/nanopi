# Agent Note: 单文件产物内嵌压缩的 o200k BPE 表

Status: implemented

## Problem

[原生 token 计数](../../implemented/feature/2026-11-16-native-token-counting.md) 引入的
`gpt-tokenizer/encoding/o200k_base` 是 top-level 静态 import。上游把 BPE 表作为 2.43 MiB 的
JS 数组（199,998 条）随包发布，esbuild 原样打进产物，占 full 单文件 13.3 MiB 里最大的单块
（2.61 MiB，约 20%）。Issue #1059 的 full bundle 归因确认它是唯一还能显著瘦身的大项；
sidecars 那块内嵌是 #840 的明确决定，不在本次范围。

约束是冷启动 CPU 不超过 200 ms。原生计数那篇笔记记的加载约 125 ms 是「原始表直接加载」的
口径：静态 import 在模块初始化时就解析 2.43 MiB JS 并构造 200k 项的 rank map，`--version`
这类不数 token 的命令也要付这笔钱。

## Decision

只在单文件构建里，把 `gpt-tokenizer/encoding/o200k_base` 这个唯一的运行时 import 通过 esbuild
`onResolve` 插件重定向到一个生成的 shim（`scripts/o200k-compressed.mjs`）。npm bundle 与源码
测试仍走上游原模块，不受影响。

- 构建时读取 gpt-tokenizer 自带的 BPE ranks 数组，`JSON.stringify` 后用 brotli(q11) 压缩、
  base64 编码，作为字符串字面量内嵌进 shim。0.98 MiB 的表替换掉 2.43 MiB 的原文。
- shim 在**首次 `countTokens` 调用**时才解压并 `GptEncoding.getEncodingApi("o200k_base", ...)`
  构造 API，之后复用。解码走 gpt-tokenizer 自己的 `GptEncoding` 核心，special-token 处理与
  上游模块逐路径一致，不改 `text.ts` 的 `COUNT_OPTIONS` 语义。
- 选 brotli 而不是 gzip：同样的 ranks，gzip(9)+base64 是 1.27 MiB，仍在 1 MiB 以上；
  brotli(q11)+base64 是 0.98 MiB，才是真正落到 1 MiB 内的那一档。两者解码耗时接近
  （本机 86–90 ms 量级），体积是分水岭。

## 验证数据（本机，full flavor，同一棵工作树）

- full 单文件产物：13,912,047 B → 12,196,417 B，减少 1,715,630 B（1.64 MiB）。
- o200k 表本身：2.43 MiB 原文 → 0.98 MiB base64 负载（brotli q11，1,024,648 字符）。
- 解码 + 构造 API：中位 86.5 ms（9 次，75–112 ms），远低于 200 ms 预算。
- `node <bundle> --version` 冷启动：中位 745 ms → 575 ms。因为 shim 把解码推迟到首次计数，
  不数 token 的启动路径不再付这笔钱，反而比改前更快。
- 首计数路径（独立 bundle 实测）：2/5/9/13/20 五个样本与上游 `countTokens` 逐一相等，
  含 `<|endoftext|>`、`<|im_start|>` 特殊 token 串与 CJK。

## Alternatives considered

- **gzip+base64，沿用 assets/sidecars 的现成做法**。最强理由：仓库已有 gzip+base64 内嵌的
  成熟路径，运行时 `gunzipSync` 无需新代码。否决：gzip(9) 对这份表的 base64 结果是 1.27 MiB，
  达不到「1 MiB 内」；brotli 同价（解码耗时相当）却更小，node:zlib 自带，没有新依赖。
- **导出为二进制长度前缀格式**（`kind + varint + payload`，UTF-8 字符串 + 原始字节数组）。
  最强理由：绕开 JSON 的引号与转义开销，反序列化实测 47 ms，比 JSON.parse 快。否决：压缩后
  二进制 1.09 MiB、base64 1.39 MiB，反而比 JSON+brotli 大；而且需要自己维护编解码与回填
  `bytePairStringRankEncoder` 之外的细节，收益为负。
- **运行时按模型加载 / wasm 原生分词器**。最强理由：按模型家族选编码更准。否决：
  [原生计数那篇](../../implemented/feature/2026-11-16-native-token-counting.md) 已评估并否决，
  它绑着 nanopi 没有的 Rust 构建链、catalog tokenizer family 与 snapcompact。本次只动表的
  存储形式，不重新开这条线。
- **退回按需下载表 / sidecars**。最强理由：产物更小。否决：单文件产物零运行时依赖，
  下载链路已被 11-27 的内嵌决定移除；重新引入等于撤回那次决定。

## Consequences

- full 单文件产物减 1.64 MiB；o200k 表从产物里最大的单块降到约 0.98 MiB。npm bundle 与
  源码测试不内嵌压缩表，路径与大小不变。
- 首次 `countTokens` 多一次 brotli 解压 + 200k 项 rank map 构造（本机 86 ms 量级），
  但只在真正数 token 时才付；`--version` 等命令反而更快。预算上限 200 ms，实测留有余量。
- `scripts/o200k-compressed.mjs` 读取的是 gpt-tokenizer 包内 `esm/bpeRanks/o200k_base.js`
  的路径（`require.resolve("gpt-tokenizer/package.json")` 定位包目录）。上游若改这个布局，
  构建会显式失败而不是静默产出错误的表；升级 gpt-tokenizer 时需复核该路径和 rank 条数。
- 新增 `scripts/o200k-compressed.test.mjs` 测试重定向与 shim 生成；token 计数正确性仍由
  `packages/ai/test/text.test.ts` 与 `packages/ai/test/context-estimate.test.ts` 覆盖，
  单文件产物用「两个 bundle 逐一比对 countTokens」的临时脚本验证（不入库）。

## Verification

- `pnpm run check`：全绿（含 entry-graph 预算、typecheck、biome、note 校验）。
- `node --import ./ts-import.mjs --test scripts/o200k-compressed.test.mjs`：通过。
- `cd packages/ai && pnpm exec vitest --run test/text.test.ts test/context-estimate.test.ts`：11 通过。
