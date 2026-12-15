# Agent Note: 工具输出上限可配置，结果不重新裁剪

Status: implemented

Related: [移除输出重写，工具结果按原样进入上下文](../simplification/2026-11-28-remove-output-compaction.md)、[长会话期间的工作与输入预算](../bug-fix/2026-12-09-long-session-work-and-input-budgets.md)

## Problem

ISSUE #1107 对照 dsh-flash-presets 的省 token 做法，问 nanopi 是否该把单条工具结果裁剪得更小。nanopi 的执行期裁剪预算写死在 `core/tools/truncate.ts`（`DEFAULT_MAX_LINES = 2000`、`DEFAULT_MAX_BYTES = 50KB`），想收紧只能改源码。该文件里的 `truncateMiddle()` 在删掉 codemode/MCP 包后已无调用方，属于死代码。

## Decision

`settings.json` 增加 `toolOutput.maxBytes` 和 `toolOutput.maxLines`，默认值保持 50KB / 2000 行。`SettingsManager.getToolOutputLimits()` 读取它们并把不可用的值（缺失、0、负数、小数、超过安全整数）回退到默认值；`TruncationLimits` 与 `resolveTruncationLimits()` 承载这对上限。

`AgentSession._loadRuntime()` 把 `getToolOutputLimits()` 传给 `read`、`bash`、`powershell`、`grep`、`find`、`ls` 的 `limits` 选项；`executeBash()` 也把它传给 `executeBashWithOperations()`。工具的描述文本（"truncated to N lines or NKB"）因此随设置变化。`grep`、`find`、`ls` 只使用字节上限，它们的行数由匹配与条目上限控制；`read` 与 shell 工具两个上限都用。

裁剪仍然只发生在工具执行时。已进入会话的工具结果不改写，因为前缀缓存是严格前缀匹配，重写历史会让其后所有缓存失效。全文的可召回路径不变：`read`/`grep`/`find`/`ls` 存 `tool-result-store` 并给 `recall_tool_result` 的 ref，`bash` 写临时文件，`structuredContent.output` 保留最多 1MB。

pi-ui 不再用 `createReadToolDefinition(cwd)` 这类工厂重新注册同名工具，改为 `registerToolRenderer` 只替换行渲染；`write` 的 diff 从「包裹 `execute`」改成 `tool_call` 记下旧文件内容、`tool_result` 附上 diff。模块注册的同名工具会覆盖会话构造的内置定义（`definitionRegistry.set` 与 `toolRegistry.set` 都是后者覆盖前者），所以默认构建里 `read`/`bash`/`ls` 实际执行的是 pi-ui 那份没有 `limits`、没有 `shellPath`、也没有 shell 后端连接的定义：收紧的 `toolOutput` 只对没有同名重注册的 `grep`/`find` 生效，`bash` 的 sandbox 后端同样被绕过。`registerToolRowRenderer` 不适用——它只给没有自有定义的工具补行，pi-ui 自带的 `codexifyTool` 需要保留内置工具的 row 渲染器（`renderShell: "self"`、diff 展开、折叠预览）。

`truncateMiddle()` 与其 `MiddleTruncationResult` 一并删除；它保头尾加中间省略标记的语义与本次的 opt-in 阈值无关，也没有调用方与测试。

## Alternatives considered

**对历史工具结果做二次中间裁剪。** dsh-flash-presets 的 `tool-result-pruner` 会回头把已发过的结果改成头 4KB + 尾 1KB。nanopi 的 `context_edit` 已经能让中段结果失效，`cache-probe.ts` 把任何 `context_edit` 记为 expected cache miss，而 [移除输出重写](../simplification/2026-11-28-remove-output-compaction.md) 也刚因为「保留逐字输出比省下的上下文更值」删掉了输出压缩模块。不做。

**复用 `truncateMiddle()` 当作小预算裁剪。** 中间裁剪看似保留信息最多，但工具输出几乎都是「头是结论、尾是提示」，中段省略标记对齐不了缓存与读法；保留 `truncateHead`/`truncateTail` 的既有语义只换阈值，行为差异更容易解释。

**按模型上下文窗口自动分档。** 窗口大的模型不需要更小预算，窗口小的模型阈值又不好定；自动档位需要新的模型元数据与文档，先用 opt-in 的两个显式数字把收益量出来。

**让 pi-ui 继续同名重注册，把 `limits` 推迟到 `execute` 里读。** 那样 `limits` 能生效，但 `shellPath`、sandbox 后端、以及 `operationsProviders` 仍随重注册一起被换掉，重注册这件事本身就是 bug；而且 `read` 的 `description` 是构造期算的字符串，推迟读取后描述仍写死 50KB。改渲染层，让定义只有一个来源。

**给设置值允许 0 表示关闭上限。** `0` 在「不限」与「什么都不留」之间歧义，且一个错值就能把每条工具结果清空；回退到默认值更安全。

## Consequences

- 默认行为完全不变：不写 `toolOutput` 时工具描述与截断结果与之前逐字节相同。
- 收紧后 `read` 一页代码从 50KB 掉到 8KB，模型需要多一次 `offset` 或 `recall_tool_result` 往返；这是用户自己选的取舍。
- 上限在工具构造时读取，改动需要新会话或 runtime reload 才生效，和 `images.autoResize`、`shellPath` 同一条路径。
- `truncateMiddle` 消失后 `core/tools/truncate.ts` 只剩头截、尾截与按行截三种语义；若将来真的需要中间裁剪，得重新写一份并带上调用方。

## Testing

- `packages/coding-agent/test/tool-output-limits.test.ts`：默认值与脏值回退，`read` 按配置的行上限截断并在提示里写出行数，`bash` 与 `executeBashWithOperations` 按配置字节上限留尾，会话把设置接到六个工具的描述与执行上，以及带上默认模块（含 pi-ui）时会话仍保持同一份描述与实际截断。
- `packages/coding-agent/test/pi-ui-write-diff.test.ts`：pi-ui 只注册渲染器、不注册工具，`write` 的 diff 由 `tool_call`/`tool_result` 事件挂上，失败结果不带 diff。
