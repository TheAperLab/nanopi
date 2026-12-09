# Agent Note: 空白归一不做上下文压缩手段

Status: rejected — 安全子集（行尾空白 + 折叠空行）在真实语料上只省 0.000%–0.235% token，有收益的变换会打断 `edit` 并改变 YAML / Python / diff 语义。

## Problem

上下文压缩是有损的：摘要由模型生成，它丢掉的细节不再回到请求里，只能按引用取回（[压缩引用](../../implemented/feature/2026-11-17-recallable-compaction-refs.md)）。讨论「有没有无损压缩」时最容易想到的候选是空白——它看起来不携带语义。

判断这个候选需要真实 token 数：字符占比会误导，因为 o200k_base 对空白游程的计费不按字符走。

## Proposal

（被否决的原方案，保留以便对照。）

在 tool result 进入上下文之前做空白归一，分两档：

- 安全子集：去掉每行行尾空白；把连续 2 个以上空行折叠成 1 个。
- 激进子集：去掉每行行首缩进；或把全部空白游程压成单个空格。

声称语义无损，因此可以在不引入 recall 机制的前提下省上下文。

## 现状：适配层里的空白处理不是压缩

`packages/ai/src/api/` 已经在丢空白，动机是请求合法性，不是省 token：

- 整个 tool result 文本 `trim()` 后为空时换成占位符 `(no tool output)` 或 `(see attached image)`（`packages/ai/src/api/openai-completions.ts:1446`、`packages/ai/src/api/openai-responses-shared.ts:91`、`packages/ai/src/api/google-shared.ts:330`）。
- assistant 的纯空白 text / thinking block 直接丢弃（`packages/ai/src/api/openai-completions.ts:1330`、`:1344`；`packages/ai/src/api/google-shared.ts:278`、`:290`、`:298`）。

它已经有一个反例：Gemini 会把 `thoughtSignature` 挂在可见文本为空的 part 上，这类空白块必须原样回传，丢掉会断掉推理链、模型间歇性以 thought-only STOP 收尾。所以现有实现从一开始就不是字节无损，只是语义近似无损。

## 实测：o200k_base 的真实 token

方法：`gpt-tokenizer@4.1.2`（与 `packages/ai/package.json` 同版本），导入 `gpt-tokenizer/encoding/o200k_base` 并带 `disallowedSpecial: new Set()`，与 `packages/ai/src/utils/text.ts` 的 `COUNT_OPTIONS` 一致。语料是仓库自身文件与真实命令输出，脚本写在 `/tmp`、跑完即删。

单位成本决定了后面所有结论：

| 片段 | token | 片段 | token |
|---|---|---|---|
| `"\n"` | 1 | `"    "`（4 空格） | 1 |
| `"\n\n"` | 1 | `"\t"` | 1 |
| `"\n\n\n"` | 1 | `"\t\t\t"` | 1 |
| `"a\nb"` | 3 | `"a b"` | 2 |
| `"a\n\nb"` | 3 | `"a  b"` | 3 |

连续换行不论几条都只 1 token，缩进游程不论长度也只 1 token，段间空行完全免费。

干净语料（仓库自身内容）：

| 语料 | 规模 | 基线 token | 行尾空白 | 折叠空行 | 安全子集 | 去缩进 | 全压单空格 |
|---|---|---|---|---|---|---|---|
| 代码（637 文件） | 5,409,102 字符 | 1,347,577 | 1 | 2 | 3（0.000%） | 108,676（8.065%） | 111,029（8.239%） |
| Markdown（109 文件） | 1,734,255 字符 | 670,024 | 1 | 0 | 1（0.000%） | 4,517（0.674%） | 12,753（1.903%） |
| YAML（14 文件） | 117,522 字符 | 32,268 | 0 | 0 | 0（0.000%） | 2,552（7.909%） | — |
| JSON（21 文件） | 18,082 字符 | 5,729 | 0 | 0 | 0（0.000%） | 772（13.475%） | 745（13.004%） |

真实脏语料（未做合成）：

| 语料 | 规模 | 基线 token | 安全子集 | 去缩进 | 全压单空格 |
|---|---|---|---|---|---|
| `git log -p`（200 次提交） | 2,157,510 字符 / 47,387 行 | 638,028 | 1,482（0.232%） | 13,293（2.083%） | 42,939（6.730%） |
| `oxlint` 输出 | 53,106 字符 / 947 行 | 12,739 | 30（0.235%） | 849（6.665%） | 1,181（9.271%） |
| `npm ls -g --all` | 39,804 字符 | 19,708 | 0 | 0 | 1,121（5.688%） |
| `npm --loglevel=http` 日志 | 13,953 字符 | 4,564 | 0 | 0 | 54（1.183%） |

## 为什么安全子集是 0

`biome.json` 是 `indentStyle: tab`，仓库已被格式化：142,102 行代码里只有 1 行带行尾空白，多余空行只有 4 处。折叠空行在 token 层面无事可做（`"a\nb"` 与 `"a\n\nb"` 都是 3 token），在 638K token 的补丁语料上也只省 8 个。

两个反直觉现象：

- Markdown 上「删掉所有空行」让 token 增加 67 个。BPE 的合并结果对上下文敏感，删空白会改变相邻 token 的切分，收益不单调。
- `oxlint` 那组 30 个行尾空白行正好省 30 token，即 1 token/行，与单位成本一致。

## 为什么有收益的变换不是无损

