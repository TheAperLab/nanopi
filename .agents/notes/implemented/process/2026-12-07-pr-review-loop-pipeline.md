# Agent Note: PR 自动审查走 pull_request 事件而非评论 @

Status: implemented

## Problem

Issue #1012 要求 PR 新建后有循环审查：发现属实问题就点名作者修，修完再审，直到没问题。
可选入口有两类——在 PR 里 `@CodeBuddy` 触发 `pull_request.comment@npc`，或在 `.cnb.yml`
里用 `pull_request` 事件自动起一条 `npc:go`。

评论入口看着更自然，但有两个硬伤：

- 评论事件由人发起，自动循环还要有人每次新提交后再 `@` 一次；这个仓库已经有「自动开
  Issue `@CodeBuddy`」去接失败构建（2026-10-27 那篇），再让人手动 @ 没解决问题。
- `pull_request.comment@npc` 默认跑在目标分支上，不适用本仓库的 `pnpm install` +
  `pnpm prepare`（hooks 没装在源分支上），作者修完还得先合进去才能审。

## Decision

在 `$` 下新增 `pull_request` 流水线，`npc:go` 的 `userPrompt` 指向 `.agents/prompts/pr-cnb.md`，
并传入 `$CNB_PULL_REQUEST_IID` 等内置变量。已有的 `.agents/prompts/pr.md` 是给 GitHub
slash command 用的，保持原样不动；另建 `.agents/prompts/pr-cnb.md` 承载 CNB 口径的审查流程
（用 `cnb pulls ...`，保留 What it does / Good / Bad / Ugly / Tests 的结构化输出），流水线
只读 `pr-cnb.md`。关键取舍：

- 事件取 `pull_request`（PR 创建 / 重新打开 / 源分支 push），不取 `pull_request.update`：
  后者连改标题和描述都会触发，会多跑一次 nil review，白烧核时。
- 配置挂在 `$` 下，让所有目标分支的 PR 都能触发，不只是 `main`。
- `npc:go` 不配 `role`/`systemPrompt`：这是非评论事件，提示词由 `userPrompt` 提供；
  `role` 只是人格段，替代不了 `userPrompt`。`systemPrompt` 省略走平台默认值，任务约束
  全部写在提示词文件里，避免两份提示词漂移。
- 审查口径沿用 `.agents/prompts/pr-cnb.md` 与 `cnb-code-review` skill：只读 diff 的 `+` 行，
  只报事实性错误；结论用 `cnb pulls submit-review` 提交（`request_changes` / `approve`），
  写进评论区不算完成。没有实据的问题不发。`request_changes` 的 `--body` 以 `@<作者>，` 开头，
  作者取 `cnb pulls get` 的 `author.username`，让评审直接点名作者；不用 skill 里的通用版
  （那版没 @ 人，作者收不到提醒）。
- `pull_request` 是不可信事件，`CNB_TOKEN` 默认只有 `repo-pr:r`；`submit-review` 底层
  `post-pull-review` 要写 PR，必须给 `review pr` stage 显式声明 `CNB_TOKEN_SCOPE: repo-pr:rw`，
  否则每轮审查走到提交评审时权限不足，结论落不到 PR 上。
- 循环由事件关闭：作者推新提交 → 新的 `pull_request` 事件 → 新一轮审查。配置里不设
  「最多 N 轮」的计数器，避免把状态存在第三方系统里；恶意 PR 的烧钱风险由平台的
  `maxCredits` 和评论数上限兜底，这里显式设一个 `maxCredits` 让成本有上界。
  上限取 150：模型换成 `deepseek-v4.1-flash` 后，2026-12-15 走完 10 步流程的 12 轮审查实测
  46~157 次请求、20.9~126.9 积分（`cnb build get-build-ai-audit` 的 `original_milli_credit`）。
  上限 100 时有 8 轮在 `submit-review` 前一步被中止，停在 100.0~102.4 积分，评审结论一条
  没落；150 相对最贵的一轮（126.9 积分）只有 1.2 倍余量。上限不是保证：`cnb-1hd-1k9sg46sb`
  在 150 上限下跑到 136 次请求、154.23 积分仍被中止。

## Alternatives considered

- **只在 PR 里 `@CodeBuddy` 触发**：需要人每次手动提，且 `pull_request.comment@npc` 跑在
  目标分支上，装不了本仓库的 hooks，和 Issue #319 的失败修复回路同一个坑。
- **新增 `api_trigger` + `cnb:apply` 让 agent 触发下一轮**：`cnb:apply` 的适用事件里
  没有 `pull_request`，只有 `pull_request.target` / `pull_request.mergeable` 等；
  而且当前 PR 号无法可靠传给下一轮。用 `pull_request` 事件本身做循环入口更简单，
  不需要额外的触发链路。

## Consequences

- PR 创建或源分支 push 后会自动出现一条 `npc:go` 构建，结果以 CNB 评审结论落到 PR 上。
- 每条 PR 事件都消耗一次 NPC 会话（按云原生开发-CPU 核时 + AI Credits 计费）。
  `maxCredits` 限制单次会话的积分；反复 push 会反复触发，这是循环审查的代价。
  上限设低了不是省钱而是白花钱：被中止的会话照样计费，却因为拿不到评审结论要再跑一遍。
- 流水线用的提示词只维护 `.agents/prompts/pr-cnb.md` 一处；要改审查口径改那个文件，
  不影响 `pr.md` 对应的 slash command。但令牌权限 (`CNB_TOKEN_SCOPE`) 属于流水线配置，
  在 `.cnb.yml` 的 `review pr` stage 上，改审查动作涉及新的写权限时要同步改这里。
