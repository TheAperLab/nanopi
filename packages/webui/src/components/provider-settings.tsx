"use client";

import { Check, KeyRound, LogIn, Pencil, Plus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
	type ConfigInfo,
	type DiscoveredModelInfo,
	type ModelInfo,
	type OAuthFlowStatus,
	type OAuthProviderInfo,
	type ProviderAccountInfo,
	type ProviderPresetInfo,
	addAccountModels,
	answerOAuthPrompt,
	cancelOAuthLogin,
	editAccountModel,
	createAccount,
	deleteAccount,
	deleteAccountModel,
	discoverProviderModels,
	editAccount,
	getOAuthStatus,
	logoutOAuthProvider,
	startOAuthLogin,
} from "@/lib/api";
import { cn } from "@/lib/utils";
import { t } from "@/lib/i18n";

/** Host of a base URL, so an endpoint can be matched to the site it belongs to. */
function hostOf(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		return new URL(url).host;
	} catch {
		return undefined;
	}
}

const FALLBACK_PRESETS: ProviderPresetInfo[] = [
	{ id: "anthropic", display_name: "Anthropic", type: "anthropic", default_base_url: "https://api.anthropic.com", requires_api_key: true },
	{ id: "openai", display_name: "OpenAI", type: "openai", default_base_url: "https://api.openai.com/v1", requires_api_key: true },
	{ id: "openrouter", display_name: "OpenRouter", type: "openai", default_base_url: "https://openrouter.ai/api/v1", requires_api_key: true },
	{ id: "deepseek", display_name: "DeepSeek", type: "openai", default_base_url: "https://api.deepseek.com/v1", requires_api_key: true },
	{ id: "openai-compatible", display_name: "OpenAI-compatible", type: "openai", default_base_url: "", requires_api_key: false },
];

type Mode = { kind: "list" } | { kind: "add" } | { kind: "edit"; account: ProviderAccountInfo };

const inputClass =
	"h-9 w-full rounded-lg border border-border bg-background px-2.5 text-[12.5px] text-foreground outline-none placeholder:text-muted-foreground focus:border-foreground/30";

