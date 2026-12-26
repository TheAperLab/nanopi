# Agent Note: 上游 v1.12.0 缺陷移植

Status: implemented

## Problem

- Bash 的详细日志写入失败时，调用方丢失原来的退出状态。最后一条长日志后接空行时，预览还可能只剩空行。
- MCP HTTP 把网络分片当成完整 SSE 事件。stdio 服务把整数请求 ID 回成字符串时，客户端会一直等。
- 后台 OAuth 刷新拿到新令牌前切换会话，随后退出，旧运行时来不及保存令牌。按提供方重建模型目录也可能临时暴露当前账号无法使用的模型。
- Claude 5.6 拒绝严格工具模式中的 JSON Schema 扩展字段，也可能在开始流式输出后报告 `schema_enforcement_failed`。
- 长输入的上下键和重绘各自重新计算整份文本的折行。千行样本里，一次上键加重绘的中位耗时约 298 ms。

## Decision

- Bash 在子进程结束后接收日志文件状态。流等到 `close` 才能报告保存成功，失败时清理自己创建的文件。工具结果沿用命令退出码和内存日志尾部，并报告写入错误。
- MCP 在完整 SSE 事件内合并 `data:` 行，按请求 ID 选择响应。客户端发整数 ID，收到整数或其规范十进制表示都可关联。进程清理仍由 [v1.9 的修复](2026-12-10-upstream-v190-picks.md) 定义。
- 替换模型运行时时停止启动新的 OAuth 刷新，保存已开始的凭据写入等待对象。退出时连同当前运行时一起等待。按提供方刷新时在新目录中重用已获准的 ID，新增 ID 由账号可用性检查决定。
- Anthropic 和 Bedrock 遇到已知严格工具请求拒绝时，仅重发一次并把 `prefer` 工具设为非严格。流里的 `schema_enforcement_failed` 交给现有重试机制，记忆范围是会话、模型和端点。
- 编辑器复用一个按文本、宽度、有效粘贴 ID 索引的折行结果。内容变化时保留未变化的行的折行，重绘只准备可见行。

## Alternatives considered

- 在每次会话切换时等旧运行时的写入，可以让退出继续只关注当前会话。OAuth 请求已经有独立的截止时间，放到退出时等待能保留令牌并让会话切换先完成。
- 直接保留旧的过滤快照，能够避免账号检查结束前出现无权模型。按 ID 和新目录求交还能在刷新取消时同步模型删除和属性更新。
- 只给重绘加折行缓存，改动短且能优化显示。上下键和鼠标仍会重算同一份文本，因此这三个入口共用布局。

## Consequences

- 退出可能等到已启动的 OAuth 刷新完成。共用同一个模型运行时的会话继续使用该运行时。
- 自动降低 `prefer` 严格程度只影响可选约束。会话清理会清除流式 schema 失败记录，记录数量有上限。
- 编辑器保留当前文本在一个宽度下的折行。编辑后仍有一次线性检查和行索引重建，提交时释放布局。相同千行样本的上键加重绘中位耗时约 0.3 ms。

## Testing

- `packages/coding-agent/test/bash-success-log-preview.test.ts` 覆盖日志无法打开、有无非零退出码和长行后跟空行。
- `packages/coding-agent/test/mcp-lite-transport.test.ts` 覆盖 SSE 分片、UTF-8、三种换行和 stdio 字符串 ID。
- `packages/coding-agent/test/model-runtime-credential-sync.test.ts` 和 `packages/coding-agent/test/suite/regressions/11692-dispose-waits-for-oauth-refresh.test.ts` 覆盖刷新取消、替换运行时和共用运行时。
- `packages/ai/test/anthropic-strict-tool-fallback.test.ts` 和 `packages/ai/test/bedrock-convert-messages.test.ts` 用模拟服务检查请求，覆盖重试、清理和严格工具保留。
- `packages/tui/test/editor-layout.test.ts` 覆盖千行导航，以及宽度、文本和粘贴 ID 变化后的重排。
