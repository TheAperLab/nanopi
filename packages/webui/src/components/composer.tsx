"use client";

import { ChevronDown, Paperclip, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ModelSheet } from "@/components/model-picker";
import type { ApprovalMode, ImageData, ModelInfo } from "@/lib/api";
import { ACCEPTED_FILES, type TextAttachment, readAttachments } from "@/lib/attachments";
import { type ContextItem, lineRangeLabel, normalizeContextItem } from "@/lib/context";
import { type HostTerminal, requestHostTerminals, toTerminalContextItem } from "@/lib/host-bridge";
import { cn } from "@/lib/utils";
import { t } from "@/lib/i18n";

function terminalMentionAt(value: string, cursor: number): { start: number; query: string } | null {
	const before = value.slice(0, cursor);
	const match = /(^|\s)@([A-Za-z0-9_-]*)$/.exec(before);
	if (!match) return null;
	const query = match[2] ?? "";
	if (!"terminal".startsWith(query.toLowerCase())) return null;
	return { start: match.index + match[1].length, query };
}

/**
 * The composer is always a two-row card: textarea on top, controls below.
 * Shape never depends on content, so nothing animates mid-typing. Geometry
 * follows Memoh's composer-capsule contract — flat capsule, inset hairline,
 * padding from --composer-pad, controls pinned to the bottom row.
 *
 * The bottom row reads `+ | 模型 · 强度 | ↑` with no chip in the middle: the
 * model name is bare text that opens the model sheet (Memoh's
 * composer-model-menu), which is where both the model and the thinking level
 * are picked. The workspace/branch line that used to sit under the capsule is
 * gone with it — the sidebar header already carries the same pair.
 */
