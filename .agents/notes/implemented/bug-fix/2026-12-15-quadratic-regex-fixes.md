# Agent Note: 正则回溯与 baseUrl 子串判定的 CodeQL 告警修复

Status: implemented

## Problem

CodeQL 在扫描提交 `c2498fa54` 上报了 16 条告警（`shinytale/nanopi#1122`）：8 处正则在
不匹配时按起点重试，复杂度是输入长度的二次方；另有 4 处厂商判定仍用
`baseUrl.includes("<host>")`，以及一处 `byte % 62` 的取模偏差。

逐条复现后的结论：

- `overflow.ts` 的 Cerebras 无 body 错误（`/^4(?:00|13)\s*(?:status code)?\s*\(no body\)/i`）：
  32k 空格 + 不匹配尾巴耗时约 900 ms，两段 `\s*` 反复吃同一串空白。
- `markdown.ts` 的 `stripHtmlComments`（`/<!--[\s\S]*?-->/g`）：32k 个未闭合 `<!--` 约 1.5 s，
  每个起点都向后扫到 token 末尾找 `-->`。
- `citations.ts`：`<refs>([\s\S]*?)<\/refs>`、引用行 `^\s*[-*]\s*\[r(\d+)\]\s*(.*)$`（行尾带
  `\r` 或长空白才回溯）、token 清洗的两个锚定 `+` 都命中同一模式；32k 反引号约 1.2 s。
- `prompt-templates.ts` 的 `substituteArgs`：`\$\{(\d+|ARGUMENTS|@):-([^}]*)\}` 在大量未闭合
  `${1:-` 上每次扫到末尾，80k 字符约 1 s。
- `export-markdown/index.ts` 的 `/\n+$/` 与 `inline-completion.ts` 的 `/\s+$/u`、`/\/+$/u`：
  32k 同类字符后跟一个不匹配字符，各约 1 s。
- `generate-models.ts` 的 14 处、`openai-completions.ts:1708` 的 `isOpenAI`、
  `provider-attribution.ts:14` 的 `isOpenRouterModel` 仍是子串匹配；`pi-fake-opencode`
  的 `shouldSpoof` 用 `baseUrl.toLowerCase().includes("opencode.ai")`。
- `pi-fake-opencode` 的 `randomChars` 用 `byte % 62`：256 = 62×4 + 8，前 8 个字符出现概率
  5/256，其余 4/256。

## Decision

- 每处回溯正则换成单次扫描（`indexOf` / 手写解析 / `trimEnd()` / `stripTrailingRun`），
  语义与原正则逐字核对：`packages/ai/test/overflow.test.ts` 与
  `packages/tui/test/markdown.test.ts` 之外的 20 万条随机输入 fuzz 比对均为零差异。
- `citations.ts` 顺带修掉 CRLF 摘要：`split("\n")` 留下的 `\r` 让旧正则永远不匹配
  `- [r1] entry\r`，现在整行先 `trimEnd()`。
- `prompt-templates.ts` 的 `${...}` 展开改用手写解析器，按原正则的分支顺序匹配
  （`${N:-default}` → `${@:N[:L]}` → `$ARGUMENTS` / `$@` / `$N`），行为与旧正则一致。
- 厂商判定统一走 `matchesHostname`（`@nanopi/pi-ai/utils/endpoint`）：`generate-models.ts`、
  `openai-completions.ts` 的 `isOpenAI`、`provider-attribution.ts` 的 `isOpenRouterModel`
  全部替换。`pi-fake-opencode` 不依赖 `@nanopi/pi-ai`，内联一份等价的 hostname 判定。
- `randomChars` 改成拒绝采样：丢弃 ≥ 62×4 的字节重新取，尾部字符回到均匀分布。
- `markdown.ts` 的 `stripHtmlComments` 导出，回归测试直接测该函数，不经过 `marked` 的词法
  分析（后者在同一输入上仍是二次方，属上游行为，不在本次范围）。

评审补的四处（第一版写法还留着原来的二次方面，逐一堵掉）：

- `refsBlock` 去掉「找不到 `</refs>` 就换下一个 opener 再扫」的循环。最左匹配下第一个 opener
  之后没有 `</refs>`，后面的 opener 也不会有，一遍 `indexOf` 就够。
- `prompt-templates.ts` 的 `${N:-` 展开复用一个单调前进的 `indexOf("}")` 扫描器
  （`createCloseBraceScanner`），整趟模板只扫一次，而不是每个 opener 都扫到末尾。
- `isMoonshot` 补上 `moonshot.ai`：webui 的 `moonshot` 预设和内置 `moonshotai` 目录用的都是
  `https://api.moonshot.ai/v1`，只认 `moonshot.cn` 会让这类账户丢掉 `max_tokens` 字段、
  重新发 `store`。`openai-completions.ts` 与 `generate-models.ts` 两处一起改，并加用例。
- `fake-opencode-gateway.test.ts` 的偏差断言收紧：5000 条尾部、前 8 个字符桶均值 < 1.1×、
  单桶 < 1.25×。原来的 `expected * 2.2` 上限对 `byte % 62` 也成立，守不住回归。

## Alternatives considered

- 给正则加上限（如 `{0,1000}`）：否。仍是每个起点重试，长输入只是从慢变成慢一点，而且上限会
  改变合法输入的行为。
- 给这些输入加长度上限、在调用前截断：否。截断会把正常的长文本（大段工具输出、长摘要）改坏，
  而线性写法不需要任何上限。
- `generate-models.ts` 留到下次生成目录时再改：否。它是构建期脚本，但告警挂在那里，改法就是
  同一个 `matchesHostname`，顺手一次改完。
- `randomChars` 不修：偏差只影响标识非密钥。仍修了，因为拒绝采样只有五行，顺手消掉告警。

## Consequences

- 上述 8 处输入上的耗时从秒级降到毫秒级；结果与旧实现一致，`packages/coding-agent/test/compaction-refs.test.ts`、
  `packages/coding-agent/test/prompt-templates.test.ts`、`packages/coding-agent/test/export-markdown.test.ts`、
  `packages/coding-agent/test/inline-completion.test.ts`、`packages/ai/test/overflow.test.ts`、
  `packages/tui/test/markdown.test.ts` 各带一个 32k/40k 规模的回归用例。
- `baseUrl` 只提到域名（`https://proxy.example/?to=api.openai.com`）或形似域名
  （`https://api.openai.com.evil.tld`）不再被当作该厂商，覆盖在
  `packages/ai/test/openai-completions-tool-choice.test.ts`、`packages/coding-agent/test/provider-attribution.test.ts`、
  `packages/coding-agent/test/fake-opencode-gateway.test.ts`。
- `packages/coding-agent/test/sdk-openrouter-attribution.test.ts` 原本断言“保留子串匹配”
  （上游遗留行为），改为断言反例不再命中。
- `packages/ai/test/kiro-oauth.test.ts` 的主机断言从 `url.startsWith(...)` 改为解析 URL 后比较
  `hostname`，主机名边界回归才会失败。