export function ProviderSettings({
	config,
	models,
	provider,
	onProvider,
	onRefresh,
}: {
	config: ConfigInfo | null;
	models: ModelInfo[];
	provider: string;
	onProvider: (provider: string) => void;
	onRefresh: () => Promise<void>;
}) {
	const [mode, setMode] = useState<Mode>({ kind: "list" });
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const accounts = config?.provider_accounts ?? [];
	const enabledPatterns = config?.enabled_models ?? [];
	const presets = useMemo(() => {
		const list = [...(config?.provider_presets ?? []), ...(config?.provider_protocols ?? [])];
		return list.length > 0 ? list : FALLBACK_PRESETS;
	}, [config?.provider_presets, config?.provider_protocols]);

	async function act(run: () => Promise<unknown>) {
		setBusy(true);
		setError(null);
		try {
			await run();
			await onRefresh();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	}

	if (mode.kind === "add") {
		return (
			<AddProviderForm
				presets={presets}
				busy={busy}
				error={error}
				onCancel={() => setMode({ kind: "list" })}
				onSubmit={(body) =>
					act(async () => {
						await createAccount(body);
						setMode({ kind: "list" });
					})
				}
			/>
		);
	}

	if (mode.kind === "edit") {
		return (
			<EditProviderForm
				account={mode.account}
				models={models}
				busy={busy}
				error={error}
				onBack={() => setMode({ kind: "list" })}
				onSave={(body) =>
					act(async () => {
						await editAccount(mode.account.id, body);
					})
				}
				onAddModel={(model) =>
					act(async () => {
						await addAccountModels(mode.account.id, [model]);
					})
				}
				onDeleteModel={(modelId) =>
					act(async () => {
						await deleteAccountModel(mode.account.id, modelId);
					})
				}
				onEffort={(modelId, effort) =>
					act(async () => {
						await editAccountModel(mode.account.id, modelId, {
							...(effort ? { reasoning_effort: effort } : { clear_reasoning_effort: true }),
						});
					})
				}
			/>
		);
	}

	return (
		<div>
			<div className="flex items-start justify-between gap-3">
				<div>
					<h1 className="text-[18px] font-semibold tracking-[-0.02em]">{t('模型')}</h1>
					<p className="mt-1 text-[12.5px] text-muted-foreground">
						{t("管理模型 provider 和 API key。保存后立即出现在 composer 的模型选择器中。")}
					</p>
				</div>
				<button
					type="button"
					onClick={() => {
						setError(null);
						setMode({ kind: "add" });
					}}
					className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-foreground px-2.5 text-[12px] font-medium text-background transition-opacity hover:opacity-85"
				>
					<Plus className="size-3.5" />
					{t("添加 Provider")}
				</button>
			</div>

			{error ? <p className="mt-3 text-[11.5px] text-destructive">{error}</p> : null}

			{models.length > 0 ? (
				<div className="mt-4">
					<h2 className="text-[12px] font-medium text-muted-foreground">{t('当前使用')}</h2>
					{enabledPatterns.length > 0 ? (
						<p className="mt-1 text-[11px] text-muted-foreground">
							{t("CLI 的 enabledModels 已限定模型范围，选择器只列出匹配的模型。")}
						</p>
					) : null}
					<div className="mt-1.5 overflow-hidden rounded-xl border border-border">
						{models.map((model, index) => (
							<button
								key={model.provider}
								type="button"
								onClick={() => onProvider(model.provider)}
								className={cn(
									"flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-overlay-hover",
									index > 0 && "border-t border-border-soft",
								)}
							>
								<span className="grid size-4 shrink-0 place-items-center">
									{model.provider === provider ? <Check className="size-3.5 text-brand" /> : null}
								</span>
								<span className="min-w-0 flex-1">
									<span className="block truncate text-[12.5px] text-foreground">{model.model}</span>
									<span className="block truncate text-[10.5px] text-muted-foreground">
										{model.provider} · {model.provider_type}
									</span>
								</span>
							</button>
						))}
					</div>
				</div>
			) : null}

			<h2 className="mt-6 text-[12px] font-medium text-muted-foreground">Providers</h2>
			<div className="mt-2 space-y-2">
				{(config?.oauth_providers ?? []).map((entry) => (
					<OAuthProviderCard
						key={entry.id}
						entry={entry}
						models={models}
						busy={busy}
						onRefresh={onRefresh}
					/>
				))}
				{accounts.length === 0 && (config?.oauth_providers ?? []).length === 0 ? (
					<div className="rounded-xl border border-dashed border-border px-4 py-10 text-center">
						<p className="text-[12.5px] text-muted-foreground">{t('还没有 Provider')}</p>
						<p className="mt-1 text-[11px] text-muted-foreground/70">
							{t("添加一个 provider 和模型后即可开始对话。")}
						</p>
					</div>
				) : (
					accounts.map((account) => (
						<AccountCard
							key={account.id}
							account={account}
							models={models}
							busy={busy}
							onEdit={() => {
								setError(null);
								setMode({ kind: "edit", account });
							}}
							onDelete={() =>
								act(async () => {
									await deleteAccount(account.id);
								})
							}
						/>
					))
				)}
			</div>
		</div>
	);
}

/**
 * How long one /extra/oauth/status poll parks. The server holds the request
 * until the flow moves or the wait expires, so this is the page's poll interval.
 */
const OAUTH_POLL_SECONDS = 20;

/** Cap on the local poll loop: a login that never settles must not poll forever. */
const OAUTH_POLL_LIMIT_MS = 15 * 60_000;

/**
 * One subscription provider, signed in from the browser.
 *
 * A login runs on the daemon, not in the page: the browser is only one of the
 * two things the flow talks to. The provider may open its own callback server
 * (OpenAI, Anthropic) so the token never passes through the page, and it may
 * ask a question only the page can answer (which login method, or the pasted
 * authorization code). `/extra/oauth/status` carries both halves, so the card
 * renders whichever step the flow is on and posts the answer back.
 */
function OAuthProviderCard({
	entry,
	models,
	busy,
	onRefresh,
}: {
	entry: OAuthProviderInfo;
	models: ModelInfo[];
	busy: boolean;
	onRefresh: () => Promise<void>;
}) {
	const [flow, setFlow] = useState<string | null>(null);
	const [status, setStatus] = useState<OAuthFlowStatus | null>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [draft, setDraft] = useState<{ promptId: string; value: string } | null>(null);
	const [confirming, setConfirming] = useState(false);
	// The poll loop reads the flow id through a ref: the state value captured
	// when the effect ran would keep polling a flow the user already cancelled.
	const flowRef = useRef<string | null>(null);
	const answeredPrompt = useRef<string | null>(null);

	const usable = models.filter((model) => model.provider_type === entry.id && model.available);

	useEffect(() => {
		flowRef.current = flow;
	}, [flow]);

	useEffect(() => {
		if (!flow) return;
		const startedAt = Date.now();
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const poll = async () => {
			if (cancelled) return;
			let next: OAuthFlowStatus;
			try {
				next = await getOAuthStatus(flow, OAUTH_POLL_SECONDS);
			} catch (cause) {
				// A failed poll is not a failed login: the flow may still be alive on
				// the daemon, so retry with a backoff until the cap instead of dropping it.
				if (cancelled) return;
				setError(cause instanceof Error ? cause.message : String(cause));
				if (Date.now() - startedAt < OAUTH_POLL_LIMIT_MS) timer = setTimeout(() => void poll(), 2_000);
				return;
			}
			if (cancelled) return;
			setStatus(next.prompt?.id === answeredPrompt.current ? { ...next, prompt: undefined } : next);
			if (next.status !== "pending") {
				// A credential was stored (or the flow failed): the provider list and
				// the model picker both changed underneath the settings page.
				setFlow(null);
				await onRefresh().catch(() => undefined);
				return;
			}
			if (Date.now() - startedAt < OAUTH_POLL_LIMIT_MS) timer = setTimeout(() => void poll(), 0);
		};
		void poll();
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
		};
	}, [flow, onRefresh]);

	async function start() {
		setPending(true);
		setError(null);
		setStatus(null);
		setDraft(null);
		answeredPrompt.current = null;
		try {
			const result = await startOAuthLogin(entry.id);
			setFlow(result.flow_id);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setPending(false);
		}
	}

	async function answer(promptId: string, value: string) {
		const active = flowRef.current;
		if (!active || pending || answeredPrompt.current === promptId) return;
		setPending(true);
		setError(null);
		try {
			await answerOAuthPrompt(active, promptId, value);
			if (flowRef.current !== active) return;
			answeredPrompt.current = promptId;
			setStatus((current) => current?.prompt?.id === promptId ? { ...current, prompt: undefined } : current);
			setDraft((current) => current?.promptId === promptId ? null : current);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setPending(false);
		}
	}

	async function cancel() {
		const active = flowRef.current;
		setFlow(null);
		setStatus(null);
		setError(null);
		if (!active) return;
		await cancelOAuthLogin(active).catch(() => undefined);
	}

	async function logout() {
		setPending(true);
		setError(null);
		try {
			await logoutOAuthProvider(entry.id);
			setConfirming(false);
			await onRefresh();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setPending(false);
		}
	}

	const running = flow !== null;
	const prompt = running ? status?.prompt : undefined;
	const promptValue = draft && draft.promptId === prompt?.id ? draft.value : "";
	const device = running ? status?.device_code : undefined;

	return (
		<div className="rounded-xl border border-border p-3">
			<div className="flex items-start gap-3">
				<span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
					<LogIn className="size-4" strokeWidth={1.75} />
				</span>
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
						<span className="text-[13px] font-medium text-foreground">{entry.name}</span>
						<span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
							OAuth
						</span>
						{entry.logged_in ? (
							<span className="inline-flex items-center gap-0.5 text-[10px] text-success">
								<Check className="size-3" />
								{t("已登录")}
							</span>
						) : (
							<span className="text-[10px] text-muted-foreground">{t("未登录")}</span>
						)}
					</div>
					<p className="mt-0.5 text-[10.5px] text-muted-foreground">
						{t("在浏览器完成登录，token 存在本机。")}
					</p>
					{usable.length > 0 ? (
						<p className="mt-1 truncate font-mono text-[10.5px] text-muted-foreground">
							{usable.length} {t("个模型")}
						</p>
					) : null}
				</div>
				<div className="flex shrink-0 items-center gap-1">
					{confirming ? null : (
						<button
							type="button"
							onClick={() => void start()}
							disabled={busy || pending || running}
							className="h-7 max-w-[10rem] truncate rounded-lg bg-foreground px-2.5 text-[11.5px] font-medium text-background transition-opacity hover:opacity-85 disabled:opacity-40"
						>
							{entry.login_label ?? t("登录")}
						</button>
					)}
					{entry.logged_in ? (
						<button
							type="button"
							onClick={() => setConfirming(true)}
							disabled={busy || pending || running}
							className="grid size-7 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
							aria-label={t("退出登录")}
							title={t("退出登录")}
						>
							<Trash2 className="size-3.5" />
						</button>
					) : null}
				</div>
			</div>

			{confirming ? (
				<div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-2">
					<span className="text-[11.5px] text-destructive">
						{t("退出")} {entry.name} {t("登录？")}
					</span>
					<span className="flex shrink-0 items-center gap-1">
						<button
							type="button"
							onClick={() => setConfirming(false)}
							className="h-7 rounded-md px-2 text-[11.5px] text-muted-foreground hover:bg-overlay-hover hover:text-foreground"
						>
							{t("取消")}
						</button>
						<button
							type="button"
							onClick={() => void logout()}
							disabled={pending}
							className="h-7 rounded-md bg-destructive px-2 text-[11.5px] font-medium text-white disabled:opacity-50"
						>
							{t("退出登录")}
						</button>
					</span>
				</div>
			) : null}

			{running ? (
				<div className="mt-3 space-y-2 rounded-lg border border-border-soft bg-muted/30 p-2.5">
					{device ? (
						<div className="space-y-1">
							<p className="text-[11.5px] text-foreground">{t("打开下面的地址并输入代码：")}</p>
							<a
								href={device.verificationUri}
								target="_blank"
								rel="noreferrer"
								className="block truncate font-mono text-[11px] text-brand underline underline-offset-2"
							>
								{device.verificationUri}
							</a>
							<div className="flex items-center gap-2">
								<code className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[12px] tracking-[0.12em]">
									{device.userCode}
								</code>
								<button
									type="button"
									onClick={() => void navigator.clipboard?.writeText(device.userCode)}
									className="text-[11px] text-muted-foreground hover:text-foreground"
								>
									{t("复制")}
								</button>
							</div>
						</div>
					) : null}
					{status?.url && !device ? (
						<a
							href={status.url}
							target="_blank"
							rel="noreferrer"
							className="inline-flex h-7 items-center rounded-lg border border-border px-2.5 text-[11.5px] text-foreground transition-colors hover:bg-overlay-hover"
						>
							{t("打开授权页面")}
						</a>
					) : null}
					{status?.info ? <p className="text-[11px] text-muted-foreground">{status.info}</p> : null}
					{prompt ? (
						<div className="space-y-1.5 border-t border-border-soft pt-2">
							<p className="text-[11.5px] text-foreground">{prompt.message}</p>
							{prompt.type === "select" ? (
								<div className="flex flex-wrap gap-1.5">
									{(prompt.options ?? []).map((option) => (
										<button
											key={option.id}
											type="button"
											disabled={pending}
											onClick={() => void answer(prompt.id, option.id)}
											className="h-7 rounded-lg border border-border px-2.5 text-[11.5px] text-foreground transition-colors hover:bg-overlay-hover disabled:opacity-40"
										>
											{option.label}
										</button>
									))}
								</div>
							) : (
								<form
									onSubmit={(event) => {
										event.preventDefault();
										void answer(prompt.id, promptValue);
									}}
									className="flex items-center gap-1.5"
								>
									<input
										type={prompt.type === "secret" ? "password" : "text"}
										value={promptValue}
										onChange={(event) => setDraft({ promptId: prompt.id, value: event.target.value })}
										placeholder={prompt.placeholder}
										autoComplete="off"
										className="h-8 w-full rounded-lg border border-border bg-background px-2 text-[12px] text-foreground outline-none placeholder:text-muted-foreground focus:border-foreground/30"
									/>
									<button
										type="submit"
										disabled={pending}
										className="h-8 shrink-0 rounded-lg bg-foreground px-2.5 text-[11.5px] font-medium text-background transition-opacity hover:opacity-85 disabled:opacity-40"
									>
										{t("提交")}
									</button>
								</form>
							)}
						</div>
					) : (
						<p className="text-[11px] text-muted-foreground">{t("等待浏览器完成…")}</p>
					)}
					<button
						type="button"
						onClick={() => void cancel()}
						className="text-[11px] text-muted-foreground hover:text-foreground"
					>
						{t("取消")}
					</button>
				</div>
			) : null}

			{status?.status === "error" && !running ? (
				<p className="mt-2 text-[11.5px] text-destructive">{status.error}</p>
			) : null}
			{error ? <p className="mt-2 text-[11.5px] text-destructive">{error}</p> : null}
		</div>
	);
}

