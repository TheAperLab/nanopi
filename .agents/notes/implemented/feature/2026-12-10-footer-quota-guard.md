# Agent Note: 页脚额度提示与低用量停止闸门

Status: implemented

## Problem

Issue #1056 要在 checkpoints 左边常驻显示接近耗尽的订阅窗口，并在任一窗口剩 1% 时强制停止。
`/usage` 已有只读额度读取，但它只在用户输入命令时发网络请求，且报告面向完整对话框，不能直接放到页脚。
停止/恢复还有两处歧义需要先收敛：展示排序（monthly > weekly > daily > 5h）和检测排序（5h > daily > weekly > monthly）
回答的是不同问题；yast 明确 grok 不显示、不做 /retry 的新语义、恢复阈值改成 85%。

## Decision

新增 `quota-guard` 内置模块，注册在 `modules/index.ts`。它复用 `usage-checks.ts` 的 reader，
每 60 秒后台轮询，把结果折叠成一份快照，通过 `ctx.ui.setStatus("quota", …)` 写入页脚状态栏。
提示要出现在 checkpoint 数量左侧，靠的不是模块注册顺序，而是 `session_start` 同步阶段先用空串占位建立
`quota` key：`extensionStatuses` 按插入顺序渲染、空串被跳过，先插入的 key 才会稳定排在 `pi-rewind` 之前。

折叠规则在 `modules/quota-guard/guard.ts`：
- 只认 provider 实际返回的窗口。`grok-build` 的 month/on-demand 没有 resetAt，整组排除。
- 同类型多 provider 取剩余值最低的那个，避免一个健康窗口盖住另一个接近耗尽的窗口。
- 展示提示按 monthly(5%) > weekly(10%) > daily(20%) > 5h(20%) 排序，只显示第一个。
- 停止按 5h > daily > weekly > monthly 检测，第一个 <=1% 的窗口成为 `gateStop`。
- 停止窗口的提示在页脚隐藏，因为用户已经看过停止通知；其它窗口的提示仍可显示。
- resetAt 可算出「xx 分钟后重试」；没有 resetAt 时只说已停止。

两处评审发现的时序问题一并在 `index.ts` 修正：

- 启动检查用独立的 `startupCheck` promise 串起「fetch + apply」两段，`input` 处理器 await 它，而不是裸 `inFlight`。
  裸 `inFlight` 只代表 `fetchQuota` 完成，早于 `.then(applyResults)` 一个 microtask；启动 15s 内提交的第一条 prompt
  会在 `snapshot`/`gateStop` 仍为空时放行，绕过 1% 强制停止。
- `publish` 在 hint 为空时写 `""` 而不是 `undefined`。`setStatus(key, undefined)` 会删掉 key，等网络返回后
  重新插入就排到 `pi-rewind` 后面，提示跑到 checkpoint 右侧，且每次 hint 由无到有都会重新插到末尾、位置翻转。
  空串让 key 从 `session_start` 起就存在且位置不变，渲染时空串被跳过。

停止是粘性的：一旦某个窗口触发，后续用户提示都会重新读额度，只有该窗口恢复到 >=85% 才放行。
其它窗口即使更低也只能替换当前 stop，不能绕过恢复阈值。非交互输入源（RPC、扩展、webui 的后台消息）
不经过闸门，避免内部消息被额度检查拦截。停止不改动 `/retry` 的重放语义：它和其它提示一样，
在恢复前被拦下，恢复后照常执行。

## Alternatives considered

**在 `usage-checks.ts` 里加常驻轮询**。否决理由：reader 是 `/usage` 的只读点查路径，带 15s 超时；
把后台状态塞进去会让命令和页脚共用一份可变状态，失败与取消的处理互相污染。

**修改 pi-rewind 的 footer 文案**。否决理由：yast 明确只占用 checkpoint 旁边的空位，不改 pi rewind；
状态栏本来就是多 producer 的通道，新增一个 key 不需要动另一个模块。

**让 `before_agent_start` 返回消息来阻止运行**。否决理由：那个事件在 prompt 已经入队后才发，而且只能改写
system prompt，没有 cancel 语义；`input` 事件的 `handled` 才是提交前拦截的既有契约。

**恢复阈值用 100%**。否决理由：订阅额度有缓存与结算延迟，精确等于 100% 的窗口很少出现；
按 yast 的确认改成 85%。

## Consequences

- 普通提示不额外等网络请求：只有闸门激活时，提示才触发一次重新检查作为恢复尝试。
- 额度读取失败时保留上一次快照，不阻断 agent；网络请求和 15s 超时规则与 `/usage` 一致。
- 停止状态只存在内存里，进程重启或 `/new`、`/reload` 后清空，需要下一次检查重新触发。
- 展示与检测用两套排序，是刻意区分「哪个窗口最接近空」和「哪个窗口决定能否继续」，不是笔误。
- base/minimal 构建不启用这个模块（它们没有 pi-ui 页脚），full 构建包含。

## Testing

- `packages/coding-agent/test/quota-guard.test.ts`：展示阈值与排序、grok 排除、usedPercent 换算、
  1% 停止与隐藏、resetAt 分钟数、85% 恢复阈值、stop 切换。
- `packages/coding-agent/test/quota-guard-module.test.ts`：页脚写入、提示时复用缓存、
  停止时拦下提示、恢复后放行、非交互输入源透传；两处时序回归：启动检查未结算前提交 prompt 仍被 1% 停止拦下、
  `quota` key 在 session_start 同步占位且位置不随 hint 变化。
