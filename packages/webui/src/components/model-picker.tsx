"use client";

import { Check, ChevronDown, X } from "lucide-react";
import { Children, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ApprovalMode, ModelInfo } from "@/lib/api";
import { cn } from "@/lib/utils";
import { t } from "@/lib/i18n";

/**
 * Reasoning levels in the order the backend lists them. `effort_levels`
 * excludes "off" (`getSupportedThinkingLevels` is filtered), so the gate that
 * decides whether a model can think at all has to allow for it.
 */
const EFFORT_LADDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Run modes, in the order the sheet lists them. The order is the ladder of
 * narrowing tool sets, not the order of the settings page: the mode decides
 * which tools the next turn may call, and `standard` is the one that starts it.
 */
const RUN_MODES: readonly { value: ApprovalMode; label: string; hint: string }[] = [
	{ value: "standard", label: t("标准"), hint: t("标准模式允许全部工具") },
	{ value: "plan", label: t("计划"), hint: t("计划模式会先规划再问你要不要执行") },
	{ value: "minimal", label: t("最小"), hint: t("最小模式只有 shell 工具") },
];

const EFFORT_LABELS: Record<string, string> = {
	off: t("关闭"),
	minimal: t("极低"),
	low: t("低"),
	medium: t("中"),
	high: t("高"),
	xhigh: t("极高"),
	max: t("最高"),
};

function effortLabel(level: string | null): string {
	if (!level) return t("默认");
	return EFFORT_LABELS[level] ?? level;
}

/** True when the model supports a real thinking level (anything but "off"). */
function canThink(model: ModelInfo | undefined): boolean {
	return Boolean(model?.effort_applicable) && model !== undefined && model.effort_levels.some((level) => level !== "off");
}

/** Levels to offer: the model's own list, or the ladder when it sends none. */
function effortChoices(model: ModelInfo | undefined): string[] {
	if (!model) return [];
	const listed = model.effort_levels.filter((level) => level !== "off");
	if (listed.length > 0) return listed;
	return EFFORT_LADDER.filter((level) => level !== "off");
}

/** Split the picker rows by origin: subscription logins first, models.json second. */
export function groupModels(models: readonly ModelInfo[]): { subscription: ModelInfo[]; custom: ModelInfo[] } {
	return {
		subscription: models.filter((model) => !model.is_custom),
		custom: models.filter((model) => model.is_custom),
	};
}

/**
 * Model + thinking effort, as one bottom sheet.
 *
 * Memoh puts both in a panel that slides up from the composer (its
 * composer-model-menu.vue), not in a dropdown anchored above the input: the
 * list is long, half of it would fall off a phone screen, and on the welcome
 * page the dropdown covered the greeting. The sheet is edge-to-edge on mobile,
 * a centered card above the bottom edge on desktop, and lists `订阅模型` and
 * `自定义模型` (collapsible) followed by `思考强度` and `运行模式` in one
 * scroll — picking a row closes it.
 *
 * `思考强度` is a flat list of rows, one level each, checkmark on the current
 * one, the way Memoh draws its reasoning submenu. The chip row it replaced
 * wrapped onto a second line past four levels, so `极高` and `最高` sat
 * somewhere else on the sheet than the rest, and the pill used `bg-foreground`
 * for the active level, the same weight as a primary button, which read as
 * "nothing selected" on the dark surface.
 */
