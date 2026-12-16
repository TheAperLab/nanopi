# Agent Note: CLI 登录保留终端选项

Status: implemented

## Problem

`nanopi auth login --provider openai-codex` 选 1 或 2 都可能在 OAuth 流程开始前失败。`ask` 收到回答后先关闭 readline；
`close` 同步把 promise 解析为空字符串，真正的回答再也传不到 provider。这个问题也影响其他使用同一 CLI 提示的 provider。

## Decision

`packages/coding-agent/src/cli/auth-login.ts` 在正常回答时移除 `close` 取消处理，再关闭 readline 和返回答案。
数字选择仍转换成 provider 的选项 ID。未回答时关闭输入（EOF 或 Ctrl+C）以 `Login cancelled` 结束，
不再把空值传给 provider。浏览器回调、设备码和 token 交换不变。

## Alternatives considered

- 先解析答案再关闭 readline：改动更短，但正常完成仍会运行取消处理，依赖 promise 忽略后续结果。移除监听器让两个分支互斥。
- 在 Codex provider 中把空字符串默认为浏览器登录：能让默认路径继续，却会把选择设备码的用户送到错误流程，也不能修其他 provider。

## Consequences

- 两个终端选项都能到达各自的 OAuth 路径；EOF 统一显示取消，而不是 provider 的空值错误。
- 这只修复本地输入；浏览器回调不可达、设备码未启用或服务端拒绝仍需按实际报错处理。

## Testing

`packages/coding-agent/test/auth-login.test.ts` 用真实 readline 和模拟 stdin 重现两个数字选项被吞，
并验证 EOF 不进入凭据写入路径。测试不连接 OAuth 服务。