export function Composer({
	value,
	onChange,
	onSend,
	onStop,
	streaming,
	modelLabel,
	sheetOpen,
	onSheetOpen,
	models,
	provider,
	onProvider,
	effort,
	onEffort,
	approvalMode,
	onApprovalMode,
	onConfigure,
	images,
	onImages,
	files,
	onFiles,
	contextItems,
	onContextItems,
	hostReady,
	focusSignal,
	onNotice,
	disabled,
	docked,
}: {
	value: string;
	onChange: (value: string) => void;
	onSend: () => void;
	onStop: () => void;
	streaming: boolean;
	/** Current model readout; it doubles as the sheet's trigger. */
	modelLabel: string;
	sheetOpen: boolean;
	onSheetOpen: () => void;
	models: ModelInfo[];
	provider: string;
	onProvider: (provider: string) => void;
	effort?: string | null;
	onEffort?: (level: string | null) => void;
	/** Run mode of the daemon, mirrored read-write in the model sheet. */
	approvalMode: ApprovalMode;
	onApprovalMode: (mode: ApprovalMode) => void;
	onConfigure: () => void;
	images: ImageData[];
	onImages: (images: ImageData[]) => void;
	/** Text extracted from attached documents; it rides along in the prompt. */
	files: TextAttachment[];
	onFiles: (files: TextAttachment[]) => void;
	/** Queued editor selections, terminal output and code comments. */
	contextItems?: ContextItem[];
	onContextItems?: (items: ContextItem[]) => void;
	/** True only after an editor host answers the embed handshake. */
	hostReady?: boolean;
	/** Bump to focus the textarea after the host adds a context item. */
	focusSignal?: number;
	/** Surface a rejected attachment without a banner of its own. */
	onNotice: (message: string) => void;
	disabled?: boolean;
	docked?: boolean;
}) {
	const ref = useRef<HTMLTextAreaElement>(null);
	const fileRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		const element = ref.current;
		if (!element) return;
		element.style.height = "0px";
		element.style.height = `${Math.min(element.scrollHeight, 208)}px`;
	}, [value]);

	const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
	const [terminals, setTerminals] = useState<HostTerminal[]>([]);
	const [mentionIndex, setMentionIndex] = useState(0);
	const [loadingTerminals, setLoadingTerminals] = useState(false);
	const contextEnabled = hostReady === true;
	const items = contextEnabled ? (contextItems ?? []) : [];
	const mentionOpen = contextEnabled && mention !== null;

	useEffect(() => {
		if (focusSignal === undefined) return;
		ref.current?.focus();
	}, [focusSignal]);

	useEffect(() => {
		if (contextEnabled) return;
		setMention(null);
	}, [contextEnabled]);

	useEffect(() => {
		if (!mentionOpen) return;
		let cancelled = false;
		setLoadingTerminals(true);
		setTerminals([]);
		void requestHostTerminals().then((list) => {
			if (cancelled) return;
			setTerminals(list);
			setMentionIndex(0);
			setLoadingTerminals(false);
		});
		return () => {
			cancelled = true;
		};
	}, [mentionOpen]);

	const mentionTerminals = mentionOpen && mention ? terminals : [];
	const chooseTerminal = (terminal: HostTerminal) => {
		if (!contextEnabled || !mention) return;
		const item = normalizeContextItem(toTerminalContextItem(terminal));
		if (item) onContextItems?.([...items, item]);
		const before = value.slice(0, mention.start);
		const after = value.slice(mention.start + 1 + mention.query.length);
		onChange(`${before}${after}`.replace(/[ \t]{2,}/g, " "));
		setMention(null);
		setMentionIndex(0);
		ref.current?.focus();
	};

	const canSend =
		(value.trim().length > 0 || images.length > 0 || files.length > 0 || items.length > 0) &&
		!streaming &&
		!disabled;
	const currentModel = models.find((model) => model.provider === provider) ?? models[0];
	const takesImages = currentModel?.supports_image ?? false;

	return (
		<div className="w-full">
			<div
				className={cn("composer-shell cursor-text", docked && "composer-shell-docked")}
				onClick={() => ref.current?.focus()}
			>
				{images.length > 0 || files.length > 0 || items.length > 0 ? (
					<div className="flex w-full flex-wrap items-start gap-2 pb-1.5">
						{items.map((item) => (
							<div
								key={item.id}
								onClick={(event) => event.stopPropagation()}
								className="relative flex min-w-40 max-w-full flex-col gap-0.5 rounded-xl bg-muted px-2.5 py-2 pr-7 text-left sm:max-w-[20rem]"
							>
								<span className="truncate text-caption font-medium text-foreground">
									{item.kind === "selection"
										? t("选中的代码")
										: item.kind === "terminal"
											? item.source === "selection"
												? t("终端选中内容")
												: t("终端输出")
											: t("代码批注")}
								</span>
								<span className="truncate text-caption text-muted-foreground">
									{item.kind === "terminal"
										? `${item.name}${item.command ? ` · ${item.command}` : ""}`
										: `${item.path}:${lineRangeLabel(item.startLine, item.endLine)}`}
								</span>
								{item.kind === "comment" ? (
									<textarea
										value={item.comment}
										rows={1}
										placeholder={t("输入代码批注…")}
										aria-label={t("为 NanoPi 添加批注")}
										onChange={(event) =>
											onContextItems?.(
												items.map((entry) =>
													entry.id === item.id && entry.kind === "comment"
														? { ...entry, comment: event.target.value }
														: entry,
												),
											)
										}
										className="mt-1 w-full resize-none rounded-md bg-background/60 px-1.5 py-1 text-caption text-foreground outline-none placeholder:text-muted-foreground"
									/>
								) : (
									<span className="line-clamp-2 whitespace-pre-wrap break-all font-mono text-caption text-muted-foreground/80">
										{item.kind === "terminal" ? item.output.slice(-240) : item.text.slice(0, 240)}
									</span>
								)}
								<button
									type="button"
									aria-label={t("移除上下文")}
									onClick={(event) => {
										event.stopPropagation();
										onContextItems?.(items.filter((entry) => entry.id !== item.id));
									}}
									className="absolute right-1 top-1 grid size-4 place-items-center rounded-full text-muted-foreground hover:text-foreground"
								>
									<X className="size-3" />
								</button>
							</div>
						))}
						{images.map((image, index) => (
							<div key={`image-${index}`} className="relative">
								<img
									src={`data:${image.media_type};base64,${image.data}`}
									alt=""
									className="size-16 rounded-xl object-cover"
								/>
								<button
									type="button"
									aria-label={t("移除图片")}
									onClick={(event) => {
										event.stopPropagation();
										onImages(images.filter((_, cursor) => cursor !== index));
									}}
									className="absolute -right-1.5 -top-1.5 grid size-5 place-items-center rounded-full bg-foreground text-background"
								>
									<X className="size-3" />
								</button>
							</div>
						))}
						{files.map((file, index) => (
							<div
								key={`file-${index}`}
								className="relative flex h-16 min-w-24 max-w-[13rem] flex-col justify-center gap-0.5 rounded-xl bg-muted px-2.5 pr-6"
							>
								<span className="truncate text-caption font-medium text-foreground">{file.name}</span>
								<span className="truncate text-caption text-muted-foreground">
									{file.kind.toUpperCase()} · {t("个附件")}
								</span>
								<button
									type="button"
									aria-label={t("移除附件")}
									onClick={(event) => {
										event.stopPropagation();
										onFiles(files.filter((_, cursor) => cursor !== index));
									}}
									className="absolute right-1 top-1 grid size-4 place-items-center rounded-full text-muted-foreground hover:text-foreground"
								>
									<X className="size-3" />
								</button>
							</div>
						))}
					</div>
				) : null}

				<div className="relative">
					{mentionOpen ? (
						<div className="absolute bottom-full left-2 z-30 mb-1 w-72 max-w-[calc(100%-1rem)] overflow-hidden rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg">
							<div className="px-2 py-1 text-caption text-muted-foreground">
								{loadingTerminals
									? t("加载中…")
									: mentionTerminals.length === 0
										? t("没有可用的终端")
										: t("选择终端")}
							</div>
							{mentionTerminals.map((terminal, index) => (
								<button
									key={terminal.id}
									type="button"
									onMouseDown={(event) => {
										event.preventDefault();
										chooseTerminal(terminal);
									}}
									className={cn(
										"flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-label",
										index === Math.min(mentionIndex, mentionTerminals.length - 1) && "bg-muted",
									)}
								>
									<span className="flex min-w-0 flex-col">
										<span className="truncate">{terminal.name}</span>
										<span className="truncate text-caption text-muted-foreground">
											{terminal.cwd ?? terminal.command ?? ""}
										</span>
									</span>
									{terminal.command ? (
										<span className="max-w-[45%] shrink-0 truncate font-mono text-caption text-muted-foreground">
											{terminal.command}
										</span>
									) : null}
								</button>
							))}
						</div>
					) : null}
					<textarea
						ref={ref}
						value={value}
						rows={1}
						placeholder={t("问点什么")}
						onChange={(event) => {
							const next = event.target.value;
							onChange(next);
							setMention(
								contextEnabled ? terminalMentionAt(next, event.target.selectionStart ?? next.length) : null,
							);
						}}
						onKeyDown={(event) => {
							if (mention && mentionTerminals.length > 0) {
								const activeIndex = Math.min(mentionIndex, mentionTerminals.length - 1);
								if (event.key === "ArrowDown" || event.key === "ArrowUp") {
									event.preventDefault();
									const delta = event.key === "ArrowDown" ? 1 : -1;
									setMentionIndex((activeIndex + delta + mentionTerminals.length) % mentionTerminals.length);
									return;
								}
								if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey && !event.nativeEvent.isComposing) {
									event.preventDefault();
									chooseTerminal(mentionTerminals[activeIndex] ?? mentionTerminals[0]);
									return;
								}
							}
							if (event.key === "Escape" && mentionOpen) {
								event.preventDefault();
								setMention(null);
								return;
							}
							if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
								event.preventDefault();
								if (canSend) onSend();
							}
						}}
						className={cn(
							"w-full resize-none break-words bg-transparent pl-2 pr-1 pt-2 pb-1.5 text-base leading-[var(--chat-leading)]",
							"text-foreground outline-none placeholder:text-[color:var(--field-placeholder)]",
							docked ? "min-h-10" : "min-h-12",
						)}
					/>
				</div>

				<div className="flex items-center gap-1.5">
					<input
						ref={fileRef}
						type="file"
						accept={ACCEPTED_FILES}
						multiple
						hidden
						onChange={(event) => {
							const picked = [...(event.target.files ?? [])];
							event.target.value = "";
							if (picked.length === 0) return;
							void readAttachments(picked, images.length).then((draft) => {
								// One turn, two carriers: images go to the vision channel, the
								// rest is text spliced into the prompt before it is sent.
								if (draft.images.length) onImages([...images, ...draft.images]);
								if (draft.files.length) onFiles([...files, ...draft.files]);
								if (draft.problems.length) onNotice(draft.problems.join("；"));
							});
						}}
					/>
					<button
						type="button"
						aria-label={t("添加附件")}
						title={t("添加图片或文档")}
						onClick={(event) => {
							event.stopPropagation();
							fileRef.current?.click();
						}}
						className="press grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:text-foreground max-md:size-11"
					>
						<Paperclip className="size-4 max-md:size-5" strokeWidth={1.75} />
					</button>

					{/* Model readout, bare text: picking lives in the sheet, so the
					    trigger carries no pill chrome. */}
					<button
						type="button"
						onClick={(event) => {
							event.stopPropagation();
							onSheetOpen();
						}}
						aria-haspopup="dialog"
						aria-expanded={sheetOpen}
						title={modelLabel}
						className={cn(
							"-ml-0.5 inline-flex h-8 min-w-0 flex-1 items-center gap-0.5 rounded-lg pl-1.5 pr-1",
							"text-label text-control-label transition-colors hover:text-control-label-hover max-md:h-11",
						)}
					>
						<span className="min-w-0 truncate">{modelLabel}</span>
						<ChevronDown className="size-3.5 shrink-0 opacity-70" strokeWidth={1.75} />
					</button>

					{/* Send and stop are one circle: the surface never changes
					    between states, only the glyph cross-fades, so the button
					    can't blink mid-turn. */}
					<button
						type="button"
						aria-label={streaming ? t("停止") : t("发送")}
						title={streaming ? t("停止") : t("发送")}
						disabled={!streaming && !canSend}
						onClick={(event) => {
							event.stopPropagation();
							if (streaming) onStop();
							else onSend();
						}}
						className={cn(
							"press press-brand relative grid shrink-0 place-items-center rounded-full",
							"size-8 text-brand-foreground max-md:size-11",
							!streaming && !canSend && "opacity-40",
						)}
					>
						<span className="grid size-[18px] place-items-center max-md:size-5">
							<svg
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth={2.5}
								strokeLinecap="round"
								strokeLinejoin="round"
								className={cn(
									"col-start-1 row-start-1 size-[18px] transition-opacity duration-200 ease-out max-md:size-5",
									streaming ? "opacity-0" : "opacity-100",
								)}
								aria-hidden="true"
							>
								<path d="M12 19 V5.75" />
								<path d="M6.5 10.5 L12 5 L17.5 10.5" />
							</svg>
							<svg
								viewBox="0 0 24 24"
								fill="currentColor"
								className={cn(
									"col-start-1 row-start-1 size-4 transition-opacity duration-200 ease-out max-md:size-4.5",
									streaming ? "opacity-100" : "opacity-0",
								)}
								aria-hidden="true"
							>
								<rect x="4" y="4" width="16" height="16" rx="3" />
							</svg>
						</span>
					</button>
				</div>
			</div>

			<ModelSheet
				open={sheetOpen}
				onClose={() => onSheetOpen()}
				models={models}
				provider={provider}
				onProvider={onProvider}
				effort={effort}
				onEffort={onEffort}
				approvalMode={approvalMode}
				onApprovalMode={onApprovalMode}
				takesImages={takesImages}
				onConfigure={onConfigure}
			/>
		</div>
	);
}
