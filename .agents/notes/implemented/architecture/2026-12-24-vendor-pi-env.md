# Agent Note: 引入 pi-env 远端执行源码

Status: implemented

## Problem

远程工作区需要读写远端文件，也需要让取消操作结束远端命令的子进程。例如 `pnpm test` 启动多个进程后，关闭本机 SSH 客户端无法确认这些进程已退出。nanopi 的 Bash 后端接口已有流式输出，但进程清理要在命令运行的机器上完成。

## Decision

`packages/coding-agent/src/modules/pi-env` 保存上游 Pi v1.3.0 的 TypeScript 客户端、Rust daemon、协议文档和测试。保留上游许可证和提交号，私有包使用独立的 pnpm lockfile。`pi-durable` 的兼容层会引入上游模型 SDK，独立安装让 nanopi 的依赖与发布流程在接线前保持原样。

`cloud --provider local --host user@host` 是接入远程工作区时的入口。上游连接使用 `BatchMode`，首次交互认证由 nanopi 的 CLI 接线负责。OpenSSH 先尝试用户配置和默认身份，再按服务器允许的方法提示密码。认证发生在 TUI 启动前，后续操作复用已认证的连接。

## Alternatives considered

直接依赖 npm 发布的 `pi-env` 能立刻取得各平台二进制。源码纳入仓库提供了适配认证和打包的修改点，也能用同一份上游测试核对改动。

自行用 `ssh` 和 SFTP 做最小后端可以省掉远端二进制。要同时保留 nanopi 的命令取消语义，就需要新增远端进程管理，`pi-env` 已经有这部分实现与测试。

## Consequences

源码和二进制来源分开。用 `pnpm install --ignore-workspace --frozen-lockfile --ignore-scripts` 安装 vendored 包的依赖。用 Cargo 编译 daemon，或将同版本的上游发布二进制通过 `PI_ENV_DAEMON` 交给测试。CLI 认证与远端会话接线是后续工作。

用上游发布的 Linux arm64 daemon 验证时，文件操作、命令执行和本机 SSH 测试通过。伪终端输入顺序测试在单独运行时通过，合跑时出现重复输入片段。后续接入伪终端时需要复核 `packages/coding-agent/src/modules/pi-env/test/terminal.test.ts`。
