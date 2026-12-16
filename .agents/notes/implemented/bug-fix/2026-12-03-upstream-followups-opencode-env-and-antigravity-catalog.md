# Agent Note: 跟随 opencode2api 与 pi-antigravity-bridge 的本轮上游更新

Status: implemented

Ref: shinytale/agent/nanopi#985

## Problem

Issue #985 要求按两个上游更新 OpenCode 反代与 Antigravity 反代。逐条核对后，四处本地与上游
不一致，另有若干上游改动在本地没有落点。

**opencode2api `8f691a0`（isolate client prompt environments）**：注入的官方 CLI 提示词里
`<env>` 块原本由网关用**自己的宿主**填（`os.Getwd`、`runtime.GOOS`、git 状态默认 `yes`），
上游改成"只写客户端声明的值，谁都没给的字段写 `unknown`"，并用同一个快照改写官方 tool 里
与平台相关的措辞（`v2ShellDescription` / `v1BashDescription`）。nanopi 的
`renderGatewayPrompt` 一直拿 `ctx.cwd`、`process.platform`、硬编码的 `Is directory a git repo: yes`
填这块，而 `renderGatewayPrompt` 是纯函数，任何不来自活的 session 的调用者都会把构建机的目录和
平台写进别人的请求里；Windows 会话也会被描述成 `on Linux using bash`。

**opencode2api `setV2Headers`**：2.x CLI 在 Anthropic 请求上只发一个固定的
`anthropic-beta: interleaved-thinking-2025-05-14`。nanopi 的 AI SDK 从请求特征推导整组
beta，其中 `inline-tools-2026-09-15` 来自 mid-conversation `tool_addition`/`tool_removal`
块——那是 CLI 从不发送的标志。OpenCode 的 Anthropic 模型已经在目录里声明了
`supportsMidConvoSystemMessages`，所以带工具的会话就会带上它。

**pi-antigravity-bridge**：上游的模型目录是 CLI 自己的列表（`gemini-4-neon`、`gemini-4-carbon`、
`gemini-3.8-flash`、`claude-sonnet-5-5`、`claude-opus-5-5`），每个模型带一条 `efforts` 选择器，
Gemini 4 家族的 Checkpointer 水位是 512K，GPT-OSS 只有 16K 输出、不支持图片。nanopi 的内置
`antigravityModels()` 还停在 `gemini-3.1-pro` / `claude-opus-4-5-thinking` / `gpt-oss-120b-medium`
这一代，并且给每个模型都写 `reasoning: true` 且没有 `thinkingLevelMap`，于是 UI 把 `max`、
`minimal` 这类后端根本没有档位的值也列出来。

**在本地没有落点的三条**：`8f691a0` 的 "客户端可显式传 `client_environment`"（nanopi 自己就是
client，不走网关入口）、`6575c62` 的 NBSP 客户端工具描述（本地 `2026-11-27` 已实现）、
`e2b2a7c` 的 Bun 传输重放门禁（本地用 undici，重放语义由 `utils/retry.ts` 决定）。

## Decision

**OpenCode：环境变成一份可选的客户端快照。** `GatewayBodyContext.cwd` 换成
`environment?: ClientEnvironment`（working directory / workspace root / platform / isGitRepo），
`renderGatewayPrompt` 对缺字段写 `unknown`，不再读 `process.cwd()` 之类的宿主事实。
`sessionEnvironment({ cwd })` 是唯一把 session 变成快照的地方：工作目录和 workspace root 都取
session 的 cwd（CLI 在哪个目录启动就报哪个），platform 取 `process.platform`（`windows` 归一成
`win32`），isGitRepo 从 cwd 向上找 `.git`。`index.ts` 用它构造上下文，所以活 session 仍拿到真实
事实；只写了 `modelId` 的调用者拿到的是 `unknown`，不是构建机。

**OpenCode：官方 tool 的平台措辞跟着同一份快照走。** `officialTools` 现在拿
`GatewayBodyContext`，`shell`（2.x）和 `bash`（1.x）的描述按 opencode2api 同一套替换生成：
`linux` 原样、`darwin` 换成 macOS、`win32` 换成 powershell、其余一律走 "clients 环境未知"
的措辞（2.x 是 `in the client's shell environment`，1.x 是 `OS: unknown, Shell: unknown`）。
其它 tool 描述与平台无关，保持逐字拷贝。

**OpenCode：2.x 车道的 Anthropic 请求固定 `anthropic_beta`。** `shapeAnthropicBeta` 在 v2 车道
把 body 的 `anthropic_beta` 设成 CLI 的那个单值。SDK 把这个 body 字段原样送上 wire，因此
AI SDK 推导出的 `inline-tools-2026-09-15` 到不了网关。v1 `/zen` 车道不动：那里 CLI 就是从
body 推导 beta，与 AI SDK 现在的行为一致。

**Antigravity：目录换成 CLI 的模型列表，每个模型带自己的档位表。**
`antigravityModels()` 现在生成 `gemini-4-neon`（low→xhigh）、`gemini-4-carbon`、
`gemini-3.8-flash`、`gemini-3.1-pro`、`gemini-3.1-flash`、`claude-sonnet-5-5`、
`claude-opus-5-5`、`claude-sonnet-4-6`、`claude-opus-4-5`（low→high）和 `gpt-oss-120b`
（无档位表）。`antigravityThinkingLevelMap` 把 CLI 未列出的档位和 `off` 都写成 `null`：CLI 的
选择器是穷举的，没列就是后端没有对应值。Gemini 4 家族的 contextWindow 取 CLI 的 Checkpointer
水位 512K（后端能重放的上限），Claude 家族 1M（`4.x` 保持 262K），GPT-OSS 131K/16K 且只收
文本。

