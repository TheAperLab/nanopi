"use client";

import { AlertCircle, ChevronRight, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Composer } from "@/components/composer";
import { MessageItem } from "@/components/message-item";
import { PermissionCard } from "@/components/permission-card";
import { PlanCard } from "@/components/plan-card";
import { UserInputCard } from "@/components/user-input-card";
import {
	type ApprovalMode,
	type ContextSegment,
	type ImageData,
	type ModelInfo,
	type PlanItem,
	type SessionStats,
	type SubagentJob,
	type UserInputRequestEvent,
	type UserInputResponse,
	isActiveSubagent,
} from "@/lib/api";
import type { TextAttachment } from "@/lib/attachments";
import type { ContextItem } from "@/lib/context";
import type { EditorPluginClient } from "@/lib/editor-plugin-client";
import { type Poem, randomPoem } from "@/lib/greeting";
import type {
	PendingPermission,
	PermissionRequest,
	SessionStatsUnavailable,
	TurnCost,
	TurnError,
	UiMessage,
} from "@/lib/use-chat";
import { cacheHitRate, cn, contextSegmentWidths, formatCost, formatDuration, formatTokens } from "@/lib/utils";
import { getLocale, t } from "@/lib/i18n";

const EFFORT_LABELS: Record<string, string> = {
	off: t("关闭"),
	minimal: t("极低"),
	low: t("低"),
	medium: t("中"),
	high: t("高"),
	xhigh: t("极高"),
	max: t("最高"),
};

const SUGGESTIONS = [
	t("解释一下这个项目的结构"),
	t("找到并修复一个 bug"),
	t("为当前代码补充测试"),
];

