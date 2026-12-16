# Agent Note: Antigravity 请求头版本与登录 scope 跟随 agy CLI 1.5.27

Status: implemented

Ref: shinytale/agent/nanopi#1031

## Problem

Issue #1031 要求按 `pi-antigravity-bridge` 更新 agy 请求头和登录。该 bridge 本身不直连
Cloud Code：它 spawn 官方 `agy` CLI（`agy acp` / stream-json）并让进程各自 OAuth。因此
「按上游更新」落到 nanopi 这个直连客户端上，就是对标它包装的官方 CLI。核对当前 CLI
（1.5.27，2026-12-09 发布，与 issue 同日）后有两处漂移：

1. 客户端版本头停在 `2.24.0`。Cloud Code 只校验 2.23.0 下限，所以请求不会被拒；但
   版本串是与原生客户端之间唯一还在漂移的身份字段，且当前 CLI 内嵌的 version→execution_id
   兼容表已经到 `2.39.0`。
2. 登录 scope 停在三项（`cloud-platform` / `userinfo.email` / `aicode`）。当前 CLI 的
   `agy acp --login` 实抓 URL 申请七项，多出 `userinfo.profile`、`cclog`、
   `experimentsandconfigs` 和 `openid`。这四项在 2026-11-26 的 #825 对齐里被当作「官方已不
   申请」删掉，但当前 CLI 又恢复了它们。

两处都不影响功能正确性（版本过下限即可，OAuth token 只带已授予 scope），但会在服务端看到
一个与原生客户端不同的身份与同意页，正是这类直连适配长期累积的漂移。

## Decision

- `packages/ai/src/api/antigravity-request.ts` 的 `ANTIGRAVITY_VERSION` 从 `2.24.0` 抬到
  `2.39.0`，也就是当前 CLI 内嵌兼容表里的最高版本。它同时喂 `User-Agent`、
  `X-Client-Version` 和 `X-Goog-Api-Client`，一处改动三条头对齐。`2.23.0` 下限注释保留。
- `packages/ai/src/auth/oauth/antigravity.ts` 的 `SCOPES` 改成当前 CLI 实抓 URL 的七项，
  顺序照抄：`cloud-platform`、`userinfo.email`、`userinfo.profile`、`cclog`、
  `experimentsandconfigs`、`aicode`、`openid`。
- `packages/ai/test/antigravity-oauth.test.ts` 断言完整 scope 串；transport 测试本就断言
  导出的 `ANTIGRAVITY_VERSION` 常量，无需改字面量。

## Alternatives considered

- **版本只抬到一个已知能跑的值（如 2.24.0 不动），因为服务端只卡下限**：这是当前行为，
  功能上没错，但代价是身份头长期落后原生客户端。上游每次跟版都要重新判断一次「这次要不要
  抬」，而抬到 CLI 内嵌的最新值是零成本的机械对齐，选它。
- **让版本随运行时环境/平台动态生成**：`User-Agent` 里的 `darwin/arm64` 也是固定的，理论上
  可以按 `process.platform`/arch 拼。但这台 backend 只认版本下限，且 nanopi 跑在 Linux 上也
  一直在发 `darwin/arm64` 且工作正常；把它改成动态属于另一类变更，没有实抓证据表明服务端
  按平台分流，本次不碰，避免把一次对齐扩大成身份重写。
- **保留窄 scope，只补 `openid`**：窄 scope 是 #825 当时的正确结论（对照的是 2026-09-03 的
  ACP RC01 抓包），但当前 1.5.27 的实抓 URL 明确申请七项。只补一项仍是“半对齐”，同意页
  依旧不同，且拿不到 `cclog` 等 flag 对应的请求能力；既然权威来源是同日 CLI，就照单全收。

## Consequences

- 推理请求的身份头版本从 2.24.0 变 2.39.0；登录同意页从三项扩到七项。旧凭据的 refresh
  不受影响（token 端点不重申请 scope），但用户下次重新 `/login antigravity` 会看到更多授权项。
- 客户端版本和 scope 都是从 CLI 抓出来的快照值，CLI 再换代会再次漂移；CHANGELOG 与代码
  注释都标了来源版本（1.5.27 / 2026-12-09），下次跟版按同一方法重抓即可。
- 验证：`packages/ai` 下 `antigravity-oauth.test.ts` 与 `antigravity-transport.test.ts`
  共 10 项通过；全仓 `pnpm run check` 退出码 0。未在真实 Cloud Code 账号上发起请求或完成
  OAuth（本环境无凭据），依据是官方 CLI 的实抓 URL 与内嵌版本表。
