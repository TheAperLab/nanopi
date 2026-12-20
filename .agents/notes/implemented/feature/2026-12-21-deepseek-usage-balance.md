# Agent Note: DeepSeek 账号余额查询接入 `/usage`

Status: implemented

Ref #1162

## Problem

DeepSeek 账号登录拿到的是平台账户 token（`x-dsh-auth-token`），花的是 platform 的充值/赠金余额。
`/usage` 此前只查订阅额度窗口，没有 DeepSeek 项，所以账号登录后仍看不到余额。
deepseek-harness 的实现证明同一个 token 能查余额：GET `platform.deepseek.com/api/v0/users/get_user_summary`，
响应信封 `{code, data:{biz_code, biz_data:{normal_wallets, bonus_wallets}}}`。

## Decision

`/usage` 新增 DeepSeek reader，只有账号登录（`auth.headers` 带 `x-dsh-auth-token`）时才查余额：

- 余额是金额而非百分比，塞进 `UsageCheckResult.detail`，`windows` 保持空，避免被 quota-guard 当成
  额度窗口触发 gate；`formatUsageReport` 在无窗口时把 detail 整行打印。
- 钱包数组按平台 schema 校验：`currency` 只允许 `CNY`/`USD`，`balance` 是 decimal 字符串（含
  `0E-16` 这类指数写法），校验失败报错误而不是伪造 0 或静默丢弃。
- 充值余额与赠金余额分开显示，不合并；detail 同时给出平台 `/usage` 和 `/top_up` 链接。
- `biz_code=40003` 转成「账号 token 失效，请重新登录」；缺失的 `biz_code` 与登录侧
  (`packages/ai/src/auth/oauth/deepseek.ts` 的 `requestPlatform`) 保持一致，视为成功；只有
  显式非零 `biz_code` 或非零 `code` 才报业务错误；
  不跟随 redirect、限制响应体大小，沿用 `/usage` 现有的 15s 超时与 abort 信号。
- 平台 origin 与客户端身份头（locale/timezone/bundle-id/version）抽到
  `packages/ai/src/utils/deepseek-account.ts`，登录和余额查询共用，避免两处各写一套头。
  `DEEPSEEK_PLATFORM_ORIGIN` 可覆盖 origin，`DEEPSEEK_CLIENT_VERSION` 可覆盖 `x-client-version`。

## Alternatives considered

**把余额当成 `UsageWindow` 报告。** 会引入 `usedPercent` 语义，金额无法换算成百分比，还会让
quota-guard 误判低额度停止运行。detail 是只读信息，正好匹配。

**在 coding-agent 内重复实现平台客户端头。** 登录已经在 `packages/ai/src/auth/oauth/deepseek.ts` 里
生成 `x-client-*` 头，复制一份容易出现 locale/时区算法漂移；抽公共 util 后两边共用同一实现。

**余额查询失败时显示 0 余额。** 用户会以为账户没钱，掩盖真实错误；现在失败明确报错。

## Consequences

- 只有账号登录的 DeepSeek 用户在 `/usage` 里看到余额；用 `DEEPSEEK_API_KEY` 的用户仍显示
  `not configured`（API key 没有对应平台账户查询接口）。
- 每次 `/usage` / quota-guard 的后台轮询都会多一次 GET；轮询 60s 一次，未登录时不发请求。
- 钱包字段出现新币种或新 balance 格式会让 reader 报 schema 错误，需要同步扩展校验。

## Testing

- `packages/coding-agent/test/usage-command.test.ts` 覆盖正常余额（两种币种、指数写法、赠金分开）、
  未登录不发请求、`biz_code` 缺失视为成功、`biz_code=40003` 的失效提示。
- `packages/ai/test/deepseek-oauth.test.ts` 回归登录流程，确认抽出的公共头没有改变登录请求形状。