export function ChatPane({
	messages,
	loading,
	streaming,
	error,
	notice,
	permission,
	userInput,
	plan,
	subagents,
	stats,
	statsUnavailable,
	lastCost,
	models,
	provider,
	onProvider,
	effort,
	onEffort,
	approvalMode,
	onApprovalMode,
	onConfigure,
	onDismissError,
	onDismissNotice,
	onSend,
	onStop,
	onAnswerPermission,
	onAnswerUserInput,
	composer,
	onComposer,
	images,
	onImages,
	files,
	onFiles,
	onPickAttachments,
	contextItems,
	onContextItems,
	hostReady,
	focusSignal,
	draftId,
	preparingSend,
	sessionName,
	modelSheetOpen,
	onModelSheet,
}: {
	messages: UiMessage[];
	loading: boolean;
	streaming: boolean;
	error: TurnError | null;
	notice: string | null;
	permission: PendingPermission | null;
	userInput: UserInputRequestEvent | null;
	plan: PlanItem[];
	subagents: SubagentJob[];
	/** Session usage as the transcript counts it; absent for an empty session. */
	stats?: SessionStats;
	/** Why a restored transcript reports no totals (it compacted). */
	statsUnavailable?: SessionStatsUnavailable;
	/** The settled turn's accounting, docked under the transcript. */
	lastCost: TurnCost | null;
	models: ModelInfo[];
	provider: string;
	onProvider: (provider: string) => void;
	effort?: string | null;
	onEffort?: (level: string | null) => void;
	approvalMode: ApprovalMode;
	onApprovalMode: (mode: ApprovalMode) => void;
	onConfigure: () => void;
	onDismissError: () => void;
	onDismissNotice: () => void;
	onSend: () => void;
	onStop: () => void;
	onAnswerPermission: (decision: PermissionRequest) => void;
	onAnswerUserInput: (answer: UserInputResponse) => void;
	composer: string;
	onComposer: (value: string) => void;
	images: ImageData[];
	onImages: (images: ImageData[]) => void;
	files: TextAttachment[];
	onFiles: (files: TextAttachment[]) => void;
	onPickAttachments: (files: File[]) => void;
	contextItems?: ContextItem[];
	onContextItems?: EditorPluginClient["updateContextItems"];
	hostReady?: boolean;
	focusSignal?: number;
	draftId?: string;
	preparingSend?: boolean;
	sessionName: string;
	/** The model sheet is collapsed into the bottom dock, below the composer. */
	modelSheetOpen: boolean;
	onModelSheet: (open: boolean) => void;
}) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const bottomRef = useRef<HTMLDivElement>(null);
	const dockCardsRef = useRef<HTMLDivElement>(null);
	const stickRef = useRef(true);
	const permissionRequestId = permission?.requestId;
	const userInputRequestId = userInput?.request_id;

	useEffect(() => {
		const cards = dockCardsRef.current;
		if (cards && (permissionRequestId !== undefined || userInputRequestId !== undefined)) {
			cards.scrollTop = 0;
		}
	}, [permissionRequestId, userInputRequestId]);

	useEffect(() => {
		const element = scrollRef.current;
		if (!element) return;
		const onScroll = () => {
			const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
			stickRef.current = distance < 120;
		};
		element.addEventListener("scroll", onScroll, { passive: true });
		return () => element.removeEventListener("scroll", onScroll);
	}, []);

	const lastText = messages.length
		? messages[messages.length - 1].blocks.map((block) => ("text" in block ? block.text : "")).join("")
		: "";

	useEffect(() => {
		if (!stickRef.current) return;
		const id = requestAnimationFrame(() => {
			bottomRef.current?.scrollIntoView({ block: "end" });
		});
		return () => cancelAnimationFrame(id);
	}, [messages.length, lastText, loading]);

	const welcome = messages.length === 0 && !loading;
	const currentModel = models.find((model) => model.provider === provider) ?? models[0];
	// Same rule as the sheet: only a real level earns a slot on the readout.
	const effortReadout =
		currentModel?.effort_applicable && effort && effort !== "off"
			? EFFORT_LABELS[effort] ?? effort
			: null;
	const modelLabel = currentModel
		? `${currentModel.model}${effortReadout ? ` · ${effortReadout}` : ""}`
		: t("选择模型");

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
				{loading ? (
					<div className="chat-transcript mx-auto w-full max-w-[840px] space-y-6 px-4 pt-6 sm:px-6 lg:px-10">
						<div className="flex justify-end">
							<div className="h-12 w-48 animate-pulse rounded-2xl bg-muted" />
						</div>
						<div className="flex flex-col gap-3">
							<div className="h-3 w-[72%] animate-pulse rounded bg-muted" />
							<div className="h-3 w-[61%] animate-pulse rounded bg-muted" />
							<div className="h-3 w-[44%] animate-pulse rounded bg-muted" />
						</div>
					</div>
				) : welcome ? (
					<Welcome onPick={onComposer} models={models} onConfigure={onConfigure} />
				) : (
					<div className="chat-transcript mx-auto w-full max-w-[840px] space-y-6 px-4 pb-8 pt-6 sm:px-6 lg:px-10">
						{messages.map((message) => (
							<MessageItem key={message.id} message={message} />
						))}
						<div ref={bottomRef} />
					</div>
				)}
			</div>

			{/* The dock uses the same width and gutters as the transcript.
			    On the welcome screen it follows the narrower greeting column. */}
			<div className={cn("shrink-0", welcome && "pb-[max(16px,env(safe-area-inset-bottom))]")}>
				<div
					className={cn("mx-auto w-full px-4 sm:px-6 lg:px-10", welcome ? "max-w-[44rem]" : "max-w-[840px]")}
					data-composer-dock
				>
					<div ref={dockCardsRef} className="chat-cards overflow-y-auto overscroll-y-contain">
						{permission ? (
							<PermissionCard
								hostReady={hostReady}
								key={permission.requestId}
								pending={permission}
								onAnswer={onAnswerPermission}
							/>
						) : null}
						{userInput ? (
							<UserInputCard
								key={userInput.request_id}
								request={userInput}
								onAnswer={onAnswerUserInput}
							/>
						) : null}

						{error ? (
							<Banner tone="error" onDismiss={onDismissError}>
								{error.code ? (
									<span className="mr-1.5 rounded bg-destructive/15 px-1 font-mono text-caption">
										{error.code}
									</span>
								) : null}
								{error.message}
								{error.retrying ? (
									<span className="ml-1 text-muted-foreground">· {t("正在重试")}</span>
								) : null}
							</Banner>
						) : notice ? (
							<Banner tone="notice" onDismiss={onDismissNotice}>
								{notice}
							</Banner>
						) : null}

						<SubagentCard jobs={subagents} />

						<PlanCard items={plan} streaming={streaming} />
					</div>

					<Composer
						key={draftId}
						draftId={draftId}
						value={composer}
						onChange={onComposer}
						onSend={onSend}
						onStop={onStop}
						streaming={streaming}
						models={models}
						provider={provider}
						onProvider={onProvider}
						effort={effort}
						onEffort={onEffort}
						approvalMode={approvalMode}
						onApprovalMode={onApprovalMode}
						onConfigure={onConfigure}
						images={images}
						onImages={onImages}
						files={files}
						onFiles={onFiles}
						onPickAttachments={onPickAttachments}
						contextItems={contextItems}
						onContextItems={onContextItems}
						hostReady={hostReady}
						focusSignal={focusSignal}
						disabled={preparingSend || loading || models.length === 0}
						modelLabel={modelLabel}
						sheetOpen={modelSheetOpen}
						onSheetOpen={() => onModelSheet(!modelSheetOpen)}
						docked={!welcome}
					/>

					<ContextMeter
						stats={stats}
						unavailable={statsUnavailable}
						cost={lastCost}
						streaming={streaming}
						model={currentModel}
					/>

					<p className="pt-1.5 pb-[max(8px,env(safe-area-inset-bottom))] text-center text-caption text-muted-foreground max-md:hidden">
						{t("NanoPi 可能会出错，请核对重要信息。")}
					</p>
				</div>
				<span className="sr-only">{sessionName}</span>
			</div>
		</div>
	);
}