/**
 * Models of this account the runtime will not offer, i.e. unavailable entries
 * reported for the same provider id. The CLI drops them too when the provider
 * resolves no credential, so the card marks them instead of implying they chat.
 */
function unusableModels(account: ProviderAccountInfo, models: ModelInfo[]): string[] {
	const usable = new Set(
		models.filter((model) => model.provider_type === account.id && model.available).map((model) => model.model),
	);
	return account.model_ids.filter((model) => !usable.has(model));
}

function AccountCard({
	account,
	models,
	busy,
	onEdit,
	onDelete,
}: {
	account: ProviderAccountInfo;
	models: ModelInfo[];
	busy: boolean;
	onEdit: () => void;
	onDelete: () => void;
}) {
	const [confirming, setConfirming] = useState(false);
	const unusable = unusableModels(account, models);

	return (
		<div className="rounded-xl border border-border p-3">
			<div className="flex items-start gap-3">
				<span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
					<KeyRound className="size-4" strokeWidth={1.75} />
				</span>
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
						<span className="text-[13px] font-medium text-foreground">
							{account.label || account.display_name || account.id}
						</span>
						<span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
							{account.provider}
						</span>
						{account.has_api_key ? (
							<span className="inline-flex items-center gap-0.5 text-[10px] text-success">
								<Check className="size-3" />
								{t("已保存密钥")}
							</span>
						) : (
							<span className="text-[10px] text-muted-foreground">{t('无密钥')}</span>
						)}
						{account.managed ? (
							<span className="text-[10px] text-muted-foreground">{t('受管理')}</span>
						) : null}
						{unusable.length > 0 ? (
							<span className="text-[10px] text-muted-foreground">{t("未配置凭证")}</span>
						) : null}
					</div>
					{account.base_url ? (
						<p className="mt-0.5 truncate font-mono text-[10.5px] text-muted-foreground">
							{account.base_url}
							{account.site_endpoints && hostOf(account.base_url) === hostOf(account.site_endpoints.site)
								? ` ${t("（中国站点）")}`
								: null}
						</p>
					) : null}
					<div className="mt-2 flex flex-wrap gap-1">
						{account.model_ids.length === 0 ? (
							<span className="text-[11px] text-muted-foreground">{t('暂无模型')}</span>
						) : (
							account.model_ids.map((model) => (
								<span
									key={model}
									className={cn(
										"rounded-full border border-border-soft bg-muted/40 px-2 py-0.5 font-mono text-[10.5px] text-foreground/75",
										unusable.includes(model) && "text-muted-foreground line-through",
									)}
								>
									{model}
								</span>
							))
						)}
					</div>
				</div>
				<div className="flex shrink-0 items-center gap-1">
					<button
						type="button"
						onClick={onEdit}
						disabled={busy}
						className="grid size-7 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-overlay-hover hover:text-foreground disabled:opacity-40"
						aria-label={t("编辑")}
						title={t("编辑")}
					>
						<Pencil className="size-3.5" />
					</button>
					<button
						type="button"
						onClick={() => setConfirming(true)}
						disabled={busy || account.managed}
						className="grid size-7 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
						aria-label={t("删除")}
						title={t("删除")}
					>
						<Trash2 className="size-3.5" />
					</button>
				</div>
			</div>

			{confirming ? (
				<div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-2">
					<span className="text-[11.5px] text-destructive">
						{t("删除")} {account.label || account.id} {t("及其全部模型？")}
					</span>
					<span className="flex shrink-0 items-center gap-1">
						<button
							type="button"
							onClick={() => setConfirming(false)}
							className="h-7 rounded-md px-2 text-[11.5px] text-muted-foreground hover:bg-overlay-hover hover:text-foreground"
						>
							{t("取消")}
						</button>
						<button
							type="button"
							onClick={onDelete}
							disabled={busy}
							className="h-7 rounded-md bg-destructive px-2 text-[11.5px] font-medium text-white disabled:opacity-50"
						>
							{t("删除")}
						</button>
					</span>
				</div>
			) : null}
		</div>
	);
}

