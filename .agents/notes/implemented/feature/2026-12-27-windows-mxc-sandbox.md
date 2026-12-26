# Agent Note: Windows MXC ProcessContainer 沙箱

Status: implemented

## Problem

Windows 上的 `/sandbox` 没有进程级后端。即使装了 Git Bash，现有的 `/bin/sh -c` 包装也无法启动原生 Windows 沙箱。仅检查 `bash.exe` 是否存在同样不够。例如 Git Bash 可能启动成功，但在容器内执行管道时无法创建子进程。

## Decision

- Windows 默认使用 `mxc`。`/sandbox on` 在保存前检查 Windows 版本下限、`wxc-exec --probe` 的 `base-container` 结果和容器内的 shell 冒烟命令。Windows 版本号缺少累积更新修订号时，由原生探测确认所需功能。加载已保存的配置时同样检查，失败时阻止两个模型 shell 工具运行。
- MXC 使用稳定的 `1.0.0` ProcessContainer 策略。工具请求通过 `--config-env` 传给执行器，应用在策略中显式设置环境、路径和网络权限。执行器所在目录必须在可写范围之外。超时和取消终止执行器，Windows 在其 Job Object 关闭时处理进程树。
- Bash 候选顺序是 MSYS2、Cygwin、带 MSYS 的 MinGW、Git Bash。显式 `shellPath` 优先。PowerShell 独立探测。Bash 都失败时，模型从 `powershell` 工具获得可用的 shell，工具的 PowerShell 语法、权限提示和输出处理仍由原来的工具定义负责。
- 探测临时目录的清理也在预检的错误边界内。清理失败时，预检返回 MXC 不可用，已保存的配置仍会安装阻止执行的后端。
- PowerShell 的编码命令行或执行器的配置环境变量达到 Windows 长度上限时，MXC 把脚本写入本次调用的临时目录，命令行只携带加载脚本的短命令。脚本与临时目录一同清理。

Unix 包装和原有沙箱范围记录在 [沙箱范围与 HOME](../bug-fix/2026-12-27-sandbox-scope-and-env.md)。

## Alternatives considered

- **使用 MXC Node SDK。** 它有直接的 stdio 和进程句柄 API。Windows 原生 stdio 要求 Node 24.21+ 或 26.8+，而 nanopi 支持从 Node 24.0 开始。外部执行器提供相同的原生隔离，无需提高产品的 Node 版本门槛。
- **把 PowerShell 当成 `bash` 的可执行文件。** 这样可以沿用一个工具注册，但会给 Bash 源码换成另一种解释器。保留两个工具的语法契约，使用同一个后端 id 分别分派执行。
- **总是把 PowerShell 脚本写到磁盘。** 实现可以只保留一种传输，但短命令本来就能在参数里完成。仅在编码结果会超过 Windows 限制时写脚本，普通命令和探测无需额外文件。

## Consequences

Windows 用户自行安装 MXC 执行器。兼容性取决于 Windows 更新和本机 shell，可从 `/sandbox` 状态看到探测后可用的工具。MXC 的网络策略限制进程直接联网，宿主服务仍有独立的网络权限。`packages/extra/test/mxc.test.ts` 模拟执行器和文件操作，覆盖版本判定、候选探测、清理异常、长脚本和取消。Windows 原生行为需要在支持的机器上验证。

模式切换时的 PowerShell 回退见[会话独立恢复工具](../bug-fix/2026-12-27-minimal-session-tools.md)。
