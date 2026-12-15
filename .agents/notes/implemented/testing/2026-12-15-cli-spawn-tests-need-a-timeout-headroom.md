# Agent Note: Spawned-CLI 测试需要跨过 30s 默认超时的预算

Status: implemented

## Problem

PR #1113 的 check 流水线（构建 `cnb-m5s-1k9sgg6hj-002`，4c8g）里，
`packages/coding-agent` 的 `vitest --run` 有两条用例超时：

- `packages/coding-agent/test/session-file-invalid.test.ts` — `prints a friendly
  error and preserves non-session file content`
- `packages/coding-agent/test/stdout-cleanliness.test.ts` — `prints plain --help
  to stdout when stdout is redirected`

两条都是 `TestTimeoutError: Test timed out in 30000ms`，被 vitest 的全局
`testTimeout: 30000`（`packages/coding-agent/vitest.config.ts`）掐掉。PR 没有改这
两个文件，也没有改被它们跑的 `src/cli.ts`；改动只在 `main.ts` 的 `webui -p 0` 分支
和插件壳里。

这两条用例不是普通单测：它们 `spawn` 一个完整 CLI 进程
（`node --import ts-import.mjs --import scripts/source-resolver.ts src/cli.ts`），
而这条启动路径要 load 整个 coding-agent 的模块图。本机（8 核）单跑约 2.1s；CI 上
`pnpm recursive run` 让五个包的 vitest 同时抢 4 个 CPU，`import` 占 vitest 归因
时间的 68%（`Import 1747 modules were evaluated 6631 times`），一次 CLI 冷启动就
被拉到几十秒，30s 预算不够。

同类的 CLI 用例已经各自付过这笔钱：`packages/coding-agent/test/models-json-error-diagnostic.test.ts`
的四条和 `packages/coding-agent/test/webui-provider-account-add.test.ts` 的三条都写了
`}, 60_000)`，`packages/coding-agent/test/startup-session-name.test.ts` 的
`runCli` 还自带 `10_000` 的 `SIGKILL` 兜底（这一条 main 已经自己修了，见
`.agents/notes/implemented/bug-fix/2026-12-15-startup-session-name-kill-deadline.md`：
兜底提到 `60_000`、用例预算 `90_000`、超时改为 reject）。漏掉的是同一批里没写预算
的那几条。

## Decision

对 spawn CLI 的用例显式给第二个参数 `60_000`，与已经这么写的那批保持一致：

- `packages/coding-agent/test/stdout-cleanliness.test.ts` 两条。
- `packages/coding-agent/test/session-file-invalid.test.ts` 一条。
- `packages/coding-agent/test/session-id-readonly.test.ts` 里
  `does not persist a custom ID for metadata commands` 一条，它用同一个 `runCli`。
- `packages/coding-agent/test/startup-session-name.test.ts` 那条的兜底与预算是 main
  一侧的 `bug-fix/2026-12-15-startup-session-name-kill-deadline.md` 定的（`60_000` 兜底、
  `90_000` 预算），这里不再重复改，合并时按 main 的取值保留。

断言一条没放宽：仍在验「stdout 里有 Usage、stderr 里没有」「错误信息不出现堆栈」
「非 session 文件内容不被改写」。改的只是「等这个子进程多久算失败」。

不放宽全局 `testTimeout`，也不把这几条挪出测试：全局从 30s 提到 60s，等于让所有真
挂死的用例多占一倍 CI 时间；而这几条是唯一能证明 CLI 输出通道干净的地方。

## Alternatives considered

- **把 `vitest.config.ts` 的 `testTimeout` 从 30000 提到 60000**：否。全局预算是一
  张网，提到 60s 会让所有真挂死的用例多烧 30s，也掩盖了下一个真的慢下来的用例。
  需要额外预算的一直是这几条 spawn CLI 的，就在这几条上写。
- **把 CLI 用例改成进程内调用 `main()`**：否。`packages/coding-agent/test/session-id-readonly.test.ts`
  的其它用例就是这么写的，但这两条验的正是**跨进程的 stdout/stderr 分离**——
  `--output json --help` 要把 help 送到 stderr 而不是 stdout。进程内调用测不到 fd 层面。
- **预构建 `dist/cli.js` 再 spawn**：否。CI 的 test 阶段跑在 `pnpm run build` 之
  后、`dist` 已经存在，但用例读的是 `src/cli.ts` 走 `source-resolver`；换成 dist 要
  求本地先构建，`pnpm exec vitest --run test/x.test.ts` 这种单跑就失效了。
- **在 `runCli` 里给子进程设 `timeout` 而不是给用例设预算**：否。子进程超时只能
  杀掉进程，用例仍然会在 30s 被 vitest 掐掉，报的是同一条 `TestTimeoutError`。

## Consequences

- 四条用例（含超时的那三条）在 4c8g、五包并跑的 CI 上有了两倍余量；本机单跑（~2s）不受影响。
- 代价是这几条用例万一真挂死，要 60s 才报错而不是 30s。CI 只有这几条，可接受。
- 漏掉的同类用例下次还会漏：判据是「这个 `it()` 里 spawn 了完整 CLI 进程吗」，
  不是文件名。新增 CLI 用例时照这批写 `}, 60_000)`。