export function ModelSheet({
	open,
	onClose,
	models,
	provider,
	onProvider,
	effort,
	onEffort,
	approvalMode,
	onApprovalMode,
	takesImages,
	onConfigure,
}: {
	open: boolean;
	onClose: () => void;
	models: ModelInfo[];
	provider: string;
	onProvider: (provider: string) => void;
	effort?: string | null;
	onEffort?: (level: string | null) => void;
	/** Run mode the daemon is in right now. */
	approvalMode: ApprovalMode;
	onApprovalMode: (mode: ApprovalMode) => void;
	/** The selected model accepts images; the section still lists the modes either way. */
	takesImages: boolean;
	onConfigure: () => void;
}) {
	const current = models.find((model) => model.provider === provider) ?? models[0];
	const activeEffort = effort ?? current?.reasoning_effort ?? null;
	const levels = onEffort && canThink(current) ? effortChoices(current) : [];
	const { subscription, custom } = groupModels(models);
	// The current model must stay visible when the sheet opens; folding either
	// group is remembered for the rest of the session.
	const [subscriptionOpen, setSubscriptionOpen] = useState(!current?.is_custom);
	const [customOpen, setCustomOpen] = useState(true);
	const [mounted, setMounted] = useState(false);
	const dialogRef = useRef<HTMLDialogElement>(null);

	// Two frames: the sheet has to exist with its closed transform before the
	// class flip, or the browser skips the transition entirely.
	useEffect(() => {
		if (!open) {
			setMounted(false);
			return;
		}
		const id = requestAnimationFrame(() => setMounted(true));
		return () => cancelAnimationFrame(id);
	}, [open]);

	useLayoutEffect(() => {
		const dialog = dialogRef.current;
		if (!open || !dialog) return;
		const previousFocus = document.activeElement;
		dialog.showModal();
		return () => {
			dialog.close();
			if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
		};
	}, [open]);

	if (!open) return null;

	return (
		<dialog
			ref={dialogRef}
			aria-label={t("模型")}
			onCancel={(event) => {
				event.preventDefault();
				onClose();
			}}
			onKeyDown={(event) => {
				if (event.key !== "Tab") return;
				const controls = event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled:not([tabindex='-1'])");
				const first = controls[0];
				const last = controls[controls.length - 1];
				if (!first || !last) return;
				if (event.shiftKey ? document.activeElement === first : document.activeElement === last) {
					event.preventDefault();
					(event.shiftKey ? last : first).focus();
				}
			}}
			className="overlay-fullscreen fixed inset-0 m-0 flex h-full max-h-none w-full max-w-none items-end justify-center overflow-hidden border-0 bg-transparent backdrop:bg-transparent md:items-center"
		>
			<button
				type="button"
				tabIndex={-1}
				aria-label={t("关闭")}
				onClick={onClose}
				className={cn(
					"absolute inset-0 cursor-default bg-black/40 transition-opacity duration-200",
					mounted ? "opacity-100" : "opacity-0",
				)}
			/>
			<div
				className={cn(
					"relative flex w-full flex-col",
					// One max-height cap for both sizes: two utilities (`max-h-…` and
					// `md:max-h-…`) land in the same property and the emitted order
					// made the desktop cap win below md as well.
					"max-h-[min(80dvh,calc(var(--app-height,100dvh)-2rem))]",
					// Desktop lifts the card off the bottom edge; the padding lives on
					// the wrapper, because the sheet itself is pinned to the edge and a
					// margin would only show a seam of scrim underneath it.
					"rounded-t-2xl bg-popover pb-[env(safe-area-inset-bottom)] md:w-[26rem] md:rounded-2xl md:pb-0",
					"transition-[opacity,translate] duration-200 ease-[cubic-bezier(0.32,0.72,0,1)]",
					mounted ? "translate-y-0 opacity-100" : "translate-y-full opacity-0",
					"md:translate-y-3 md:shadow-xl",
				)}
			>
				<header className="flex h-11 shrink-0 items-center gap-1 pl-4 pr-1.5">
					<span className="min-w-0 flex-1 truncate text-control font-medium text-foreground">{t("模型")}</span>
					<button
						type="button"
						aria-label={t("关闭")}
						onClick={onClose}
						className="grid size-9 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-overlay-hover hover:text-foreground max-md:size-11"
					>
						<X className="size-4" strokeWidth={1.75} />
					</button>
				</header>

				<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-3">
					{models.length === 0 ? (
						<div className="px-2 py-6 text-center">
							<p className="text-label text-muted-foreground">{t("还没有配置模型")}</p>
							<button
								type="button"
								onClick={() => {
									onClose();
									onConfigure();
								}}
								className="mt-2 h-8 rounded-full bg-foreground px-3 text-label text-background max-md:h-11"
							>
								{t("去设置")}
							</button>
						</div>
					) : (
						<>
							<ModelGroup
								label={t("订阅模型")}
								open={subscriptionOpen}
								onToggle={() => setSubscriptionOpen((open) => !open)}
								empty={t("没有订阅模型，先登录一个服务商")}
							>
								{subscription.map((model) =>
									modelRow(model, current, (provider) => {
										onProvider(provider);
										onClose();
									}),
								)}
							</ModelGroup>
							<div className="pt-1">
								<ModelGroup
									label={t("自定义模型")}
									open={customOpen}
									onToggle={() => setCustomOpen((open) => !open)}
									empty={t("没有自定义模型，在设置里添加一个")}
								>
									{custom.map((model) =>
										modelRow(model, current, (provider) => {
											onProvider(provider);
											onClose();
										}),
									)}
								</ModelGroup>
							</div>
						</>
					)}

					{takesImages ? null : (
						<p className="px-2.5 pb-1 text-caption text-muted-foreground">
							{t("当前模型不支持图片，请换一个视觉模型")}
						</p>
					)}

					{levels.length > 0 ? (
						<>
							<div className="pt-3">
								<SheetLabel>{t("思考强度")}</SheetLabel>
							</div>
							<div className="py-0.5">
								{levels.map((level) => {
									const active = level === activeEffort;
									return (
										<button
											key={level}
											type="button"
											aria-pressed={active}
											onClick={() => {
												onEffort?.(level);
												onClose();
											}}
											className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-overlay-hover max-md:min-h-11"
										>
											<span className="grid size-4 shrink-0 place-items-center">
												{active ? <Check className="size-3.5 text-brand" strokeWidth={2.25} /> : null}
											</span>
											<span className="min-w-0 flex-1 truncate text-control text-foreground">
												{effortLabel(level)}
											</span>
										</button>
									);
								})}
							</div>
						</>
					) : null}

					{/* Run mode sits under the thinking level because it is the other
					    per-turn switch: the level says how hard the model thinks, the
					    mode says which tools the turn may touch. A section, not a row
					    under 模型: switching it here closes the sheet, and the sheet
					    reopening on a mode the engine changed underneath it (a plan
					    turn ending in an approval) has to read as a mode, not a model. */}
					<div className="pt-3">
						<SheetLabel>{t("运行模式")}</SheetLabel>
					</div>
					<div className="py-0.5">
						{RUN_MODES.map((mode) => {
							const active = mode.value === approvalMode;
							return (
								<button
									key={mode.value}
									type="button"
									aria-pressed={active}
									onClick={() => {
										onApprovalMode(mode.value);
										onClose();
									}}
									className="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-overlay-hover max-md:min-h-11"
								>
									<span className="mt-0.5 grid size-4 shrink-0 place-items-center">
										{active ? <Check className="size-3.5 text-brand" strokeWidth={2.25} /> : null}
									</span>
									<span className="min-w-0 flex-1">
										<span className="block truncate text-control text-foreground">{mode.label}</span>
										<span className="block text-caption leading-4 text-muted-foreground">{mode.hint}</span>
									</span>
								</button>
							);
						})}
					</div>
				</div>
			</div>
		</dialog>
	);
}

