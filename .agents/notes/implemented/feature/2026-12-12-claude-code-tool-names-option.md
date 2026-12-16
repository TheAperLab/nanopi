# Agent Note: Anthropic OAuth 下工具名改写变成可控开关

Status: implemented

Ref: shinytale/agent/nanopi#1086 (upstream `Earendil-Works/pi#13015`)

## Problem

用 Claude Pro/Max 订阅（OAuth token）调 Anthropic 时，`packages/ai` 会把工具名改写成 Claude Code 的
大小写（`read` → `Read`、`bash` → `Bash`），回包时再改回请求里的原名。这对模拟 Claude Code 身份是必要的，
但模型会照着改写后的名字调用工具。nanopi 的 subagent 工具白名单用精确名匹配
（`packages/coding-agent/src/core/tool-patterns.ts` 的 `createToolNameMatcher`），模型回出 `Read` 时
对不上白名单里的 `read`，子代理于是拿不到工具。上游 #13015 给了按请求、按 provider 关闭改写的开关，
本地需要 port，并让 subagent 侧也能受益。

## Decision

**`claudeCodeToolNames` 是 Anthropic 的独立开关，默认 `true`，默认行为不变。** `AnthropicOptions`
新增可选 `claudeCodeToolNames`；为 false 时，OAuth 请求的工具定义、历史 tool_use 名字不再改写，
回包也不再反查映射（工具本来就用的原名）。OAuth 的 Claude Code 系统提示词、身份头、beta 头不受影响，
只有工具名这一路受影响。开关只在 OAuth 下生效——非 OAuth 请求本来就不改写。

**参数在 `buildParams` 里由 `isOAuthToken && options?.claudeCodeToolNames !== false` 派生一次。**
`buildParams` 继续从 `stream()` 接收原始 `isOAuth`：系统提示词、beta 特征、`getBetaFeatures` 用的是
「是不是 OAuth」，跟「要不要改写工具名」是两件事，不能合并。派生的布尔值只传给 `convertTools`
和 `convertMessages` 这两个真正做改写的函数。这条是 port 时踩过的坑：上游把 `buildParams` 内部
两处 `isOAuthToken` 都换成了新布尔值，本地初次 port 漏了 `convertMessages` 里的历史 tool_use
那一处，导致工具定义已经是小写、历史调用还是 `Read`；回归测试当场抓到。`stream()` 的回包路和
`recordThreadReply` 同理，用 stream 作用域里派生的 `claudeCodeToolNames`，不再用原始 `isOAuth`。

**provider 级设置通过 lazy API 透传。** `anthropicMessagesApi(settings)` 在第一次请求时构造
`anthropicMessagesStreams(settings)` 并缓存；`anthropicProvider(settings)` 把设置交给它；
`stream`/`streamSimple` 合并设置时请求级 options 优先。这样 subagent 一侧只要用自己的
`anthropicProvider({ claudeCodeToolNames: false })` 注册 provider，就能拿到小写工具名，
无需改公共默认，也不用动 `packages/coding-agent`。

`SimpleStreamOptions` 声明这个 Anthropic 专用开关，`streamSimpleWith` 单独传给 `stream`。
`buildBaseOptions` 只挑选共享字段，所以普通选项合并无法传递工具名覆盖。

`AnthropicMessagesSettings` 从 `src/index.ts` 导出，`AnthropicOptions` 上的注释写清默认值与作用域。

## Alternatives considered

- **把默认改成不改写**：会让所有依赖 Claude Code 身份模拟的 OAuth 请求行为翻转，默认行为变化风险大；
  上游也保持默认 `true`，本地跟随。
- **在 `convertTools` 里按 provider 名特判 subagent**：`convertTools` 是 `packages/ai` 的公共路径，
  为一个下游场景分支会收窄所有调用者；设置挂在 provider/请求上，边界更清楚。
- **让 `createToolNameMatcher` 做大小写不敏感匹配**：那是 subagent 白名单的通用语义改动，会把
  「精确匹配」contract 的影响扩到所有工具；问题根因在 Anthropic 适配层的改写，开关留在那一层。
- **在 p4 之外另起 provider 配置体系**：nanopi 没有 p4 的 built-in provider 工厂，直接给现有的
  `anthropicProvider()` 加参数，改动面最小。

## Consequences

- 默认行为完全不变；只有显式传 `claudeCodeToolNames: false` 的 provider 或请求才保留原名。
- `anthropicMessagesApi()` 的无参调用仍走原来的 `lazyApi(() => import(...))`，lazy 模块加载测试不受影响；
  带设置时才走缓存的 streams。
- `packages/ai/test/anthropic-claude-code-tool-names.test.ts` 覆盖默认改写、provider 设置关闭、
  单请求关闭、`streamSimple` 双向覆盖 provider 默认值，以及关闭改写时的 Claude Code 系统提示词。
- `pnpm run check` 的 biome 与所有前置脚本通过，仅 tsc 因线上模型目录移除 `gpt-5` / `gpt-5-mini`
  而报基线漂移（多个未改动的测试文件引用这些 id），与本次改动无关。
