"use client";

import { FileWarning, Loader2, Save, X } from "lucide-react";
import { useEffect, useState } from "react";
import { type FileContent, readFile, writeFile } from "@/lib/api";
import { Markdown } from "@/components/markdown";
import { cn } from "@/lib/utils";
import { t } from "@/lib/i18n";

function languageOf(path: string): string {
	const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
	const map: Record<string, string> = {
		ts: "typescript",
		tsx: "tsx",
		js: "javascript",
		jsx: "javascript",
		mjs: "javascript",
		cjs: "javascript",
		json: "json",
		css: "css",
		html: "html",
		md: "markdown",
		py: "python",
		rs: "rust",
		go: "go",
		sh: "bash",
		yml: "yaml",
		yaml: "yaml",
		sql: "sql",
	};
	return map[ext] ?? "";
}

/**
 * Inline file view for the workspace. The daemon cannot focus a host editor, so
 * the sidebar opens the file here: markdown renders, everything else shows as a
 * fenced code block through the shared highlighter. Editable text files can be
 * saved back over `/fs/write`.
 */
export function FileViewer({
	path,
	onClose,
}: {
	path: string;
	onClose: () => void;
}) {
	const [file, setFile] = useState<FileContent | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [draft, setDraft] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		let cancelled = false;
		setFile(null);
		setError(null);
		setDraft(null);
		void readFile(path)
			.then((result) => {
				if (!cancelled) setFile(result);
			})
			.catch((cause) => {
				if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
			});
		return () => {
			cancelled = true;
		};
	}, [path]);

	const name = path.split("/").filter(Boolean).pop() ?? path;
	const language = languageOf(path);
	const dirty = draft !== null && draft !== file?.content;

	async function save() {
		if (draft === null || !file?.version || saving) return;
		setSaving(true);
		setError(null);
		try {
			const saved = await writeFile(file.path, draft, file.version);
			setFile({ ...file, ...saved, content: draft });
			setDraft((current) => (current === draft ? null : current));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	}

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			{/* On a phone the pane name is in the MobileBar and the back arrow
			    there is the way out, so this row keeps only the actions that have
			    no MobileBar counterpart. With nothing to show (PATH is hidden, the
			    file is clean) the row would be an empty 48px strip, so it only
			    exists on a phone once Save is reachable. */}
			<header
				className={cn(
					"flex h-12 shrink-0 items-center gap-2 border-b border-border px-3 max-md:justify-end",
					!dirty && "max-md:hidden",
				)}
			>
				<span
					className="min-w-0 flex-1 truncate font-mono text-label text-muted-foreground max-md:hidden"
					title={path}
				>
					{path}
				</span>
				{dirty ? (
					<button
						type="button"
						onClick={() => void save()}
					disabled={saving || !file?.version}
						className="press press-fill inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-label font-medium text-background disabled:opacity-40"
					>
						<Save className="size-3.5" />
						{saving ? t("保存中…") : t("保存")}
					</button>
				) : null}
				<button
					type="button"
					aria-label={t("关闭文件")}
					title={t("关闭文件")}
					onClick={onClose}
					className="grid size-8 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-overlay-hover hover:text-foreground max-md:hidden"
				>
					<X className="size-4" strokeWidth={1.75} />
				</button>
			</header>

			<div className="min-h-0 flex-1 overflow-auto px-4 py-4">
				{error ? (
					<div role="alert" className="mb-3 rounded-xl bg-destructive/12 px-3 py-2 text-label text-destructive">
						{error}
					</div>
				) : null}
				{file === null ? (
					error ? null : (
						<div className="flex items-center gap-2 text-control text-muted-foreground">
							<Loader2 className="size-3.5 animate-spin" />
							{t("加载中…")}
						</div>
					)
				) : (file.binary || file.truncated) && draft === null ? (
					<div className="flex items-center gap-2 rounded-xl border border-border px-3 py-3 text-label text-muted-foreground">
						<FileWarning className="size-4 shrink-0" />
						{file.truncated ? t("文件过大，无法预览") : t("二进制文件，无法预览")}
						<span className="text-muted-foreground/60">({file.size} B)</span>
					</div>
				) : (
					<div className="mx-auto w-full max-w-[900px]">
						{language === "markdown" && draft === null ? (
							<Markdown content={file.content} />
						) : (
							<textarea
								value={draft ?? file.content}
								spellCheck={false}
								onChange={(event) => setDraft(event.target.value)}
								className={cn(
									"min-h-[60vh] w-full resize-none rounded-xl border border-border bg-surface-editor p-3",
									"font-mono text-label leading-[1.6] text-foreground outline-none focus:border-input",
								)}
							/>
						)}
						{language === "markdown" && draft === null ? (
							<button
								type="button"
								onClick={() => setDraft(file.content)}
								className="mt-3 h-8 rounded-lg border border-border px-2.5 text-label text-muted-foreground transition-colors hover:bg-overlay-hover hover:text-foreground"
							>
								{t("编辑")}
							</button>
						) : null}
						<p className="pb-3 pt-2 text-caption text-muted-foreground">
							{file.size} B · {language || "text"}
						</p>
					</div>
				)}
			</div>
		</div>
	);
}