/** One selectable model row, shared by both groups. */
function modelRow(
	model: ModelInfo,
	current: ModelInfo | undefined,
	onPick: (provider: string) => void,
) {
	const active = model.provider === current?.provider;
	return (
		<button
			key={model.provider}
			type="button"
			disabled={!model.available}
			title={model.available ? undefined : t("未配置凭证，补上 API Key 后可用")}
			onClick={() => onPick(model.provider)}
			className={cn(
				"flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors max-md:min-h-11",
				model.available ? "hover:bg-overlay-hover" : "opacity-45",
			)}
		>
			<span className="mt-0.5 grid size-4 shrink-0 place-items-center">
				{active ? <Check className="size-3.5 text-brand" strokeWidth={2.25} /> : null}
			</span>
			<span className="min-w-0 flex-1">
				<span className="block truncate text-control text-foreground">{model.model}</span>
				<span className="block truncate text-caption text-muted-foreground">
					{model.provider}
					{model.available ? "" : ` · ${t("未配置凭证")}`}
				</span>
			</span>
		</button>
	);
}

/** Collapsible section for one origin of models. */
function ModelGroup({
	label,
	open,
	onToggle,
	empty,
	children,
}: {
	label: string;
	open: boolean;
	onToggle: () => void;
	empty: string;
	children: ReactNode;
}) {
	return (
		<section>
			<button
				type="button"
				aria-expanded={open}
				onClick={onToggle}
				className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-caption font-[550] tracking-[-0.02em] text-muted-foreground/80 transition-colors hover:text-foreground max-md:min-h-11"
			>
				<ChevronDown className={cn("size-3.5 transition-transform", open ? "" : "-rotate-90")} strokeWidth={2} />
				<span className="min-w-0 flex-1 truncate">{label}</span>
			</button>
			{open ? (
				<div className="py-0.5">
					{Children.count(children) === 0 ? (
						<p className="px-2.5 py-1.5 text-caption text-muted-foreground">{empty}</p>
					) : (
						children
					)}
				</div>
			) : null}
		</section>
	);
}

/** Group label inside the sheet: same rung as the sidebar's section labels. */
function SheetLabel({ children }: { children: ReactNode }) {
	return (
		<p className="select-none px-2.5 pb-1 pt-2 text-caption font-[550] tracking-[-0.02em] text-muted-foreground/80">
			{children}
		</p>
	);
}
