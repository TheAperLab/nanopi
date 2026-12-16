"use client";

import { ShieldAlert } from "lucide-react";
import type { ChangePreview } from "@/lib/api";
import type { PendingPermission, PermissionRequest } from "@/lib/use-chat";
import { t } from "@/lib/i18n";

/**
 * One line of a unified patch: `+` added, `-` removed, `@` a hunk header, or
 * unchanged context. The card must be scannable before approving, so the sign
 * is colour-coded rather than the whole line.
 *
 * Only the patches' first two lines are the `---`/`+++` file headers: a content
 * line such as `++i;` renders as `+++i;` and `-- note` as `--- note`, so the
 * header is recognized by position, not by sniffing the prefix.
 */
function PatchLine({ line, header }: { line: string; header: boolean }) {
	if (header || line.startsWith("@@")) {
		return <div className="text-muted-foreground/70">{line}</div>;
	}
	if (line.startsWith("+")) {
		return <div className="bg-success/10 text-success">{line}</div>;
	}
	if (line.startsWith("-")) {
		return <div className="bg-destructive/10 text-destructive">{line}</div>;
	}
	return <div className="text-muted-foreground">{line}</div>;
}

/**
 * Ask the embedding shell to open this change in the editor's own diff view.
 *
 * Only a webview shell can do that: the panel document carries a bridge that
 * forwards this one message to the extension host. A browser tab has no parent
 * window of its own to answer, and the button is not shown there, so the post
 * is a no-op when a message lands nowhere.
 */
function openInEditor(sessionId: string, requestId: number): void {
	try {
		window.parent?.postMessage({ type: "nanopi:open-diff", sessionId, requestId }, "*");
	} catch {
		// No parent frame reachable: the panel is not embedded.
	}
}

/** Whether the panel is inside an iframe that can open an editor diff for us. */
function canOpenInEditor(): boolean {
	try {
		return typeof window !== "undefined" && window.parent !== window;
	} catch {
		return false;
	}
}

function ChangeBlock({ change, onOpenInEditor }: { change: ChangePreview; onOpenInEditor?: () => void }) {
	const lines = change.patch.split("\n");
	// The patch ends with a newline; one empty trailing row reads as a real line.
	if (lines.at(-1) === "") lines.pop();
	return (
		<div className="mt-2 overflow-hidden rounded-lg border border-border">
			<div className="flex items-center gap-2 border-b border-border bg-muted px-2.5 py-1.5">
				<span className="min-w-0 flex-1 truncate font-mono text-caption text-foreground" title={change.path}>
					{change.path}
				</span>
				{change.created ? (
					<span className="shrink-0 rounded bg-success/15 px-1.5 text-caption text-success">{t("新文件")}</span>
				) : null}
				<span className="shrink-0 tabular-nums text-caption text-success">+{change.additions}</span>
				<span className="shrink-0 tabular-nums text-caption text-destructive">-{change.deletions}</span>
				{onOpenInEditor ? (
					<button
						type="button"
						onClick={onOpenInEditor}
						className="shrink-0 rounded px-1.5 text-caption text-muted-foreground transition-colors hover:bg-overlay-hover hover:text-foreground"
					>
						{t("在编辑器中查看")}
					</button>
				) : null}
			</div>
			<div className="max-h-72 overflow-auto bg-surface-editor px-2.5 py-2 font-mono text-caption leading-[1.5] whitespace-pre">
				{lines.map((line, index) => (
					<PatchLine key={index} line={line} header={index < 2} />
				))}
			</div>
			{change.truncated ? (
				<p className="border-t border-border px-2.5 py-1.5 text-caption text-muted-foreground">
					{t("改动过长，只显示了前面一部分")}
				</p>
			) : null}
		</div>
	);
}

export function PermissionCard({
	pending,
	onAnswer,
}: {
	pending: PendingPermission;
	onAnswer: (decision: PermissionRequest) => void;
}) {
	const raw = pending.arguments;
	const args = typeof raw === "string" ? raw : JSON.stringify(raw ?? {}, null, 2);
	// An edit/write call carries the change it would make. The card prints that
	// instead of the arguments: nobody can approve a replacement pair or a whole
	// file body by reading it, which is where a diff belongs.
	const change = pending.change;

	return (
		<div className="mx-auto w-full max-w-[840px] px-4 pb-2 sm:px-6 lg:px-10">
			<div className="rounded-2xl border border-border bg-card p-3.5">
				<div className="flex items-start gap-2.5">
					<span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground">
						<ShieldAlert className="size-4" strokeWidth={1.75} />
					</span>
					<div className="min-w-0 flex-1">
						<div className="flex items-baseline gap-2">
							<h3 className="text-label font-medium text-foreground">
								{change ? t("批准更改") : t("需要确认")}
							</h3>
							<span className="truncate text-caption text-muted-foreground">{pending.toolName}</span>
						</div>
						<p className="mt-0.5 text-caption leading-5 text-muted-foreground">{pending.reason}</p>
						{change ? (
							<ChangeBlock
								change={change}
								onOpenInEditor={
									canOpenInEditor() ? () => openInEditor(pending.sessionId, pending.requestId) : undefined
								}
							/>
						) : args && args !== "{}" ? (
							<pre className="mt-2 max-h-32 overflow-auto rounded-lg bg-muted px-2.5 py-2 font-mono text-caption leading-[1.5] text-muted-foreground whitespace-pre-wrap break-words">
								{args.slice(0, 2000)}
							</pre>
						) : null}
						<p className="mt-2 text-caption leading-5 text-muted-foreground">
							{pending.explaining
								? change
									? t("解释如下，读完后在这里决定：批准更改、本次会话允许，或拒绝。")
									: t("解释如下，读完后在这里决定：只允许这一次、本次会话允许，或拒绝。")
								: change
									? t("文件还没有改动：批准后才写入。拒绝和批准更改都只针对这一次调用。")
									: t("拒绝和只允许这一次都只针对这一次调用；本次会话允许会记住这个工具；让 AI 决定则由模型裁决这一类调用。")}
						</p>
						<div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5">
							{pending.explainable && !pending.explaining ? (
								<button
									type="button"
									onClick={() => onAnswer("explain")}
									className="h-8 max-md:h-11 rounded-lg px-2.5 text-label text-muted-foreground transition-colors hover:bg-overlay-hover hover:text-foreground"
								>
									{t("解释这次调用")}
								</button>
							) : null}
							<button
								type="button"
								onClick={() => onAnswer("deny")}
								className="h-8 max-md:h-11 rounded-lg px-2.5 text-label text-muted-foreground transition-colors hover:bg-overlay-hover hover:text-foreground"
							>
								{t("拒绝")}
							</button>
							<button
								type="button"
								onClick={() => onAnswer("ai_decide")}
								className="h-8 max-md:h-11 rounded-lg px-2.5 text-label text-muted-foreground transition-colors hover:bg-overlay-hover hover:text-foreground"
							>
								{t("让 AI 决定")}
							</button>
							<button
								type="button"
								onClick={() => onAnswer("allow_session")}
								className="h-8 max-md:h-11 rounded-lg border border-border px-2.5 text-label text-foreground transition-colors hover:bg-overlay-hover"
							>
								{t("本次会话允许")}
							</button>
							<button
								type="button"
								onClick={() => onAnswer("allow_once")}
								className="h-8 max-md:h-11 rounded-lg border border-border px-2.5 text-label text-foreground transition-colors hover:bg-overlay-hover"
							>
								{t(change ? "批准更改" : "只允许这一次")}
							</button>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}