/**
 * One usage line under the composer: context first, then billed totals.
 * The context readout opens a native disclosure, with its bar and breakdown
 * positioned above the line so opening it never moves the composer or todo.
 */
function ContextMeter({
	stats,
	unavailable,
	cost,
	streaming,
	model,
}: {
	stats?: SessionStats;
	unavailable?: SessionStatsUnavailable;
	cost: TurnCost | null;
	streaming: boolean;
	model?: ModelInfo;
}) {
	const currentModelUsage = stats?.context_usage;
	// A model switch leaves the previous estimate on the wire until the next
	// `/session` read. The window on the model row is the one the bar draws for.
	const usage = currentModelUsage?.context_window === model?.context_window ? currentModelUsage : undefined;
	const turn = cost && !streaming ? cost : null;
	const context = stats ? stats.input + stats.cache_read + stats.cache_write : 0;
	const hit = stats ? cacheHitRate({ context, cache_read: stats.cache_read }) : null;
	const tokens = stats ? stats.input + stats.output + stats.cache_read + stats.cache_write : 0;
	const turnTokens = turn ? turn.usage.context + turn.usage.output : 0;
	const segments: ContextSegment[] = usage?.breakdown ?? [];
	const used = usage?.tokens ?? null;
	const window = model?.context_window ?? usage?.context_window ?? 0;
	const percent = used !== null && window > 0 ? (used / window) * 100 : usage?.percent ?? null;
	const usedLabel = `${used === null ? "?" : formatTokens(used)} / ${window > 0 ? formatTokens(window) : "?"}${percent !== null ? ` (${percent.toFixed(1)}%)` : ""}`;
	const detail = segments
		.map((segment) => `${segment.label} ${formatTokens(segment.tokens)}`)
		.join(" · ");
	const widths = contextSegmentWidths(segments);

	if (!stats && !unavailable && !turn && !usage) return null;

	return (
		<div className="chat-usage pt-2">
			<div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-1 text-caption text-muted-foreground/70">
				<details className="group relative shrink-0">
					<summary
						aria-label={`${t("上下文使用率")} ${usedLabel}`}
						title={t("上下文使用率")}
						className="flex min-h-7 cursor-pointer list-none items-center gap-1 rounded-md tabular-nums hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-11 [&::-webkit-details-marker]:hidden"
					>
						<span>{usedLabel}</span>
						<ChevronRight
							className="size-3 shrink-0 transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
							strokeWidth={1.75}
						/>
					</summary>
					<div className="absolute bottom-full left-0 z-20 mb-2 max-h-[calc(var(--app-height,100dvh)/2)] w-80 max-w-[calc(100vw-4rem)] space-y-1 overflow-y-auto rounded-xl border border-border bg-popover p-3 text-caption text-popover-foreground">
						<div className="flex items-center justify-between gap-2 pb-1">
							<span className="font-medium">{t("上下文使用率")}</span>
							<span className="shrink-0 tabular-nums">{usedLabel}</span>
						</div>
						<div
							className="mb-2 flex h-1.5 w-full overflow-hidden rounded-full bg-muted"
							role="img"
							aria-label={detail || t("上下文使用率")}
						>
							{segments.map((segment, index) => (
								<span
									key={segment.key}
									className={cn("h-full", index === 0 && "rounded-l-full", index === segments.length - 1 && "rounded-r-full")}
									style={{ width: `${widths[index]}%`, background: segment.color }}
								/>
							))}
						</div>
						{usage?.message_count !== undefined ? (
							<div className="flex items-center justify-between gap-2 py-0.5">
								<span>{t("消息数")}</span>
								<span className="tabular-nums">{usage.message_count}</span>
							</div>
						) : null}
						{segments.map((segment) => (
							<div key={segment.key} className="flex items-center gap-2 py-0.5">
								<span className="size-2 shrink-0 rounded-full" style={{ background: segment.color }} />
								<span className="min-w-0 flex-1 truncate">{segment.label}</span>
								<span className="shrink-0 tabular-nums">{formatTokens(segment.tokens)}</span>
							</div>
						))}
						{usage?.compact_threshold ? (
							<div className="flex items-center justify-between gap-2 py-0.5">
								<span>{t("自动压缩阈值")}</span>
								<span className="tabular-nums">{formatTokens(usage.compact_threshold)}</span>
							</div>
						) : null}
						{usage?.provider_input ? (
							<div className="flex items-center justify-between gap-2 py-0.5">
								<span>{t("供应商输入")}</span>
								<span className="tabular-nums">{formatTokens(usage.provider_input)}</span>
							</div>
						) : null}
						{hit !== null ? (
							<div className="flex items-center justify-between gap-2 py-0.5">
								<span>{t("Cache 命中率")}</span>
								<span className="tabular-nums">{Math.round(hit * 100)}%</span>
							</div>
						) : null}
						{stats?.cache_read ? (
							<div className="flex items-center justify-between gap-2 py-0.5">
								<span>{t("Cache 读取")}</span>
								<span className="tabular-nums">{formatTokens(stats.cache_read)}</span>
							</div>
						) : null}
						{segments.length === 0 ? (
							<div className="py-0.5 text-muted-foreground">
								{unavailable ? t("上下文压缩过，会话累计无法从记录重建") : t("上下文估算暂不可用")}
							</div>
						) : null}
					</div>
				</details>

				{unavailable ? (
					<span>· {t("上下文压缩过，会话累计无法从记录重建")}</span>
				) : stats ? (
					<>
						<span aria-hidden="true">·</span>
						<span title={`${stats.input} ${t("输入")} · ${stats.output} ${t("输出")}`}>
							{formatTokens(tokens)} {t("tokens")}
						</span>
						{hit !== null ? <span>· {t("缓存")} {Math.round(hit * 100)}%</span> : null}
						{stats.cost > 0 ? <span>· {formatCost(stats.cost)}</span> : null}
					</>
				) : null}
				{turn ? (
					<span className={cn(stats && "ml-0.5")}>
						{t("本轮")} {formatDuration(turn.durationMs)} · {formatTokens(turnTokens)} {t("tokens")}
					</span>
				) : null}
			</div>
		</div>
	);
}