function AddProviderForm({
	presets,
	busy,
	error,
	onCancel,
	onSubmit,
}: {
	presets: ProviderPresetInfo[];
	busy: boolean;
	error: string | null;
	onCancel: () => void;
	onSubmit: (body: {
		id?: string;
		provider: string;
		display_name?: string;
		base_url?: string;
		api_key?: string;
		models: { model: string; display_name?: string }[];
	}) => void;
}) {
	const [presetId, setPresetId] = useState(presets[0]?.id ?? "openai");
	const [id, setId] = useState("");
	const preset = presets.find((item) => item.id === presetId) ?? presets[0];
	const [displayName, setDisplayName] = useState("");
	const [baseUrl, setBaseUrl] = useState(preset?.default_base_url ?? "");
	const [apiKey, setApiKey] = useState("");
	const [model, setModel] = useState("");
	const [modelName, setModelName] = useState("");
	const [discoveries, setDiscoveries] = useState<DiscoveredModelInfo[]>([]);
	const [discoverError, setDiscoverError] = useState<string | null>(null);
	const [discovering, setDiscovering] = useState(false);
	const [picked, setPicked] = useState<string[]>([]);

	async function discover() {
		setDiscovering(true);
		setDiscoverError(null);
		// A preset with per-site endpoints is probed by the vendor's hosts, so the
		// key alone decides between them instead of the user guessing the site.
		const probeSites = Boolean(preset?.site_endpoints);
		try {
			const result = await discoverProviderModels({
				type: preset?.type ?? "openai",
				preset: preset?.id,
				base_url: probeSites ? undefined : baseUrl.trim() || undefined,
				api_key: apiKey.trim() || undefined,
			});
			const found = result.models;
			if (result.base_url) setBaseUrl(result.base_url);
			setDiscoveries(found);
			setPicked(found.map((entry) => entry.id));
			if (found.length === 0) setDiscoverError(t("接口没有返回模型"));
		} catch (cause) {
			setDiscoverError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setDiscovering(false);
		}
	}

	useEffect(() => {
		setBaseUrl(preset?.default_base_url ?? "");
	}, [preset?.default_base_url]);

	return (
		<SettingsSubpage title={t("添加 Provider")} onBack={onCancel}>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					if (busy) return;
					const manual = model.trim();
					const discovered = discoveries.filter((entry) => picked.includes(entry.id));
					if (!manual && discovered.length === 0) return;
					onSubmit({
						id: id.trim() || undefined,
						provider: presetId,
						display_name: displayName.trim() || undefined,
						base_url: baseUrl.trim() || undefined,
						api_key: apiKey.trim() || undefined,
						models: [
							...discovered.map((entry) => ({ model: entry.id, display_name: entry.name })),
							...(manual ? [{ model: manual, display_name: modelName.trim() || undefined }] : []),
						],
					});
				}}
				className="space-y-4"
			>
				<Field label={t("服务商")}>
					<select
						value={presetId}
						onChange={(event) => setPresetId(event.target.value)}
						className={inputClass}
					>
						{presets.map((item) => (
							<option key={item.id} value={item.id}>
								{item.display_name} ({item.type})
							</option>
						))}
					</select>
				</Field>

				<Field label={t("账号 ID")} hint={t("可选；留空用服务商 id，再加同协议的账号时必填")}>
					<input
						value={id}
						onChange={(event) => setId(event.target.value)}
						placeholder={presetId}
						className={inputClass}
					/>
				</Field>

				<Field label={t("名称")} hint={t("可选，例如“公司网关”")}>
					<input
						value={displayName}
						onChange={(event) => setDisplayName(event.target.value)}
						placeholder={preset?.display_name ?? "Provider"}
						className={inputClass}
					/>
				</Field>

				<Field label="Base URL" hint={t("留空使用服务商默认地址")}>
					<input
						value={baseUrl}
						onChange={(event) => setBaseUrl(event.target.value)}
						placeholder={preset?.default_base_url ?? "https://..."}
						className={inputClass}
					/>
				</Field>

				<Field label="API Key" hint={preset?.requires_api_key ? t("必填") : t("可选")}>
					<input
						type="password"
						value={apiKey}
						onChange={(event) => setApiKey(event.target.value)}
						placeholder="sk-..."
						autoComplete="off"
						className={inputClass}
					/>
				</Field>

				<div className="flex flex-wrap items-end gap-2">
					<button
						type="button"
						onClick={discover}
						disabled={discovering || busy}
						className="h-8 rounded-lg border border-border px-2.5 text-[12px] text-foreground transition-colors hover:bg-overlay-hover disabled:opacity-40"
					>
						{discovering ? t("拉取中…") : t("从接口拉取模型")}
					</button>
					{discoverError ? <span className="text-[11px] text-destructive">{discoverError}</span> : null}
				</div>

				{discoveries.length > 0 ? (
					<div className="space-y-1 rounded-lg border border-border-soft p-2">
						<p className="text-[10.5px] text-muted-foreground">
							{t("接口返回")} {discoveries.length} {t("个模型，已选")} {picked.length} {t("个")}
						</p>
						<div className="max-h-56 space-y-0.5 overflow-y-auto">
							{discoveries.map((entry) => (
								<label
									key={entry.id}
									className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 hover:bg-overlay-hover"
								>
									<input
										type="checkbox"
										checked={picked.includes(entry.id)}
										onChange={(event) =>
											setPicked((previous) =>
												event.target.checked
													? [...previous, entry.id]
													: previous.filter((id) => id !== entry.id),
											)
										}
										className="size-3.5 accent-foreground"
									/>
									<span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{entry.id}</span>
									{entry.name && entry.name !== entry.id ? (
										<span className="truncate text-[10.5px] text-muted-foreground">{entry.name}</span>
									) : null}
								</label>
							))}
						</div>
					</div>
				) : null}

				<div className="grid gap-3 sm:grid-cols-2">
					<Field label={t("模型 ID")} hint={t("例如 claude-sonnet-4")}>
						<input
							value={model}
							onChange={(event) => setModel(event.target.value)}
							placeholder="model-id"
							className={inputClass}
						/>
					</Field>
					<Field label={t("模型显示名")} hint={t("可选")}>
						<input
							value={modelName}
							onChange={(event) => setModelName(event.target.value)}
							placeholder="Claude Sonnet 4"
							className={inputClass}
						/>
					</Field>
				</div>

				{error ? <p className="text-[11.5px] text-destructive">{error}</p> : null}

				<div className="flex items-center justify-end gap-1.5 pt-1">
					<button
						type="button"
						onClick={onCancel}
						className="h-8 rounded-lg px-2.5 text-[12px] text-muted-foreground hover:bg-overlay-hover hover:text-foreground"
					>
						{t("取消")}
					</button>
					<button
						type="submit"
						disabled={busy || (!model.trim() && picked.length === 0)}
						className="h-8 rounded-lg bg-foreground px-3 text-[12px] font-medium text-background transition-opacity hover:opacity-85 disabled:opacity-40"
					>
						{busy ? t("保存中…") : t("保存")}
					</button>
				</div>
			</form>
		</SettingsSubpage>
	);
}