**Antigravity：客户端版本抬到 2.24.0。** Cloud Code 只校验 2.23.0 这个下限，但版本串是与
原生客户端之间唯一还剩的差异，抬到当前 CLI 报告的版本不需要任何额外代价。测试改为断言
导出的常量而不是字面量，下一次抬起只改一处。

## Alternatives considered

- **让 `renderGatewayPrompt` 自己读 `process.cwd()`/`process.platform`，只把 git 状态留给调用者**：
  这正是上游 #190 修掉的形状。nanopi 里 `renderGatewayPrompt` 是可被任意调用者复用的纯函数，
  一旦它读宿主，任何非 session 路径都会把构建机的目录写进别人的请求，而且这类差异只在别人的
  机器上暴露。
- **继续用硬编码 `Is directory a git repo: yes`**：与上游一致的成本是一行目录探测；不一致的
  成本是 `/tmp` 里的会话对一个不是仓库的目录撒谎，而模型会拿这个字段决定跑哪些 git 命令。
- **在 `renderGatewayPrompt` 之外再传一份 platform**：两份 platform 迟早漂移，而 tool 描述与
  `<env>` 必须来自同一个快照，否则会出现"提示词说 Linux、shell 描述说 powershell"。
- **在 Anthropic 适配器里按 provider 特判 beta**：那是 `packages/ai` 的公共路径，改它要为
  OpenCode 一个网关的分支收窄所有调用者；shaping 模块本来就是"让请求看起来像 CLI"的那一层，
  放在那里只需要一个 body 字段。
- **删掉 `supportsMidConvoSystemMessages` 让 SDK 不再发 inline-tools**：那会同时失去
  mid-conversation system message 支持，而 OpenCode 的后端确实接受它，为了一个 beta 标志
  放弃一个已验证能力是反向取舍。
- **把 Antigravity 的模型目录做成运行时探测 `agy`**：nanopi 不依赖 AGY CLI（直连 Cloud Code），
  探测需要用户先装 CLI 并登录，等于把可选路径变成硬依赖。目录继续手写，与 `kiro` 同一处理方式。
- **保留 `claude-opus-4-5-thinking` 这类带档位后缀的 id**：CLI 同时接受后缀 id 与档位选择器，
  但把档位写进 id 会让同一个模型在 `/model` 里出现多次且无法切换档位；`thinkingLevelMap` 已经
  表达同一件事。

## Consequences

- 活的 session 与之前一样拿到真实环境；只有非 session 调用者会看到 `unknown`。`<env>` 里的
  `Workspace root folder` 现在是单独的字段，不再与 `Working directory` 强行相等。
- 官方 tool 的 `shell`/`bash` 描述不再声称 Linux。模型在 macOS/Windows 上只会看到它真的有的
  shell，代价是这段描述不再逐字等于上游 Linux 抓包。
- 2.x 车道的 Anthropic 请求少一个 `inline-tools-2026-09-15` beta。带 mid-conversation
  tool-change 块的会话行为以网关对官方标志的处理为准。
- `antigravity` 目录换掉了一代模型 id：`gemini-3.1-*` 之外新增 `gemini-4-*`、`gemini-3.8-flash`、
  `claude-*-5-5`；`claude-sonnet-4-6` 保留（档位表从 `{max: "max"}` 换成 low→high），
  `claude-opus-4-5-thinking` 与 `gpt-oss-120b-medium` 结束于去后缀的 `claude-opus-4-5` /
  `gpt-oss-120b`。`packages/ai/test/antigravity-transport.test.ts` 的固定模型是
  `claude-sonnet-4-6`，不受影响。
- `gpt-oss-120b` 的 maxTokens 从 32768 降到 16384、输入只剩文本，与 CLI 报告的规格一致。
- 目录是手写的，所以这两个数字会像 `kiro` 一样随 CLI 换代而老化；生成器的注释指明了对照对象。
- 版本串是常量，测试断言常量；Cloud Code 的 2.23.0 下限仍写在注释里，抬版本时只需确认不低于它。

## Testing

- `packages/coding-agent/test/fake-opencode-gateway.test.ts`：`<env>` 在无环境时写 `unknown`
  且不含 `process.cwd()`；给了环境时逐字段生效；`sessionEnvironment` 从 cwd 推出 workspace
  root / platform / git 状态；`shell` 与 `bash` 描述在 linux/win32/darwin/未知四种情况下各自
  的措辞；`anthropic_beta` 只在 v2 车道出现。
- `packages/ai/test/antigravity-transport.test.ts`：`x-client-version` 与 `x-goog-api-client`
  断言 `ANTIGRAVITY_VERSION` 常量本身。
- 未在真实网关上验证：本轮没有用 Zen 或 Cloud Code 凭据发起请求，改动依据是两个上游仓库的
  提交与源码（`internal/gateway/opencode_prompt.go`、`toolshape.go`、`upstream.go`、
  `internal/httpx/client.go`，以及 `src/catalog/model-discovery.ts`）。
