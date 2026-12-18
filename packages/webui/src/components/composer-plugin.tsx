"use client";

import { X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { isPluginComponentEnabled } from "@/lib/build-components";
import { type ContextItem, lineRangeLabel } from "@/lib/context";
import type { EditorPluginClient } from "@/lib/editor-plugin-client";
import { pickHostTerminal } from "@/lib/host-bridge";
import { t } from "@/lib/i18n";
import "@/lib/plugin-i18n";

function terminalMentionAt(value: string, cursor: number): { start: number; end: number; value: string } | null {
	const before = value.slice(0, cursor);
	const match = before.match(/(^|\s)@([A-Za-z0-9_-]*)$/);
	if (!match) return null;
	const query = match[2] ?? "";
	if (!"terminal".startsWith(query.toLowerCase())) return null;
	return { start: cursor - match[0].length + match[1].length, end: cursor, value };
}

export interface ComposerPluginOptions {
	value: string;
	onChange: (value: string) => void;
	contextItems?: ContextItem[];
	onContextItems?: EditorPluginClient["updateContextItems"];
	draftId?: string;
	hostReady?: boolean;
	textareaRef: RefObject<HTMLTextAreaElement | null>;
}

export interface ComposerPluginController {
	items: ContextItem[];
	contextCards: ReactNode;
	mentionOverlay: ReactNode;
	onValueChange: (next: string, cursor: number) => void;
	onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
}

export function useComposerPlugin({
	value,
	onChange,
	contextItems,
	onContextItems,
	draftId,
	hostReady,
	textareaRef,
}: ComposerPluginOptions): ComposerPluginController {
	const [mention, setMention] = useState<ReturnType<typeof terminalMentionAt>>(null);
	const [pickingTerminal, setPickingTerminal] = useState(false);
	const terminalSelection = useRef<AbortController | undefined>(undefined);
	const contextEnabled = isPluginComponentEnabled() && hostReady === true && !!draftId;
	const items = contextEnabled ? (contextItems ?? []) : [];
	const mentionOpen = contextEnabled && mention !== null && mention.value === value;

	useEffect(() => {
		if (!contextEnabled || (mention && mention.value !== value)) setMention(null);
	}, [contextEnabled, mention, value]);

	useEffect(() => () => terminalSelection.current?.abort(), []);

	const chooseTerminal = async () => {
		if (!draftId || !mentionOpen || !mention || terminalSelection.current || textareaRef.current?.value !== mention.value) return;
		const selection = new AbortController();
		terminalSelection.current = selection;
		setPickingTerminal(true);
		const item = await pickHostTerminal(draftId, selection.signal);
		terminalSelection.current = undefined;
		if (!textareaRef.current) return;
		setPickingTerminal(false);
		if (selection.signal.aborted || textareaRef.current.value !== mention.value || !item) return;
		if (!onContextItems?.((current) => [...current, item])) return;
		const before = value.slice(0, mention.start);
		const after = value.slice(mention.end);
		const removeSpace = /\S $/.test(before) && /^ \S/.test(after);
		onChange(`${removeSpace ? before.slice(0, -1) : before}${after}`);
		setMention(null);
		textareaRef.current?.focus();
	};

	const contextCards =
		items.length === 0
			? null
			: items.map((item) => (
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
										(current) => current.map((entry) =>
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
								onContextItems?.((current) => current.filter((entry) => entry.id !== item.id));
							}}
							className="absolute right-1 top-1 grid size-4 place-items-center rounded-full text-muted-foreground hover:text-foreground"
						>
							<X className="size-3" />
						</button>
					</div>
				));

	const mentionOverlay = mentionOpen ? (
		<button
			type="button"
			disabled={pickingTerminal}
			onMouseDown={(event) => event.preventDefault()}
			onClick={() => void chooseTerminal()}
			className="absolute bottom-full left-2 z-30 mb-1 rounded-xl border border-border bg-popover px-3 py-2 text-label text-popover-foreground shadow-lg"
		>
			{t("选择终端")}
		</button>
	) : null;

	const onValueChange = (next: string, cursor: number) => {
		terminalSelection.current?.abort();
		setMention(contextEnabled ? terminalMentionAt(next, cursor) : null);
	};

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
		if (mentionOpen && event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
			event.preventDefault();
			void chooseTerminal();
			return true;
		}
		if (event.key === "Escape" && mentionOpen) {
			event.preventDefault();
			terminalSelection.current?.abort();
			setMention(null);
			return true;
		}
		return false;
	};

	return { items, contextCards, mentionOverlay, onValueChange, onKeyDown };
}
