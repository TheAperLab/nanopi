# Agent Note: Windows MXC ProcessContainer 沙箱

Status: implemented

## Problem

Windows 上的 `/sandbox` 没有进程级后端。即使装了 Git Bash，现有的 `/bin/sh -c` 包装也无法启动原生 Windows 沙箱。仅检查 `bash.exe` 是否存在同样不够。例如 Git Bash 可能启动成功，但在容器内执行管道时无法创建子进程。

## Decision

- Windows 默认使用 `mxc`。`/sandbox on` 在保存前检查 Windows 版本下限、`wxc-exec --probe` 的 `base-container` 结果和容器内的 shell 冒烟命令。Windows 版本号缺少累积更新修订号时，由原生探测确认所需功能。加载已保存的配置时同样检查，失败时阻止两个模型 shell 工具运行。
- MXC 使用稳定的 `1.0.0` ProcessContainer 策略。工具请求通过 `--config-env` 传给执行器，应用在策略中显式设置环境、路径和网络权限。执行器所在目录必须在可写范围之外。超时和取消终止执行器，Windows 在其 Job Object 关闭时处理进程树。
- Bash 候选顺序是 MSYS2、Cygwin、带 MSYS 的 MinGW、Git Bash。显式 `shellPath` 优先。PowerShell 独立探测。Bash 都失败时，模型从 `powershell` 工具获得可用的 shell，工具的 PowerShell 语法、权限提示和输出处理仍由原来的工具定义负责。

Unix 包装和原有沙箱范围记录在 [沙箱范围与 HOME](../bug-fix/2026-12-27-sandbox-scope-and-env.md)。

## Alternatives considered

- **使用 MXC Node SDK。** 它有直接的 stdio 和进程句柄 API。Windows 原生 stdio 要求 Node 24.21+ 或 26.8+，而 nanopi 支持从 Node 24.0 开始。外部执行器提供相同的原生隔离，无需提高产品的 Node 版本门槛。
- **把 PowerShell 当成 `bash` 的可执行文件。** 这样可以沿用一个工具注册，但会给 Bash 源码换成另一种解释器。保留两个工具的语法契约，使用同一个后端 id 分别分派执行。

## Consequences

Windows 用户自行安装 MXC 执行器。兼容性取决于 Windows 更新和本机 shell，可从 `/sandbox` 状态看到探测后可用的工具。MXC 的网络策略限制进程直接联网，宿主服务仍有独立的网络权限。版本判定、候选探测、执行取消和保存前检查由定向测试覆盖，Windows 原生行为需要在支持的机器上验证。
