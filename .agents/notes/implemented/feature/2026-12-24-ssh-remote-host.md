# Agent Note: SSH 工作区与本地 nanopi 会话

Status: implemented

## Problem

用户在本机运行 nanopi，但需要操作另一台机器上的项目。例如，模型对 `src/main.ts` 发出 `edit` 时，应读取并修改 SSH 工作区中的文件。模型、审批、聊天界面和会话历史仍由本机提供。

## Decision

[SSH 启动与目录解析](../bug-fix/2026-12-31-remote-host-startup.md)支持 `remote-host` 和 `local` 两个名称。`nanopi cloud --provider local --host user@host [--cwd directory] [--password]` 进入现有交互会话。系统 OpenSSH 读取本机 SSH 配置，默认先尝试公钥，再按服务端支持的方式提示交互验证或密码。`--password` 跳过密钥，由 OpenSSH 直接提示认证。恢复命令保留此开关。登录在交互界面启动前完成。工具复用同一个 SSH 连接，连接丢失时工具报告错误，用户重新连接后可用该工作区的会话 ID 恢复会话。

`read` 经 SSH 读取原始字节。`write` 和 `edit` 使用 SCP 上传本机私有目录中的暂存文件。`edit` 在本机计算变更，再把文件上传到目标目录中的私有暂存目录。发布时锁住父目录，校验旧内容版本并原子替换文件。会话按已验证的 SSH 目标、登录账号及远端工作目录存放。工作区的 `bash`、`!`、搜索和语言服务器走 SSH。MCP 条目按配置在本机运行或使用明确授权的 SSH 主机。图片使用本机生成服务，指定输出路径时上传到远端。[SSH 工作区边界与编辑快照](../bug-fix/2026-12-24-ssh-workspace-review.md)

SSH 上的 MCP HTTP 请求通过 Unix socket 进入各自的隧道。`core/http-dispatcher.ts` 从 `undici/lib/` 导入 `Agent` 和 `fetch`，并创建绑定该 socket 的请求调度器。隧道与 MCP 客户端共用这个模块。

## Alternatives considered

- 引入独立的环境运行时可统一多种远端后端。当前只需 SSH 工作区，系统 SSH 和 SCP 已提供登录、复用和传输能力。
- 每次工具调用新建连接实现简单，但会重复认证，也可能在会话执行期间重新提示密码。共享连接让工具看到一致的 SSH 目标。
- 从 `undici` 包入口导入可依赖公开 API。它的 CommonJS 入口会把缓存、重试和 mock 一并带入 `full` 单文件包，同配置实测增加约 152 KiB。

## Consequences

- 本机使用 OpenSSH 9 或以上的 Unix 客户端。远端工具使用 Linux 工作区的 Bash、GNU 文件命令、`flock` 和 `setsid`。搜索与语言服务分别使用远端的 `rg` 和语言服务器。
- 下载单文件上限为 4 MiB。断线或中断本地 SSH 客户端后，远端 shell 命令和已开始的文件发布结果可能未知。SSH 会话仅启用已适配远端工作区的内置模块。
- 按需导入让 `full` 单文件包排除 `undici` 的包入口。导入路径取决于已锁定的 `undici` 版本，类型由 `shims/undici-modules.d.ts` 声明。

## Verification

- `packages/coding-agent/test/cloud-command.test.ts` 覆盖 SSH provider 的参数转发与连接释放。
- 通过回环 OpenSSH 服务验证 SCP、文件工具、并发编辑冲突、shell、stdio 和 MCP HTTP 转发。
- 在 tmux 中启动交互会话，确认 `!pwd` 输出 SSH 工作目录。
- 使用 Unix socket 验证 MCP HTTP 初始化、工具调用、会话头和重定向处理。用 `NANOPI_BUILD_METAFILE_DIR` 检查 `full` 单文件包的输入，确认其中没有 `undici/index.js`。
