# Agent Note: 隔离子代理的分支合回主树前先过自检

Status: implemented

## Problem

`pi-subagent-mini` 的 `isolated: true` 给子代理开一棵 git worktree、一条
`subagent/<jobId>` 分支，删树和合并都由工具负责，模型不碰路径。但 job 状态是
`completed` 时，`removeWorktree` 的动作是：

```
git worktree remove --force <tree>
git worktree prune
git merge --no-edit subagent/<jobId>
```

合并是整段 accept。三种后果都真实存在：

- 子代理在树里留下未提交改动。改动不在分支上，`merge` 带不走，紧接着的
  `worktree remove --force` 把它一起删掉，父子两边都没有痕迹。
- 子代理提交了没过 `pnpm run check` 的半成品，分支照样落进主树，主树在类型检查
  或构建上是坏的。
- 父 agent 想知道这次合了哪些文件。拿不到：合并黑箱，没有清单。

同时 `removeWorktree` 的注释写着「a failed or abandoned job drops the branch
instead, so a half-finished tree never lands in the main checkout」——失败路径成立，
完成路径全盘 accept，注释承诺的防线只覆盖一半。

## Decision

合并之前的检查实现在 `packages/coding-agent/src/modules/pi-subagent-mini/src/worktree.ts`
的 `mergeWorktree`：

- `git status --porcelain` 在主 checkout 上必须为空。否则 `merge` 会把父 agent 未提交
  的改动混进子代理的提交里，冲突时还没人知道自己踩了两份改动。
- 子工作树即使没有新提交也必须干净。检查前后都核对分支、提交和工作树状态，
  防止格式化工具改写源码后，检查通过的内容与合入的提交不同。
- 在子工作树运行 `pnpm run check`，没有 `package.json` 时跳过。检查后重新确认
  主工作树依然干净、提交没有前进，再按检查过的提交 ID 合并。
- 改动文件清单（`git diff --name-status HEAD <branch>`）进报告，父 agent 读到的是
  「合了什么」，而不是「合了」。

任一条不满足就**不合并**：保留 worktree 和分支，`worktree.kept = true`，原因写进
`worktree.report`，由 `withWorktreeReport` 附到子代理报告的末尾：

```
worktree not merged (subagent/sa-1 at /tmp/.repo-subagent-sa-1):
the repository's check command failed on this tree:
...
```

用 `git rev-list -1 HEAD..<commit>` 判断是否有独立提交。Git 查询异常会进入报告，
等待者仍然能收到结果。清理时让 Git 拒绝删除有未提交改动的工作树。移除成功后，
已合并的分支用 `-d` 清理，主动放弃的任务仍用 `-D`。

## Alternatives considered

在主工作树执行检查能验证父任务当前的代码，但合并前那里缺少子任务的提交，
无法验证即将合入的内容。子工作树的检查也有边界，主分支已经分叉时，
它不能验证最终合并结果。

**校验失败就丢弃分支，只把原因报告给父 agent。** 最强理由是"不合并"已经达到了
安全目标，留着分支只是垃圾回收的负担。否决：这正是当前缺陷的镜像——父 agent 拿到
一句「没过检」却拿不到代码，只能重新派活。保留树和分支让父 agent 可以进去看、
修、或者自己决定 `git branch -D`；代价是磁盘上多一棵树，而它出现在报告里，跑不掉。

**把自检做成 `isolated` 的选项（`verifyIsolation: true`）。** 否决：默认关等于默认
留着缺陷，默认开等于多一个没人会关的开关。自检不是偏好，是这条路径上唯一一道闸。

**自检失败就把 job 状态改成 `failed` 而不是 `completed`。** 否决：子代理确实完成了
它自己的任务，产出只是没落地。把"没合"混进"失败"会让 `dependsOn` 把下游判成
`blocked`，而下游其实可以基于这份未落地的产出继续判断。报告里说清楚就够。

## Consequences

- 子代理的未提交改动不再被静默删除：树留着，路径写在报告里。
- 父 agent 每次都能读到「合了哪几个文件、闸过了没过」，`action: "wait"` 与
  `action: "status"` 都带上这段，`details.worktree` 里也有同样的 `report`。
- 一次成功的合并现在会跑一次 `pnpm run check`，在 nanopi 仓库里是几十秒。隔离
  子代理本来就比共享工作区贵，这笔开销买的是"主树不会因为子代理的提交变坏"。
- 主 checkout 脏的时候，隔离子代理的产出会停在分支上不落主树。这是有意为之：
  多会话同时改不同文件时，`merge` 一旦把别人的未提交改动卷进去，ABORT 之后
  谁的工作都不完整。
- 非 git 目录、非 JS 仓库的行为分别是「保留树并说明」和「跳过闸」，不会被拒绝
  到无法使用。

## Testing

`packages/coding-agent/test/subagent-lifecycle.test.ts` 模拟 Git 查询失败、未提交文件、
检查写回、分支移动和清理失败，同时检查等待者能收到报告。

`packages/coding-agent/test/suite/regressions/subagent-session-and-worktree.test.ts`
新增 `subagent worktree merge self-check` 一组：干净树 + 过检的分支合入并给出
`A<TAB>file` 清单、主 checkout 有未提交改动时拒绝并保树、check 失败时拒绝并保树、
无 `package.json` 时按 `skipped` 合入。`kill` 路径保持不合并、不留分支的原行为，
也有用例钉住。
