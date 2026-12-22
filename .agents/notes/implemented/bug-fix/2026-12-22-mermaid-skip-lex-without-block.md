# Agent Note: Mermaid transformer 在无 mermaid 字样的文本上跳过 lex

Status: implemented

Ref: SekaiMoeAOSPDev/nanopi#1173

## Problem

Mermaid transformer 每次调用都对整段 markdown 跑 `marked.lexer()`，再逐 token 找出 ```mermaid 代码块。它挂在 `Markdown` 组件的 transform 钩子上，流式输出时每帧文本都变，于是每帧都 lex 一遍当前全文——即使消息里根本没有图。本 fork 默认 `markdown.mermaid = "streaming"`，每条流式回答都吃这份开销。

上游 `06e5d1f8` 用一行前置判断解决；本仓库 `mermaid.ts` 已换成 `grok-mermaid` 渲染，但早退条件结构未变，可以只移植这一行。

## Decision

在 `createMermaidMarkdownTransformer` 的早退条件里加 `!/mermaid/i.test(markdown)`：不含 `mermaid` 字样的文本直接原样返回，不进 lexer。

`isMermaid()` 取 fence info string 首词小写后比较 `mermaid`；大小写不敏感的子串判断是它的超集，不会漏掉任何可渲染的块。正文里提到 `mermaid` 但没有 fence 的消息仍走老路径，保持现状。现有的 mode / messageType / streaming 判断顺序不动，只追加一条。

## Alternatives considered

- **用正则直接找 fence 并替换，完全不用 lexer**：Mermaid 块必须出现在顶层代码块；判断「顶层」需要 markdown 结构信息，正则无法可靠区分缩进代码、blockquote 内的 fence 和行内反引号。子串判断只做安全的前置过滤（宁可多走 lex），不做最终判定。
- **把前置过滤挪进 `Markdown` 组件，按 transformer 名缓存**：transform 是纯函数契约，组件不知道某个 transformer 关心什么关键字；为一类 transformer 加状态会改变跨包契约，收益不如一行正则。
- **复用 `Markdown` 已有的增量 lex 缓存**：那层缓存作用在 transform 之后的 token 树上，而 transformer 每帧拿到的是变换前的全文，两者不共享输入；见 [markdown 渲染从已定稿块续跑](../../implemented/simplification/2026-11-10-markdown-render-resumes-from-settled-blocks.md)。

## Consequences

- 收益：流式回答中没有 `mermaid` 字样的帧不再跑 lexer；本仓库用锁定的 marked 18.4.0 实测 30 KB 文本按 2000 帧流式，全量 lex 约 830 ms，正则判断约 8 ms。
- 代价：多一次全文正则扫描；有 `mermaid` 字样的文本路径不变，仍逐帧全量 lex。
- 判断口径是字面子串而非 fence 语法：任意位置出现 `mermaid`（含正文、URL、代码）都会走老路径，只是失去优化，不会错渲染。

## Testing

- `packages/coding-agent/test/mermaid.test.ts` 新增两条用例：无 `mermaid` 字样时 `Marked.prototype.lexer` 不被调用且原样返回；大写 ` ```MERMAID ` fence 仍渲染。
- `pnpm run check` 全通过；`pnpm exec vitest --run test/mermaid.test.ts`（在 packages/coding-agent 下）10 条用例全通过。
