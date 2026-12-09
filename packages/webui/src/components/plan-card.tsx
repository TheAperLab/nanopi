"use client";

import { Check, Circle, Loader2, X } from "lucide-react";
import type { PlanItem } from "@/lib/api";
import { cn } from "@/lib/utils";
import { t } from "@/lib/i18n";

/**
 * Progress on the session plan mirrored from `todo` results. A plan can span
 * turns, and a reply can continue after its last step, so visibility follows
 * the remaining steps rather than whether the reply is streaming.
 */
export function PlanCard({ items, streaming }: { items: PlanItem[]; streaming: boolean }) {
	const current = items.find((item) => item.status === "in_progress") ?? items.find((item) => item.status === "pending");
	if (!current) return null;

	const done = items.filter((item) => item.status === "completed").length;

	return (
		<div className="mx-auto w-full max-w-[840px] px-4 pb-2 sm:px-6 lg:px-10">
			<div className="rounded-2xl border border-border bg-card p-3.5">
				<div className="flex items-center gap-2">
					<span className="grid size-4 shrink-0 place-items-center">
						{streaming ? (
							<Loader2 className="size-3.5 animate-spin text-muted-foreground" />
						) : (
							<Circle className="size-3.5 text-muted-foreground" strokeWidth={1.75} />
						)}
					</span>
					<span className="min-w-0 flex-1 truncate text-label font-medium text-foreground">
						{done}/{items.length} {t("步骤")}
						<span className="ml-1.5 font-normal text-muted-foreground">{current.text}</span>
					</span>
				</div>
				<ol className="mt-2 space-y-1">
					{items.map((item) => (
						<PlanRow key={item.id} item={item} />
					))}
				</ol>
			</div>
		</div>
	);
}

function PlanRow({ item }: { item: PlanItem }) {
	const cancelled = item.status === "cancelled";
	return (
		<li className="flex items-start gap-2 text-control leading-5">
			<span className="mt-0.5 grid size-4 shrink-0 place-items-center">
				{item.status === "completed" ? (
					<Check className="size-3.5 text-success/80" strokeWidth={2} />
				) : item.status === "in_progress" ? (
					<Loader2 className="size-3.5 animate-spin text-brand" />
				) : cancelled ? (
					<X className="size-3.5 text-muted-foreground/60" strokeWidth={2} />
				) : (
					<span className="size-1.5 rounded-full bg-muted-foreground/40" />
				)}
			</span>
			<span
				className={cn(
					"min-w-0 flex-1 break-words",
					cancelled
						? "text-muted-foreground/60 line-through"
						: item.status === "completed"
							? "text-muted-foreground"
							: "text-foreground",
				)}
			>
				{item.text}
				{item.isVerification ? (
					<span className="ml-1.5 text-caption text-muted-foreground/70">{t("验证")}</span>
				) : null}
			</span>
		</li>
	);
}
