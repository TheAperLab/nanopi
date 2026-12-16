# Agent Note: PR 检查按改动文件类型分流

Status: implemented

## Problem

Issue #1073 指出 CNB PR 的 `check` 流水线（#1065 引入）对所有 PR 一律跑完整
`pnpm run build` / `check` / `test`。这与 GitHub `checks.yml` 的既有口径不一致：

- 只改 `.yml` / `.yaml` 的 PR 应该做 YAML/JSON 语法检查；GitHub workflow 另走
  `scripts/lint-workflows.mjs` 的 actionlint + shellcheck。
- 只改 `.js` / `.mjs` 的 PR 应该走 biome，不需要 typecheck/build。
- 只有改 `.ts` 的 PR 才需要完整 build/check/test。

一律全量跑既慢，又让工作流语法错误在耗时的 build 之后才暴露。

## Decision

`.cnb.yml` 的 `pull_request` check 流水线在装完依赖后只跑一个入口：
`node scripts/check-pr-changes.mjs`。入口从 PR 源提交与目标提交取三点 diff，
按扩展名分流：

- `.yml` / `.yaml`：`yaml.parseDocument` 做语法/重复键检查（等价于 JSON 语法检查）；
  `.github/workflows/*` 再交给 `scripts/lint-workflows.mjs`。
- `.js` / `.mjs` / `.cjs` / `.jsx`：用 `scripts/biome/js-config.json` 跑 biome。
  这份配置只 include JS 类扩展名，绕开根 `biome.json` 只覆盖 `packages/*/src/**/*.ts`
  的限制；不复用 `--config-path` 之外的方式，因为显式传入被 `files.includes` 排除的
  文件会被 Biome 静默跳过。
- TypeScript：执行原来的 build / check / test 三步。删除或重命名源文件也能让导入失效，因此旧路径参与判断。
- 其他文件（文档等）不触发上述检查，入口直接通过。

分流判定抽到 `scripts/pr-changes-route.mjs`，入口脚本只负责执行。这样单测能验证
路由决策，不必真的跑 build 或改动生产配置。`PR_CHANGED_FILES` 环境变量让测试
跳过 git diff。CI 用 `PR_BASE_REF` / `PR_HEAD_REF` 指向 CNB 的目标/源提交。
Git diff 以 NUL 分隔状态和路径，保留包含空格和非 ASCII 字符的文件名。旧路径只参与完整检查的判断，文件级检查器读取新树里存在的路径。

## Alternatives considered

- **一个 job 里用 shell `case` 判断扩展名**：CNB 只给 commit SHA，没有改动文件列表
  环境变量；要自己 fetch + diff。脚本里做比 shell 里拼 `git diff | grep` 更可测，
  且能复用同一份文件列表给三种检查器。
- **每种文件类型开一个 CI job**：`build-check-test` 是 ruleset 的必选检查，多开 job
  会引入新的必选 check-run，改 ruleset 才生效；同一构建里多 pipeline 还会让失败通知
  重复。保留一个 `check` pipeline 更符合现有门禁。
- **把 JS/MJS 加进根 biome.json 的 includes**：那会让 `pnpm run check` 的既有范围
  扩大到整个 scripts 目录，一次把仓库里已有的 `.mjs` 全纳管，超出 #1073 的改动范围。
- **用 `biome check --changed`**：它按 VCS 改动的语义筛选文件，但同样受根配置的
  `files.includes` 限制，且无法明确把 PR 的 base/head 传进去。

## Consequences

- 只改文档的 PR 不再等 build/check/test；只改 workflow 的 PR 会得到 actionlint +
  shellcheck，而不是被无关的类型检查挡住。
- 依赖安装仍在分流之前：所有分支都需要 node_modules（`yaml`、wasm、biome）。
  系统依赖也仍在前面，保持入口脚本只读、不做环境准备。
- JS/MJS 的 biome 使用独立配置，格式口径（tab/3/120）与根配置一致；规则集保持
  `recommended`，没有引入新规则。
- 路由脚本依赖 `PR_BASE_REF` / `PR_HEAD_REF` 指向可 fetch 的提交；ref 缺失时
  `git diff` 报错并让检查失败，不会静默跳过。

## Verification

- `node --test scripts/check-pr-changes.test.mjs scripts/lint-workflows.test.mjs` 覆盖文件类型分流、源码删除、改名与工作流语法检查。
- `node scripts/lint-workflows.mjs`：当前树通过。
- 手测：改坏的 workflow 触发 shellcheck SC2086；格式错误的 `.mjs` 被 biome 报出；
  文档改动不触发任何重检查。
