# Agent Note: 长会话复用已处理的数据，摘要只发送大参数预览

Status: implemented

## Problem

会话变长以后，几条前台路径会重复做与本次操作无关的工作：准备压缩对每个条目检查剩余历史，未修改的请求投影算两遍 token，主屏只更新末行却重新处理历史行的 ANSI 与图片，WebUI 按 ID 定位会话却解析了整个会话库。另有两个模型输入来源会把日志或源码副本送给模型，即使原文已经留在磁盘上。

## Decision

- `prepareCompaction` 对投影做一次反向索引，仍然只跳过被**后续**编辑覆盖的条目。历史、拆分的轮次前段、保留区共用索引；切点、工具配对与条目 ID 的口径不变。
- `_installAgentRequestProjection` 在投影未替换时将新增 token 直接视为零。被请求钩子替换时按消息引用对消，只统计增删和替换；已有用量不可信时仍按原规则估算基底。
- `TuiMainScreen` 复用原始输出一致的已处理前缀，并记录 Kitty 图片所在行。普通尾部更新只处理受影响的尾部与光标范围；尺寸或主题变化、overlay、恢复终端状态时重走准备路径。不要求组件冻结输出，仍比较原始行以识别原地变化。[主屏自动换行](2026-12-09-main-screen-autowrap-tool-rows.md)的写入边界不变。
- `SessionFileIndex` 按路径及文件状态缓存有界的 JSONL 头部读取结果，重新列目录识别外部创建、移动和删除。精确 ID 优先，短 ID 不唯一就不解析；同一精确 ID 的副本仍比较对话活动时间。仅当接口需要名称、活动时间等字段时扫描命中的会话。列表仍需读取用于显示的元数据，但不拼接消息全文；终端会话搜索仍可取全文。
- 成功退出的简单 Bash 构建／测试命令只把较短的原样尾部交给模型。截断时写出完整临时日志，原有结构化输出上限、失败摘要、流式更新和源码读取预算不变。这不是[输出重写模块](../simplification/2026-11-28-remove-output-compaction.md)：不推断哪些日志行重要，也不改写行内容。
- 独立压缩的历史与拆分轮次请求共用每次调用的参数预览预算；长参数优先呈现 `path` 并附会话条目 ID。历史摘要可把该 ID 写进 `[rN]` 引用，回读返回原参数。独立请求的成本比较也用同一序列化规则；[实时上下文重放](../architecture/2026-11-27-in-context-compaction-replays-captured-request.md)、正常模型请求与 JSONL 内容不变。

## Alternatives considered

- **按会话文件名直接匹配 ID，或把索引持久化。** 前者不需要读文件，但无法处理重命名的转录和短 ID 歧义；后者避免冷启动时读头，却要与外部写入和删除同步。头部索引不增加落盘契约。
- **把完成的 TUI 组件标为不再渲染。** 省去原始行比较，却需要工具、主题和模块中的异步重绘都遵守新的失效协议。这里保留组件更新行为，只复用可验证的行前缀。
- **降低所有输出上限或按成功／失败关键字提取日志。** 覆盖面大，但会减少源码读取空间，也可能漏掉非标准诊断。按退出码和简单命令识别成功日志，全文留在原有回读路径上。
- **缩短已存会话中的大参数。** 正常回放也会少传 token，但改变请求缓存前缀和历史。独立摘要没有可复用前缀，对其序列化单独限长即可。

## Consequences

压缩准备的编辑查找由二次扫描变为线性扫描。主屏保留上一帧的原始行引用，仍要调用组件并比较可变的原始输出；不变的历史不再逐行做 ANSI 处理、终端差分和图片定位。会话定位仍枚举文件元数据，不再随其他会话正文大小增长。

较短的成功日志和摘要参数不保证包含所有有用细节：需要时可回读全文，但会有额外调用。临时日志需要磁盘空间，只有原会话仍存在时才能回读摘要中引用的参数。

## Testing

- `packages/coding-agent/test/session-context-edit-compaction.test.ts`：验证编辑索引的输出与线性检查次数。`packages/coding-agent/test/suite/agent-session-request-growth.test.ts`：用已结算的 provider 用量验证投影未改时不计数、只计替换和新增消息。
- `packages/tui/test/tui-render.test.ts`：单行更新只准备终端尾部，主题失效和尺寸变化仍重绘。`packages/coding-agent/test/session-manager/file-index.test.ts`、`packages/coding-agent/test/webui-session-lock.test.ts`：覆盖精确和短 ID、转录重命名和替换、首轮与多会话路由。
- `packages/coding-agent/test/bash-success-log-preview.test.ts`：模型预览、日志回读和原有失败／非构建命令路径。`packages/coding-agent/test/compaction-summary-reasoning.test.ts`：假 provider 捕获两个独立请求并用回读验证原参数。
- 合成本地样例：压缩 8k／16k 条由 218／814 ms 降至 27／56 ms，输出摘要前的准备结果哈希相同；TUI 在 20k 行仅变更末行时由 7.95 降至 0.42 ms／帧，写入量相同。80 份、约 27 MiB 转录的 ID 定位由 126.49 ms 降至冷索引 32.51 ms、热索引 3.39 ms。构建日志预览估算 12,837 → 2,086 tokens，500 行写入的序列化估算 23,681 → 556 tokens。不是计费结果；未验证真实任务的回读频次与完成率。
