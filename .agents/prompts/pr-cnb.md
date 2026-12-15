---
description: Review a CNB PR with structured issue and code analysis
argument-hint: "<PR-IID>"
---

审查当前仓库的 PR。这是 CNB 仓库，用 `cnb pulls ...` 命令，不要用 GitHub `gh` CLI。
按下面顺序做完，最后一步必须是提交评审结论。

1. 读 PR 页面全文：描述、全部评论、全部提交、全部变更文件。命令：
   `cnb pulls get`、`cnb pulls list-comments`、`cnb pulls list-commits`、`cnb pulls list-files`。
2. 找出 PR 正文、评论、提交信息或交叉引用里提到的关联 Issue，逐个读全文和全部评论
   （`cnb issues get`、`cnb issues list-comments`）。
3. 不切到 PR 分支取 diff。按 `cnb-code-review` skill 的 `references/fetch-diff.md`
   取两端 SHA 并 `git diff --name-only "${target_sha}...${source_sha}"` 圈范围，
   再用同一份三点 diff 读完整变更与必要上下文。只评审 `+` 行里的事实性错误，
   删除行、上下文行、存量问题一律不提。
4. 不改本仓库的 `CHANGELOG.md`：贡献者 PR 不写 changelog，维护者合并时加；
   PR 里已经带上的 changelog 条目也不算评审意见，不评论。
5. 检查 `packages/coding-agent/README.md`、`packages/coding-agent/docs/*.md`、
   `packages/coding-agent/examples/**/*.md` 是否需要改（改了已有功能或加了新功能时通常需要）；
   这一项是给作者的备注，不写进行级评论。
6. 产出结构化审查意见，按下面格式逐段写：

PR: <PR 链接>
What it does:
- ...
Good:
- ...
Bad:
- ...
Ugly:
- ...
Tests:
- ...
Open questions for you:
- ...

没问题时在 Bad 和 Ugly 下明说没有。Open questions 只留阻塞合并决策、需要作者回答的问题；
没有就整段删掉。

7. **提交评审**（本轮最后一个动作）：按 `cnb-code-review` skill 的「提交评审」口径，
   用 `cnb pulls submit-review` 交结论；`--body` 以本文件的写法为准（skill 里是通用版，
   没有 `@` 作者）：
   - 有事实性错误 → `--event request_changes`，`--body` 写成
     `@<作者>，有几点要改，麻烦看一眼。`，其中 `<作者>` 取 PR 作者的 username（见第 1 步
     `cnb pulls get` 结果里的 `author.username`；输入里给的「作者」仅作参考，它可能是昵称）。
     例如作者 username 是 `yast`，则 `--body '@yast，有几点要改，麻烦看一眼。'`；
     username 取不到时写 `@PR作者，有几点要改，麻烦看一眼。`。问题用行级评论（`--comments-path` /
     `--comments-start-line` / `--comments-end-line` / `--comments-start-side right` /
     `--comments-end-side right` / `--comments-body`）一次请求带上。
   - **必须带 `--work-mode`**（仅 request_changes 分支）：`--body` 里的 `@<作者>` 若点名的是
     NPC 作者，平台靠这个标志以工作模式启动它，它才拿到 `repo-code:rw` 推得动源分支；
     不带时 NPC 作者是只读令牌，改完也推不上去（#1035 就是这个坑）。`@` 的是人时该标志无副作用。
   - 没有事实性错误 → `--event approve --body '看过了，没问题。 LGTM'`（不 @ 人，无需 work-mode）。
   只把意见写进普通评论不算完成；结论与行级评论一次请求发出，发出即收工，不再有后续动作。
