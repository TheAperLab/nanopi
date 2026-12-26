# Agent Note: 退出 minimal 时按会话恢复工具

Status: implemented

## Problem

WebUI 的模式由同一个进程共享，但两个会话可能分别启用 `bash,read` 和 `bash,edit`。共享快照只记下第一份工具列表，WebUI 退出 minimal 时又只调用最后绑定的会话，导致两份列表都恢复错误。沙箱在 minimal 期间启用或关闭也会改变 PowerShell 回退，固定的工具快照无法反映这个变化。

## Decision

每个扩展实例保存自己进入 minimal 前的工具列表。新会话先应用保存的子系统开关，再订阅模式通知并设置 yolo 和启动模式。通知和启动流程都可能保存快照，顺序决定了关闭的工具会不会在退出 minimal 时恢复。所有活跃会话通过同一条模式变更通知限制或恢复工具。退出时，扩展按当前 MXC 探测结果重新应用临时的 PowerShell 回退。

## Alternatives considered

- 在 WebUI bridge 按会话保存快照，可以给多个 WebUI 会话恢复工具。命令行和工具触发的模式切换也需要恢复，移到每个会话的扩展实例后，三种入口使用同一条通知路径。
- 在 `/sandbox` 命令中同步修改原快照，可以覆盖当前命令切换。恢复时根据沙箱现状重新计算，可以同时处理启动、配置重载和命令切换。

## Consequences

模式仍作用于整个进程，每个会话独立恢复工具，结束会话时释放自己的快照。`packages/extra/test/webui-mode-wiring.test.ts` 覆盖不同会话的工具列表、在 minimal 中启用和关闭仅支持 PowerShell 的 MXC，以及新 Web UI 会话在 minimal 已开启时保留保存的 LSP 关闭设置。最后一组用例包含 yolo 在启动时发生变化的情况。