function Banner({
	tone,
	onDismiss,
	children,
}: {
	tone: "error" | "notice";
	onDismiss: () => void;
	children: React.ReactNode;
}) {
	return (
		<button
			type="button"
			onClick={onDismiss}
			className={cn(
				"flex w-full items-start gap-2 rounded-xl px-3 py-2 text-left text-label leading-5",
				tone === "error"
					? "bg-destructive/12 text-destructive"
					: "bg-muted text-muted-foreground",
			)}
		>
			<AlertCircle className="mt-0.5 size-3.5 shrink-0" />
			<span className="min-w-0 flex-1">{children}</span>
		</button>
	);
}

function Welcome({
	onPick,
	models,
	onConfigure,
}: {
	onPick: (text: string) => void;
	models: ModelInfo[];
	onConfigure: () => void;
}) {
	const hour = new Date().getHours();
	const greeting = hour < 6 ? t("夜深了") : hour < 12 ? t("早上好") : hour < 18 ? t("下午好") : t("晚上好");
	// Chinese landing shows a random classical poem; English keeps the greeting.
	const [poem] = useState<Poem | null>(() => (getLocale() === "zh" ? randomPoem() : null));

	return (
		<div className="mx-auto flex min-h-full w-full max-w-[44rem] flex-col px-4 pb-8 pt-10 sm:px-6 lg:px-10">
			<h1 className="welcome-heading px-4 text-balance text-foreground">
				{poem ? t("想从哪里入手？") : greeting}
			</h1>
			{poem ? (
				<p className="mt-1.5 px-4 text-label leading-6 text-muted-foreground">
					{poem.text}
					<span className="text-muted-foreground/60"> —— {poem.source}</span>
				</p>
			) : (
				<p className="mt-1.5 px-4 text-label leading-6 text-muted-foreground">{t("今天要完成什么？")}</p>
			)}

			{models.length === 0 ? (
				<div className="mt-8 flex flex-col items-start gap-3 px-4">
					<p className="text-control text-muted-foreground">{t("还没有配置模型")}</p>
					<button
						type="button"
						onClick={onConfigure}
						className="press press-fill h-10 rounded-full px-4 text-label text-background"
					>
						{t("去设置")}
					</button>
				</div>
			) : (
				<div className="mt-8 w-full px-4">
					<p className="pb-1 text-caption text-muted-foreground">{t("试试这些")}</p>
					{SUGGESTIONS.map((suggestion, index) => (
						<button
							key={suggestion}
							type="button"
							onClick={() => onPick(suggestion)}
							className={cn(
								"group flex min-h-11 w-full items-center gap-2.5 px-1 text-left text-control text-muted-foreground transition-colors hover:text-foreground",
								index < SUGGESTIONS.length - 1 && "border-b border-border-soft",
							)}
						>
							<Sparkles className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} />
							<span className="min-w-0 flex-1 truncate">{suggestion}</span>
							<ChevronRight className="size-4 shrink-0 text-muted-foreground/50" strokeWidth={1.75} />
						</button>
					))}
				</div>
			)}
		</div>
	);
}

