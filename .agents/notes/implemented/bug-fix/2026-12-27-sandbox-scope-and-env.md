# Agent Note: 沙箱范围与 HOME 语义对齐，修正配置与提示漂移

Status: implemented

## Problem

`/sandbox` 的文档、注释与实际行为出现多处漂移：

1. `describeSandboxCall` 和 `SECURITY.md` 声称 `powershell` 也在沙箱内、网络被切断；实际上 `AgentSession` 只给 `bash` 工具传了 `operationsProviders` / `operationsProvider`（`packages/coding-agent/src/core/agent-session.ts`），`powershell` 本地运行却会收到 `network blocked by sandbox` 提示。
2. 注释称 `HOME` 覆盖由 launcher 自己完成（`--setenv` / Seatbelt profile），但 Seatbelt profile 无法设置环境变量，`sandbox-exec` 也没有 `--setenv`，导致 macOS 下 `$HOME` 仍是真实 home，而 `packages/coding-agent/docs/containerization.md` 声称 `$HOME` 是 `<agentDir>/sandbox`。
3. `normalizeExtraSettings` 只把 `undefined` 视为未配置，JSON 里的 `"sandbox": null` 会被 `normalizeSandboxConfig(null)` 规范化成开启默认沙箱，与 `saveExtraSettings({ sandbox: null })` 的“删除即关闭”语义相反。
4. `/sandbox off` 只删除全局配置，却在项目级 `.nanopi/extra/settings.json` 仍有 `sandbox` 块时照样提示 `Sandbox off; shell commands run unsandboxed`。
5. 注释称调用方保留 timeout 处理、`execInLocalShell` 只在非会话场景使用；实际上会话内沙箱 backend 传的就是 `execInLocalShell`（`packages/extra/src/extension.ts`），它不实现 `timeout`、不做进程树 kill。

## Decision

- 沙箱边界固定为模型发起的 `bash` 工具：`SECURITY.md`、`packages/coding-agent/docs/containerization.md`、`packages/coding-agent/docs/modules.md` 以及 `packages/extra/src/extension-api.ts`、`packages/coding-agent/src/core/modules/types.ts` 的注释统一写明只有 `bash` 经 session backend registry 路由；`describeSandboxCall` 只对 `bash` 返回断网提示。
- `createSandboxedBashOperations` 调用 `exec` 时传 `{ ...call, env: { ...call.env, HOME: home } }`，使 `sandbox-exec` 通过继承 env 获得沙箱 `HOME`（bwrap 的 `--setenv HOME` 保留）。
- `normalizeExtraSettings` 用 `record?.sandbox == null` 把 `null` 与 `undefined` 同等视为未配置，因此项目文件写 `"sandbox": null` 可以关闭全局沙箱。非 null 的项目 `sandbox` 仍整体替换全局块且不检查 project trust，该事实与风险写进 `packages/coding-agent/docs/containerization.md`。
- `/sandbox off` 复用 `sandboxStatusLine()` 输出实际生效状态（`Sandbox: ...`），不再硬编码 off 文案。
- `execInLocalShell` 与 `createSandboxedBashOperations` 的注释如实说明 `timeout` 不由当前执行器实现、abort 只 SIGKILL 直接子进程；`packages/coding-agent/docs/containerization.md` 同步写明该限制以及 bwrap 默认不 bind 宿主 `/tmp`、默认沙箱 home 不自动创建等细节。Windows 无后端及替代隔离方式也在该文档写明。

无人值守 fail-closed 决策见 [auditable-usage-pricing-snapshot](../feature/2026-11-24-auditable-usage-pricing-snapshot.md)。

## Alternatives considered

- **把 `powershell` 也接入 `registerBashOperations` 沙箱 backend。** 最强理由：`SECURITY.md` 已承诺覆盖 `powershell`，给 `powershell` 传 `operationsProviders` 看似改动很小。否决理由：`createSandboxedBashOperations` 固定用 `/bin/sh -c` 解释命令，PowerShell 语法交给 `/bin/sh` 会直接解析失败；因此改文档与提示对齐 `bash` 边界，而不是强接路由制造运行损坏。
- **为让沙箱 `timeout` 生效，让 `extra` 直接调用 coding-agent 的本地 bash backend。** 最强理由：原注释承诺 timeout 与进程树 kill 和内置工具一致。否决理由：`packages/extra` 刻意不依赖 `@nanopi/pi-coding-agent`（避免 build-order cycle，见 `packages/extra/src/extension-api.ts` 顶部注释），`SandboxRunnerOptions.exec` 的设计就是注入执行器回调；本次只修一致性，不在 `packages/extra` 新写一套 timeout/进程树实现。
- **把项目级 `sandbox` 纳入 project trust 或改成深度合并。** 最强理由：未信任仓库可用 `allowNetwork: true` 放宽全局网络策略。否决理由：`loadExtraSettings` 的 `defaultMode` 等字段同样不做 trust gate，单独改变 `sandbox` 的信任/合并语义超出本次一致性修复范围；先如实写明覆盖规则与风险，留待单独决策。

## Consequences

- `describeSandboxCall(config, "powershell")` 返回值从提示字符串变为 `undefined`（导出函数返回值变化，但原值描述了不存在的沙箱保护）；`powershell` 调用不再弹出虚假的断网通知。
- macOS 沙箱内 `$HOME` 指向沙箱 home（目录存在时可写），Linux 行为不变；默认 `<agentDir>/sandbox` 仍需用户自行创建，`packages/coding-agent/docs/containerization.md` 已说明。
- 回归测试位于 `packages/extra/test/sandbox.test.ts`（`sandbox: null`、两种 launcher 的 `HOME` env、bash-only `describeSandboxCall`）与 `packages/extra/test/guard-switch.test.ts`（项目/全局 `sandbox` 覆盖与 `/sandbox off` 提示）。
- 沙箱内 `bash` 的 `timeout` 不生效、项目 `sandbox` 不经 project trust 检查这两项运行时行为本次未改，只在注释与 `packages/coding-agent/docs/containerization.md` 中明确记录。

后续 [Windows MXC 沙箱](../feature/2026-12-27-windows-mxc-sandbox.md) 增加了独立的 PowerShell 路由和进程终止机制。这里的 Bash 范围和执行器限制仍适用于 Unix 后端。