function EditProviderForm({
	account,
	models,
	busy,
	error,
	onBack,
	onSave,
	onAddModel,
	onDeleteModel,
	onEffort,
}: {
	account: ProviderAccountInfo;
	models: ModelInfo[];
	busy: boolean;
	error: string | null;
	onBack: () => void;
	onSave: (body: { display_name?: string; base_url?: string; api_key?: string }) => void;
	onAddModel: (model: { model: string; display_name?: string }) => void;
	onDeleteModel: (modelId: string) => void;
	onEffort: (modelId: string, effort: string) => void;
}) {
	const [displayName, setDisplayName] = useState(account.display_name ?? "");
	const [baseUrl, setBaseUrl] = useState(account.base_url ?? "");
	const [apiKey, setApiKey] = useState("");
	const unusable = unusableModels(account, models);
	const [newModel, setNewModel] = useState("");
	const [newModelName, setNewModelName] = useState("");
	const [discoveries, setDiscoveries] = useState<DiscoveredModelInfo[]>([]);
	const [discoverError, setDiscoverError] = useState<string | null>(null);
	const [discovering, setDiscovering] = useState(false);

	async function discover() {
		setDiscovering(true);
		setDiscoverError(null);
		// Probing the site endpoints costs a request per host, so a host the user
		// typed is respected and only a missing one triggers the search.
		const probeSites = Boolean(account.site_endpoints) && !baseUrl.trim();
		try {
			const result = await discoverProviderModels({
				type: account.type,
				preset: probeSites ? account.provider : undefined,
				base_url: probeSites ? undefined : baseUrl.trim() || account.base_url,
				api_key: apiKey.trim() || undefined,
				provider_id: account.id,
			});
			const found = result.models;
			if (result.base_url) setBaseUrl(result.base_url);
			setDiscoveries(found);
			if (found.length === 0) setDiscoverError(t("接口没有返回模型"));
		} catch (cause) {
			setDiscoverError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setDiscovering(false);
		}
	}

	const missing = discoveries.filter((entry) => !account.model_ids.includes(entry.id));

	return (
		<SettingsSubpage title={account.label || account.id} onBack={onBack}>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					if (busy) return;
					onSave({
						display_name: displayName.trim() || undefined,
						base_url: baseUrl.trim() || undefined,
						api_key: apiKey.trim() || undefined,
					});
					setApiKey("");
				}}
				className="space-y-3"
			>
				<Field label={t("名称")}>
					<input
						value={displayName}
						onChange={(event) => setDisplayName(event.target.value)}
						placeholder={account.id}
						className={inputClass}
					/>
				</Field>
				<Field label="Base URL">
					<input
						value={baseUrl}
						onChange={(event) => setBaseUrl(event.target.value)}
						placeholder={account.base_url || t("默认地址")}
						className={inputClass}
					/>
				</Field>
				<Field label="API Key" hint={account.has_api_key ? t("已保存；留空保持不变") : t("尚未设置")}>
					<input
						type="password"
						value={apiKey}
						onChange={(event) => setApiKey(event.target.value)}
						placeholder={t("留空保持不变")}
						autoComplete="off"
						className={inputClass}
					/>
				</Field>
				<div className="flex justify-end pt-1">
					<button
						type="submit"
						disabled={busy}
						className="h-8 rounded-lg bg-foreground px-3 text-[12px] font-medium text-background transition-opacity hover:opacity-85 disabled:opacity-40"
					>
						{busy ? t("保存中…") : t("保存修改")}
					</button>
				</div>
			</form>

			<div className="mt-6">
				<h3 className="text-[12.5px] font-medium">{t('模型')}</h3>
				{unusable.length > 0 ? (
					<p className="mt-1 text-[11px] text-muted-foreground">
						{t("划掉的模型未配置凭证，不会出现在模型选择器里。")}
					</p>
				) : null}
				<div className="mt-2 space-y-1">
					{account.model_ids.length === 0 ? (
						<p className="text-[11.5px] text-muted-foreground">{t('还没有模型')}</p>
					) : (
						account.model_ids.map((modelId) => (
							<div
								key={modelId}
								className="flex items-center gap-2 rounded-lg border border-border-soft px-2.5 py-1.5"
							>
								<span
									className={cn(
										"min-w-0 flex-1 truncate font-mono text-[11.5px]",
										unusable.includes(modelId) && "text-muted-foreground line-through",
									)}
								>
									{modelId}
								</span>
								<button
									type="button"
									onClick={() => onDeleteModel(modelId)}
									disabled={busy}
									aria-label={`${t("删除模型")} ${modelId}`}
									className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
								>
									<X className="size-3.5" />
								</button>
							</div>
						))
					)}
				</div>

				<div className="mt-3 flex flex-wrap items-center gap-2">
					<button
						type="button"
						onClick={discover}
						disabled={discovering || busy}
						className="h-8 rounded-lg border border-border px-2.5 text-[12px] text-foreground transition-colors hover:bg-overlay-hover disabled:opacity-40"
					>
						{discovering ? t("拉取中…") : t("从接口拉取模型")}
					</button>
					{discoverError ? <span className="text-[11px] text-destructive">{discoverError}</span> : null}
					{missing.length > 0 ? (
						<button
							type="button"
							disabled={busy}
							onClick={() => {
								for (const entry of missing) onAddModel({ model: entry.id, display_name: entry.name });
								setDiscoveries([]);
							}}
							className="h-8 rounded-lg bg-foreground px-2.5 text-[12px] font-medium text-background transition-opacity hover:opacity-85 disabled:opacity-40"
						>
							{t("添加")} {missing.length} {t("个新模型")}
						</button>
					) : discoveries.length > 0 ? (
						<span className="text-[11px] text-muted-foreground">{t("接口返回的模型都已添加")}</span>
					) : null}
				</div>

				<div className="mt-3 flex flex-wrap items-end gap-2">
					<div className="min-w-[160px] flex-1">
						<Field label={t("添加模型")}>
							<input
								value={newModel}
								onChange={(event) => setNewModel(event.target.value)}
								placeholder="model-id"
								className={inputClass}
							/>
						</Field>
					</div>
					<div className="min-w-[140px] flex-1">
						<Field label={t("显示名")}>
							<input
								value={newModelName}
								onChange={(event) => setNewModelName(event.target.value)}
								placeholder={t("可选")}
								className={inputClass}
							/>
						</Field>
					</div>
					<button
						type="button"
						disabled={busy || !newModel.trim()}
						onClick={() => {
							onAddModel({
								model: newModel.trim(),
								display_name: newModelName.trim() || undefined,
							});
							setNewModel("");
							setNewModelName("");
						}}
						className="h-9 shrink-0 rounded-lg border border-border px-2.5 text-[12px] text-foreground transition-colors hover:bg-overlay-hover disabled:opacity-40"
					>
						{t("添加")}
					</button>
				</div>
			</div>

			{error ? <p className="mt-3 text-[11.5px] text-destructive">{error}</p> : null}
		</SettingsSubpage>
	);
}

function SettingsSubpage({
	title,
	onBack,
	children,
}: {
	title: string;
	onBack: () => void;
	children: React.ReactNode;
}) {
	return (
		<div>
			<button
				type="button"
				onClick={onBack}
				className="inline-flex h-7 items-center gap-1 rounded-md pr-2 text-[12px] text-muted-foreground transition-colors hover:text-foreground"
			>
				{t("← 返回")}
			</button>
			<h1 className="mt-1 text-[18px] font-semibold tracking-[-0.02em]">{title}</h1>
			<div className="mt-4">{children}</div>
		</div>
	);
}

function Field({
	label,
	hint,
	children,
}: {
	label: string;
	hint?: string;
	children: React.ReactNode;
}) {
	return (
		<label className="block">
			<span className="mb-1 flex items-baseline gap-1.5">
				<span className="text-[11.5px] font-medium text-foreground">{label}</span>
				{hint ? <span className="text-[10.5px] text-muted-foreground">{hint}</span> : null}
			</span>
			{children}
		</label>
	);
}
