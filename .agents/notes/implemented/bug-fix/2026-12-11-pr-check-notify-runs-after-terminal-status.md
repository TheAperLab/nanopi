# Agent Note: PR 失败通知改挂到 check 的 endStages，等终态再判定

Status: implemented

## Problem

PR #1069 把失败通知挂在 `pull_request.target` 的一条普通 stage 上：脚本启动后读一次
`pull_request` 构建的 `pipelinesStatus`，只在 `name === "check"` 的流水线 `status === "error"`
时 @ 作者。但 `check` 要装依赖、build、check、test，耗时分钟级；target 的普通 stage
只装 cnb-cli 就跑脚本，几十秒结束。脚本读状态时 `check` 通常仍是 `pending`，第 76 行直接
exit，最需要覆盖的慢失败（#1074 的 typecheck OOM）反而漏报。评审
#2131275637831053312 指出这个时序竞争。

早前的 [失败信号来源](2026-12-11-pr-failure-notify-status-source.md) 只修正了「读哪条流水线的
status」，没有解决「何时读」；本 note 接管时机与判定来源的结论。

## Decision

通知钩子移到 `check` 流水线自己的 `endStages`（`.cnb.yml` 的 `x-notify-pr-author`），
`scripts/ci-failure-notify.mjs` 只认 `CNB_PIPELINE_STATUS === "error"`。endStages 在 stages
全部结束后才跑，拿到的就是 check 自己的终态，不存在抢跑。脚本删除按 SHA + PR 号找
`pull_request` 构建、读 `get-build-status` 的整段逻辑，构建链接改用 `CNB_BUILD_WEB_URL`。

这个位置能成立，是因为写 PR 评论只需 `repo-notes:rw`：官方文档 `build-in-env.md`
的权限表把 `pull_request` 这类不可信事件也列为默认带 `repo-notes:rw`（评论读写）。
判定不再需要 `repo-cnb-history:r` / `repo-cnb-detail:r`，所以之前「不可信事件读构建历史
会 403」的障碍消失了。`CNB_TOKEN_SCOPE` 对临时令牌无效，不在 job 里申请额外 scope。
`report-failed-check` 的 `endStages` 钩子已从 check 上摘掉（PR 源分支的红只由这里的
作者 @ 通知接管，见 [#1071](2026-12-11-pr-ci-red-ignored-by-issue-reporter.md)）。

## Alternatives considered

- **在 target 的 stage 里轮询 `pipelinesStatus` 直到 check 终态**：能补时序差，但 target
  是另一条构建，脚本要反复调用 `get-build-status`（需要 `repo-cnb-detail:r`），还得处理
  超时与轮询间隔；check 自己的 endStages 天然在终态之后，不需要这些。放弃。
- **用 `cnb:await` / `cnb:resolve` 让 target 等 check 完成**：文档规定 await/resolve 只能
  跑在 `stages`，不能放在 `endStages`；而且协调两条并行流水线的 key 在 PR 场景下没有
  稳定载体。放弃。
- **保留 pull_request.target 的普通 stage，仅把判定换成 endStages 的 status**：status 是
  target 构建自己的，check 红时 target 仍可能 success，信号源不对。放弃。

## Consequences

- check 红时总会在它自己 endStages 里 @ 作者（带工作模式），慢失败不再漏报；绿、
  `cancel`、`pending` 都不动作，同一提交按评论标记去重。
- `pull_request.target` 上不再有 `check-failure-followup` 流水线，少一条短构建。
- 通知脚本不再读构建历史，也就不依赖 `repo-cnb-history:r` / `repo-cnb-detail:r`；
  `pull_request` 不可信事件的令牌默认带 `repo-notes:rw`，写评论不需要额外权限。
- `scripts/ci-failure-notify.test.mjs` 钉住：绿/ pending / cancel 都不调 cnb，红时
  带 `--work-mode` 且任何路径都不调 `stop-build`、不读 `build` 模块。

## Verification

`node --test scripts/ci-failure-notify.test.mjs`：5/5 通过。
