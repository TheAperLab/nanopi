# Agent Note: 上游 v1.9.0 的三处缺陷移植

Status: implemented

Ref: shinytale/agent/nanopi#1046

## Problem

Issue #1046 要求从上游 `v1.8.0...v1.9.0` 挑出值得移植的改动。评估后按优先级落地三项，均为上游与本地同源代码、但分叉后结构不同，不能直接 cherry-pick：

- `d4464a67`：Bedrock 适配器忽略 `StreamOptions.fetch`，调用方注入的 fetch 被静默丢弃。
- `2fffbca5`：`keybindings.json` 解析失败被静默吞掉，用户不知道绑定未生效；`settings.json` 反而有启动告警。
- `99b4e678`：stdio MCP server 自行退出后，wrapper 启动的 helper 仍持有管道存活，`close()` 已来不及杀进程组。

## Decision

逐项改写本地对应文件，保留 nanopi 的包名与精简结构：

- Bedrock：`packages/ai/src/api/bedrock-converse-stream.ts` 在 `try` 开头检查 `options.fetch && options.fetch !== globalThis.fetch`，显式抛错。`AWS SDK` 走自己的请求处理器，没有 fetch hook；显式拒绝比静默忽略更早暴露问题，也不影响 pi 自身不传 fetch 的正常路径。
- keybindings：`packages/coding-agent/src/core/keybindings.ts` 的 `loadRawConfig()` 返回 `{ config, error }`，区分「文件不存在」「解析失败」「顶层非对象」三种情况。`KeybindingsManager` 保存 `loadError`，`create()` / `reload()` 更新，交互模式在启动和 `/reload` 后展示告警。非对象值报 `expected a JSON object`，数组此前被当成 object 接受，现在一并拒绝。
- stdio MCP：`packages/coding-agent/src/modules/mcp-lite/src/client.ts` 的 `StdioTransport` 用 `detached: true` 给每个 server 独立进程组，`liveProcessGroups` 在进程退出钩子中兜底清理；server 的 `exit` 事件在 `!closed` 时先向进程组发 `SIGTERM` 再忘记 child，`close()` 也改为杀整个组而不是只杀直接子进程。改写自上游 `killProcessTree`，不引入 cross-spawn 依赖：本地 `launchSpec()` 已在 Windows 上走 `cmd.exe`，进程组仅在非 Windows 启用。

## Alternatives considered

- **整包 cherry-pick 三个上游提交**：上游有独立的 `packages/mcp` 包和 p2 宿主，本地用 `coding-agent/src/modules/mcp-lite` 精简实现；逐项改写只保留缺陷修复，不带入上游包布局与 cross-spawn。
- **Bedrock 静默忽略自定义 fetch**：调用方无法区分「已注入」与「被跳过」，路由或追踪请求会丢失；显式报错让集成方立刻知道该适配器不支持，上游 Google 适配器此前也采用同样策略。
- **keybindings 解析失败继续回退默认但不提示**：用户改了键位却看不到效果，与 `settings.json` 的告警不一致；带上文件路径和解析消息的告警可直接定位问题文件。
- **mcp-lite 只杀直接子进程**：`npx` / wrapper 启动的 server 或 helper 会成为孤儿进程继续占用管道；进程组清理覆盖整条进程树，同时保留 Windows 上 `cmd.exe` 的现有路径。

## Consequences

- 自定义 fetch 传给 Bedrock 会立即失败，错误信息明确指向适配器限制；正常 Bedrock 调用不受影响。
- 损坏的 `keybindings.json` 在启动和 `/reload` 后显示告警，绑定回退到默认值；修好文件后 `/reload` 清除告警并应用新绑定。新增单测 `packages/coding-agent/test/keybindings.test.ts`，覆盖解析错误、数组和非对象值。
- stdio MCP server 自行退出时，wrapper 遗留的 helper 被一起终止；正常 `close()` 也会清理整组。新增单测 `packages/coding-agent/src/modules/mcp-lite/src/__tests__/stdio-process-group.test.ts`，只覆盖非 Windows 路径。

## Evaluation: model `rank` / `label` and fuzzy penalty on the generic model interface

The other two commits in this series, `93b64ba7` and `1de78bdf`, add optional `rank` and `label` fields to `BaseModel` (pi-ai) and `ProviderModelConfig` (coding-agent), plus a `getPenalty` hook on `fuzzyFilter` (pi-tui). Their primary consumer is llama.cpp's router, which lists presets, cache copies and speculative-decoding drafts together and needs to demote the secondary entries.

They **can be applied to the generic model interface**, and most of the machinery is provider-agnostic:

- `BaseModel.rank` / `label` and `ProviderModelConfig.rank` / `label` are plain optional metadata. Any provider can set them in `registerProvider({ models })`, in `models.json` overrides, or through the faux provider. Providers that set neither are unaffected: penalty is 0, resolver rank is 0, list order is unchanged.
- The fuzzy `--model` fallback and `/model` search are generic: `tryMatchModel()` in `model-resolver.ts` can pick the lowest-rank match, and `fuzzyFilter()` can take a per-item penalty. `label` is searchable the same way `name` is today.
- `1de78bdf` mainly de-duplicates the type definitions by moving `ProviderModelConfig` into `provider-composer.ts`; local types already live there, so that part is not needed.

**Not picked in this round** for two reasons:

1. The consumer that motivated the feature is gone. nanopi removed llama.cpp; no built-in provider currently produces duplicate/secondary entries that need demotion. `rank` / `label` would be inert metadata with no producer.
2. Adopting it properly touches the generic surface: `fuzzyFilter` signature, `BaseModel`, `ProviderModelConfig`, `model-resolver`, all three model selectors, `--list-models`, and the faux provider, with tests across `packages/ai`, `packages/tui`, `packages/coding-agent`. The benefit is zero until a provider sets the fields. Adding a speculative generic hook now would be over-design.

If a future provider needs to demote secondary entries, pick the two commits then: add the two optional fields, the `getPenalty` hook, and the resolver / selector / list wiring together, since the pieces only make sense as a set.

## Testing

- `packages/ai/test/fetch-option.test.ts`: custom fetch on Bedrock errors before any request; neither custom nor ambient fetch is called.
- `packages/coding-agent/test/keybindings.test.ts`: parse error, recovery after `reload()`, and non-object value all report the correct load error and fall back to defaults.
- `packages/coding-agent/test/suite/regressions/7829-invalid-settings-warning.test.ts`: interactive mode renders the keybindings load warning at startup.
- `packages/coding-agent/src/modules/mcp-lite/src/__tests__/stdio-process-group.test.ts`: a wrapper's helper is killed when the server exits on its own.
- Full `pnpm run check` passes; targeted vitest runs for each touched test file pass.

