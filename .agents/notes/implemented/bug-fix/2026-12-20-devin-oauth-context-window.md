# Agent Note: Devin OAuth 上下文窗口取账号目录值

Status: implemented

## Problem

Devin 的 SWE-2 Flash Medium 模型目录报告 262,144 tokens，NanoPi 用内置的 200,000 计算上下文和压缩阈值，发给聊天接口的输入上限又固定为 128,000。三处需要使用同一个窗口，才能让界面显示的空间和发送请求时的预算对应。

## Decision

沿用 [Devin 账号目录](../feature/2026-12-04-devin-account-catalog.md) 的登录与刷新流程。`GetCliModelConfigs` 的模型项提供 `max_tokens`，缺省或为零时从该项的 `ModelInfo.max_tokens` 读取。有效窗口按启用的 selector 写入 OAuth 缓存，模型读取默认可用档位的窗口。没有窗口的缓存和未取得目录的登录使用内置值。模型列表、会话选择和恢复都采用已加载的账号模型，输入上限从同一个 `contextWindow` 编码。

## Alternatives considered

- 在内置表里给 SWE-2 Flash 写 262,144，离线就能修正当前显示。账号接口的值以后变化仍要修改源码，已有账号刷新流程可以直接取得新值。
- 每次发送前再查询目录，请求可以始终拿到最新窗口。上下文压缩和界面都在发送前使用模型窗口，等到请求编码时更新来不及同步，还增加每轮的查询。

## Consequences

登录和模型刷新复用同一次目录查询。离线使用该账号上次保存的窗口。旧缓存需要一次成功的模型刷新才有窗口值。

## Testing

只读查询实际 Devin 账号确认 `swe-2-flash-medium` 返回 262,144。`packages/ai/test/devin-catalog.test.ts` 覆盖两处字段和离线恢复，`packages/ai/test/devin-provider.test.ts` 覆盖登录到聊天请求编码，`packages/coding-agent/test/list-models-quota.test.ts` 覆盖按名称选择缓存模型。
