"use client";

import { FileWarning, Loader2, Save, X } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiError, type FileContent, readFile, writeFile } from "@/lib/api";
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

function inPlaceSaveReason(cause: unknown): string | undefined {
	if (!(cause instanceof ApiError)) return undefined;
	switch (cause.code) {
		case "save_parent_directory_permission":
			return t("父目录权限不足，无法原子保存。草稿已保留。");
		case "save_selinux_context":
			return t("无法确认原子保存能保留 SELinux 标签。草稿已保留。");
		case "save_hard_links":
			return t("这个文件有多个硬链接，无法原子保存。草稿已保留。");
		case "save_python_unavailable":
			return t("缺少 Python 3，无法在原子保存时保留文件的扩展属性。草稿已保留。");
		default:
			return undefined;
	}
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
	const [error, setError] = useState<{ message: string; offerInPlace?: boolean } | null>(null);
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
				if (!cancelled) setError({ message: cause instanceof Error ? cause.message : String(cause) });
			});
		return () => {
			cancelled = true;
		};
	}, [path]);

	const name = path.split("/").filter(Boolean).pop() ?? path;
	const language = languageOf(path);
	const originalDraft = file?.content.replace(/\r\n?/g, "\n");
	const dirty = draft !== null && draft !== originalDraft;

	async function save(mode?: "in_place") {
		if (draft === null || !file?.version || saving) return;
		setSaving(true);
		setError(null);
		try {
			// The textarea exposes LF in its value even for a CRLF file.
			const usesCrlf = file.content.includes("\r\n") && !/(?<!\r)\n|\r(?!\n)/.test(file.content);
			const content = usesCrlf ? draft.replaceAll("\n", "\r\n") : draft;
			const saved = await writeFile(file.path, content, file.version, mode);
			setFile({ ...file, ...saved, content });
			setDraft((current) => (current === draft ? null : current));
		} catch (cause) {
			const problem = cause instanceof Error ? cause.message : String(cause);
			const reason = !mode ? inPlaceSaveReason(cause) : undefined;
			if (reason) {
				setError({ message: reason, offerInPlace: true });
			} else if (mode === "in_place" && !(cause instanceof ApiError && cause.status === 409)) {
				setError({ message: `${t("原地保存失败，磁盘上的文件可能只写入了一部分。草稿已保留。")} ${problem}` });
			} else {
				setError({ message: problem });
			}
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
					<div className="mb-3 rounded-xl bg-destructive/12 px-3 py-2 text-label text-destructive">
						<p role="alert">{error.message}</p>
						{error.offerInPlace && dirty ? (
							<>
								<p className="mt-1">{t("原地保存会更新同一文件的所有硬链接名。写入中断可能留下不完整的文件。")}</p>
								<button
									type="button"
									onClick={() => void save("in_place")}
									disabled={saving}
									className="mt-2 rounded-lg border border-current px-2.5 py-1 font-medium disabled:opacity-40"
								>
									{t("原地保存")}
								</button>
							</>
						) : null}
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
								value={draft ?? originalDraft ?? ""}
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
								onClick={() => setDraft(originalDraft ?? "")}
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