`read` 的输出逐字节保真（`packages/coding-agent/src/core/tools/line-reader.ts` 的 `LinePage.content` 原样拼接，`packages/coding-agent/src/core/tools/read.ts` 不加行号前缀），而 `edit` 走精确文本替换。模糊阶梯只覆盖一半：

- `packages/coding-agent/src/core/tools/edit-diff.ts:39` 的 `normalizeForFuzzyMatch` 只做 NFKC、逐行 `trimEnd()`、智能引号 / dash / 特殊空格归一。
- `packages/coding-agent/src/core/tools/edit-diff.ts:165` 在行数不一致时直接 `throw`（`Cannot map edits to the original content because the line counts differ.`）。

于是：行尾空白已经被 `edit` 容忍，但读路径本来就不产生，没有收益可拿；空行数量与行首缩进不在阶梯里，模型看到的与磁盘不一致就会让 `oldText` 匹配不上，编辑硬失败。

语义层面同样不成立：Python / YAML / Makefile 的缩进是结构本身，去缩进省 7.9%–8.1% token 却改掉语义；压缩提示词要求逐字保留路径、函数名与报错（`packages/coding-agent/src/core/compaction/compaction-core.ts:625`），压过的报错文本不再是原文。

去缩进的 token 数学也对得上：代码里 110,091 行有缩进，实测省 108,676 token，约 0.99 token/行——空白游程只占 1 token，所以删一行缩进就是净掉 1 token，与字符数无关。这也是 token 占比 8.065% 高于字符占比 4.94% 的原因。

JSON 是唯一语义无损的格子（13.475%），但它同样会被 `edit` 的精确匹配打断，且上下文里的 JSON 通常很小，大的 dump 已经被截断加外置存储覆盖。

## 补丁语料的节省构成，与一次预设的修正

1,482 token 拆开：1,394（94%）来自 1,721 个「单空格行」，而这 1,721 行全部位于 diff hunk 内，是 unified diff 里表示空行的 context 行，前导空格是格式语法；83 来自 355 个 4 空格行（commit message 正文的缩进空行）；只有 4 行是带行尾空白的内容行，且全是 `@@` hunk header。

预设「剥掉 context 行的前导空格会让补丁不可应用」是错的，临时仓库实测：

- `git apply --check` 通过，实际应用后文件内容正确；
- GNU `patch --dry-run -p1` 同样通过。

两者都把空行当作空行的 context 接受。所以这部分是格式有损但工具容忍；真正会改变语义的切片（新增行 `+foo   ` 上的行尾空白）在这个语料里一次都没出现。

## Alternatives considered

### 只做安全子集（行尾空白 + 折叠空行）

最强理由：不动缩进与空行数量就不触碰 `edit` 的匹配阶梯，也不改任何格式语义，实现可以放在 tool result 格式化层。

否决理由：实测收益 0.000%–0.235%，最好的一组是真实 lint 输出。为 0.2% 加一层变换、测试与回归面不划算。

### 去缩进 / 全部空白压成单空格

最强理由：token 收益真实（代码 8.07%、JSON 13.48%、YAML 7.91%、lint 输出 9.27%），且不需要模型参与、没有额外请求。

否决理由：缩进在 Python / YAML / Makefile 里是语义本身，`edit` 的模糊阶梯不覆盖行首缩进与空行数量，行数不一致还会直接 throw。

### 在 provider 适配层做

最强理由：一次改动覆盖所有 provider，无需逐个工具改。

否决理由：适配层已经在做兼容性丢空白，再叠一层内容改写会让线上请求、存储的 transcript 与 TUI 渲染三者不一致；`edit` 的匹配依据是磁盘原文，改写必须发生在有兜底可回读的地方（tool result 格式化层，`packages/coding-agent/src/utils/tool-result-store.ts`）。

### 复用现状：扩展已有的无损手段

最强理由：`read` 未变更短路按 SHA-256 去重（[2026-12-07-read-unchanged-short-circuit](../../implemented/feature/2026-12-07-read-unchanged-short-circuit.md)）、tool result 截断外置（[2026-11-17-tool-result-store](../../implemented/feature/2026-11-17-tool-result-store.md)）、压缩引用回溯（[2026-12-04-compaction-recall-budget](../../implemented/bug-fix/2026-12-04-compaction-recall-budget.md)）都是无损的，且作用对象是整块重复或超限内容，量级远大于 0.2%。

否决理由：它不是这个提案的替代实现，而是「省上下文且不丢信息」这个目标的正确落点；空白压缩只是收益更小的旁支。

## Consequences

- 不实现空白归一压缩。上下文继续靠压缩引用、tool result 外置与 `read` 去重省。
- 要省上下文先看已有机制的覆盖面：`read` 未变更短路目前只命中全文非截断读，分页读既不命中也不记录；冗长生成式输出（构建日志、JSON dump、`bash` 长 stdout）继续走截断加外置。
- 复现口径：token 数必须用 `o200k_base` 实测，字符占比会误导（去缩进的 token 占比高于字符占比，而折叠空行两者都是 0）。
- 旁证与审计：NBSP 与空格混用曾让线上描述与原串比较失配（[2026-11-27-fake-opencode-free-tier-wire-wording](../../implemented/bug-fix/2026-11-27-fake-opencode-free-tier-wire-wording.md)）。按 `whitespace` / `空白` / `dedent` / `缩进` 检索活跃笔记命中 6 篇，全部无关，无需互链或归档。
