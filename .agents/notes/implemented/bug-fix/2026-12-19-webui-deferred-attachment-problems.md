# Agent Note: WebUI 后台草稿保留附件读取拒绝原因

Status: implemented

## Problem

附件读取是异步的。用户在读取完成前切换聊天时，当前实现直接丢弃 `readAttachments` 返回的 `problems`，而 `DraftAttachments` 只保存 `images`/`files`。用户回到原聊天后能看到附件，却看不到被拒绝文件的原因。

## Decision

`DraftAttachments` 保存待显示的拒绝消息。读取完成时若草稿仍可见，`onPickAttachments` 立即调用 `setNotice`；若草稿已切走，则把消息缓存在该草稿的 `DraftAttachments` 上，等草稿再次通过 `showComposerDraft` 显示时取出并调用 `setNotice`。保留基于草稿实例的身份检查，避免把后台读取结果通知到当前其他聊天。

## Alternatives considered

- **在全局状态保存最后一条附件错误。** 会把原草稿的错误显示到当前可见的其他聊天，且原聊天返回后仍看不到。
- **只在草稿恢复时重新读取文件。** 文件对象只在选择时可用，切回后无法重读。

## Consequences

收益：后台读取失败的提示不会丢失，也不会串到其他聊天。

代价：`DraftAttachments` 多保存一组只属于该草稿的待显示字符串，显示后即清空。

## Testing

`packages/webui/test/attachments.test.ts` 验证多条延迟拒绝消息按顺序保留并在读取时一次取走。