/**
 * Live subagent jobs. The card collapses once every job has settled, so a run
 * that finished does not sit in the composer dock forever.
 */
export function SubagentCard({ jobs }: { jobs: SubagentJob[] }) {
	if (jobs.length === 0) return null;
	const active = jobs.filter(isActiveSubagent);
	const completed = jobs.filter((job) => job.status === "completed").length;

	return (
		<div className="pb-2">
			<details open={active.length > 0} className="group rounded-2xl border border-border bg-card px-3.5">
				<summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-control text-cop-title [&::-webkit-details-marker]:hidden">
					{active.length > 0 ? (
						<span className="size-1.5 shrink-0 animate-pulse rounded-full bg-accent" />
					) : null}
					<span className="min-w-0 flex-1 truncate">
						{t("子代理")} {active.length > 0 ? active.map((job) => job.scope || job.id).join(" · ") : `${completed}/${jobs.length} ${t("个任务成功")}`}
					</span>
					<ChevronRight className="size-4 shrink-0 transition-transform group-open:rotate-90" strokeWidth={1.75} />
				</summary>
				<div className="max-h-[min(18rem,calc(var(--app-height,100dvh)*0.3))] space-y-1 overflow-y-auto overscroll-y-contain pb-3.5">
					{jobs.map((job) => (
						<div key={job.id} className="rounded-xl bg-muted px-3 py-2">
							<div className="flex items-center gap-2 text-caption text-muted-foreground">
								<span className="font-mono">{job.id}</span>
								<span>{job.status}</span>
								{job.elapsed ? <span>{job.elapsed}</span> : null}
								{job.toolUses !== undefined ? <span>{job.toolUses} tools</span> : null}
							</div>
							<p className="mt-1 text-control text-foreground whitespace-pre-wrap break-words">{job.scope}</p>
							{job.recentActivities?.length ? (
								<p className="mt-1 text-caption text-muted-foreground whitespace-pre-wrap break-words">
									{job.recentActivities.at(-1)}
								</p>
							) : null}
							{job.report ? (
								<pre className="mt-1 max-h-48 overflow-auto text-caption leading-[1.6] text-muted-foreground whitespace-pre-wrap break-words">
									{job.report}
								</pre>
							) : null}
						</div>
					))}
				</div>
			</details>
		</div>
	);
}
