# Agent Note: webui 首轮对话不再因“session not found”中断

Status: implemented

[独立 WebUI 会话](./2026-12-09-webui-new-chats-keep-other-tabs-running.md)接手了首轮路由：
新会话不再替换启动 runtime，仍然到第一条消息才写转录文件。磁盘定位使用
[JSONL 头部索引](2026-12-09-long-session-work-and-input-budgets.md)。

## Problem

webui 新会话输入第一条消息后出现：

```
连接中断：session 01a23111-... not found
```

SPA 的 `send()` 在首轮先 `POST /sessions` 拿到 id，再把该 id 通过 `session_id`
回显给 `/chat`。`POST /sessions` 只调用 `runtime.newSession()`，新会话的
`SessionManager` 处于 persist 但 `flushed === false` 状态；转录文件要到第一条
user message 被 `_persist` 写入时才落盘。

`5add617b5`（per-session turn lock）里 `/chat` 改成对每个 `session_id` 无条件
调用 `findSessionFile()`（内部走 `SessionManager.listAll()`，只读磁盘）。首轮
回显的 id 还没有转录文件，于是 404。修之前那段代码会先比较
`wanted !== currentId && !currentId.startsWith(wanted)`，命中当前会话就跳过磁盘
查找——per-session 路由把这段短路丢了。

## Decision

`/chat` 在按 id 查磁盘前，先判断请求 id 是否指向当前 runtime 持有的会话：
`chatBody.session_id !== activeId && !activeId.startsWith(chatBody.session_id)`。
命中则直接用当前 runtime，跳过 `findSessionFile` 与 `openRuntimeAt`；不命中维持
原逻辑（在磁盘找到后给该会话开独立 runtime）。

short-id 前缀匹配沿用修之前的行为，避免把 SPA 回显的 8 位短 id 误判成别的会话。
目标会话仍是运行时当前会话，所以 `targetId` / `target` 无需改动。

## Alternatives considered

- **让 `POST /sessions` 立刻写出只有 header 的转录文件**：会让“打开 webui 不聊天
  也留下空会话文件”的老问题回来；`ff72faba2` 特意把落盘推迟到第一条消息，以保住
  中断的 prompt 不丢。这是拿存储层的语义去补路由层的洞。
- **前端首轮不发 `session_id`**：会让首轮落进进程自己的会话而不是刚创建的那一个，
  在多标签场景下可能写错会话；而且 `session_assigned` 事件在流开始后才回传 id，
  首轮本就可能带 id。修前端掩盖不了后端对合法 id 的 404。
- **`/chat` 查不到磁盘文件时回退到当前 runtime**：太宽。一个真正拼错或已删除的
  会话 id 会被静默写进当前会话，比 404 更危险。只在 id 明确指向当前会话时短路。

## Consequences

- 新会话首轮不再 404；后续消息落盘后仍走原来的 per-session 路由。
- 只有当 id 指向 runtime 当前会话时才跳过磁盘查找；其他 id 依旧要求转录存在，
  错误的 id 仍返回 404。
- 回归测试放在 `webui-session-lock.test.ts`，复现 SPA 的 `POST /sessions` →
  `/chat` 顺序；去掉修复后该测试必失败（404）。

## Testing

`pnpm exec vitest --run test/webui-session-lock.test.ts`（coding-agent 包）：6 个测试全过。
先临时回退修复验证新测试失败（404），再恢复代码复测通过。
