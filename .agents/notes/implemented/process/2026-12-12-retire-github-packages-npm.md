# Agent Note: 停止向 GitHub Packages 发布 CLI

Status: implemented

## Problem

`v20261212` 的 npm 任务仍然打包 `@nekosekaimoe/nanopi`。仓库转移到 TheAperLab 后，`actions/setup-node` 按新所有者配置 registry，旧作用域的发布请求落到 npmjs 并报 `ENEEDAUTH`。GitHub Release 和 GHCR 镜像沿各自的流程完成了发布。[失败日志](https://github.com/TheAperLab/nanopi/actions/runs/48986120826/job/150670937545)

## Decision

正式版和 nightly 的 GitHub Actions 都停止发布 CLI npm 包。GitHub Release 与 AtomGit 从各自的构建任务取得 bundle 和 Debian 包，GHCR 从同一批 bundle 构建镜像。安装文档将原 npm 用户引导到 `install.js` 或 Debian 包，并提供旧版全局 npm 安装的卸载命令。

这项决定接替[引入 GitHub Packages 和 GHCR](../feature/2026-10-26-github-packages-npm-and-ghcr.md)中的 npm 发布部分。

## Alternatives considered

- 修正 registry 并保留旧包名。现有安装命令可以继续工作。这条路径要求正式版和 nightly 各做一次 npm 专用构建，并保有旧作用域的写权限。
- 改用仓库当前所有者的作用域。发布配置可以跟随仓库。现有用户必须更换包名，项目仍需维护两条 npm 发布任务。

## Consequences

正式版和 nightly 各少一次 npm 专用构建。通过 npm 安装的用户需迁移安装渠道才能取得后续版本。

用 `pnpm run check:workflows` 检查工作流语法和任务依赖。正式版的 Release、GHCR、AtomGit job 以及 nightly 的镜像和 AtomGit job 都从各自原有的构建路径取得产物。
