/**
 * Provider-account endpoints for the webui, mapped onto `models.json`.
 *
 * The webui's "provider account" is one entry in the models.json `providers`
 * map: the vendor preset (or generic protocol) it speaks, the endpoint, the
 * key, and its models. Mutations rewrite the file; the caller refreshes
 * ModelRuntime so new models appear without a restart. API keys are written to
 * models.json (its documented `apiKey` field) and never returned to the page.
 */

import { mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { getAgentDir } from "../../config.ts";
import { fetchModelListing, resolveSiteBaseUrl, type SiteEndpoints } from "../../core/model-listing.ts";
import { stripJsonComments } from "../../utils/json.ts";
import { stripBom } from "../../utils/text.ts";

/** Wire type from the webui frontend (see packages/webui/src/lib/api.ts). */
export interface ProviderPresetInfo {
	id: string;
	display_name: string;
	/** Listing protocol: which path and header an endpoint's `/models` takes. */
	type: string;
	/**
	 * The `api` this preset writes to models.json. It is a registered api id
	 * (`openai-completions`), not the listing protocol above (`openai`): the
	 * runtime streams by exactly this string, so a preset that wrote the short
	 * name produced an account whose every turn failed with "No API provider
	 * registered for api: openai".
	 */
	api: string;
	default_base_url?: string;
	requires_api_key: boolean;
	model_source?: "embedded" | "discovery_api" | "manual";
	discoverable?: boolean;
	/**
	 * The vendor's other host, when its keys are issued per site. Listing the
	 * key's models is what picks between them, so the page reaches the right
	 * endpoint without asking the user which site they registered on.
	 */
	site_endpoints?: SiteEndpoints;
}

/** Site endpoints of the presets whose China and international hosts split a key space. */
const MOONSHOT_SITES: SiteEndpoints = {
	vendor: "Moonshot AI",
	site: "https://api.moonshot.cn/v1",
	global: "https://api.moonshot.ai/v1",
};

/** Vendor presets: known services with their endpoint and key requirement. */
export const PROVIDER_PRESETS: readonly ProviderPresetInfo[] = [
	{
		id: "anthropic",
		display_name: "Anthropic",
		type: "anthropic",
		api: "anthropic-messages",
		default_base_url: "https://api.anthropic.com",
		requires_api_key: true,
		discoverable: true,
	},
	{
		id: "openai",
		display_name: "OpenAI",
		type: "openai",
		api: "openai-completions",
		default_base_url: "https://api.openai.com/v1",
		requires_api_key: true,
		discoverable: true,
	},
	{
		id: "openrouter",
		display_name: "OpenRouter",
		type: "openai",
		api: "openai-completions",
		default_base_url: "https://openrouter.ai/api/v1",
		requires_api_key: true,
		discoverable: true,
	},
	{
		id: "deepseek",
		display_name: "DeepSeek",
		type: "openai",
		api: "openai-completions",
		default_base_url: "https://api.deepseek.com/v1",
		requires_api_key: true,
		discoverable: true,
	},
	{
		id: "moonshot",
		display_name: "Moonshot AI",
		type: "openai",
		api: "openai-completions",
		// The international host, which is also the built-in catalog's baseUrl and
		// the fallback when the key's own site cannot be probed
		// (see packages/ai/src/providers/moonshotai.ts). A key from the China site
		// is detected by listing it there first, so the default is only what an
		// unprobed form submits.
		default_base_url: MOONSHOT_SITES.global,
		requires_api_key: true,
		discoverable: true,
		site_endpoints: MOONSHOT_SITES,
	},
	{
		id: "zhipu",
		display_name: "Zhipu (GLM)",
		type: "openai",
		api: "openai-completions",
		default_base_url: "https://open.bigmodel.cn/api/paas/v4",
		requires_api_key: true,
		discoverable: true,
	},
	{
		id: "ollama",
		display_name: "Ollama (local)",
		type: "openai",
		api: "openai-completions",
		default_base_url: "http://localhost:11434/v1",
		requires_api_key: false,
		discoverable: true,
	},
	{
		id: "lmstudio",
		display_name: "LM Studio (local)",
		type: "openai",
		api: "openai-completions",
		default_base_url: "http://localhost:1234/v1",
		requires_api_key: false,
		discoverable: true,
	},
];

/** Generic protocols for a custom endpoint. */
export const PROVIDER_PROTOCOLS: readonly ProviderPresetInfo[] = [
	{
		id: "openai-compatible",
		display_name: "OpenAI-compatible",
		type: "openai",
		api: "openai-completions",
		default_base_url: "https://gateway.example/v1",
		requires_api_key: false,
		discoverable: true,
	},
	{
		id: "anthropic-compatible",
		display_name: "Anthropic-compatible",
		type: "anthropic",
		api: "anthropic-messages",
		default_base_url: "https://gateway.example",
		requires_api_key: false,
		discoverable: true,
	},
];

/** Subset of models.json shapes this module reads and writes. */
interface ModelsJsonModel {
	id: string;
	name?: string;
	api?: string;
	baseUrl?: string;
	reasoning?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	input?: string[];
}

interface ModelsJsonProvider {
	name?: string;
	baseUrl?: string;
	apiKey?: string;
	api?: string;
	models?: ModelsJsonModel[];
	[key: string]: unknown;
}

interface ModelsJsonFile {
	$schema?: string;
	providers: Record<string, ModelsJsonProvider>;
}

/** Wire type from the webui frontend (ProviderAccountInfo). */
export interface ProviderAccountView {
	id: string;
	provider: string;
	display_name?: string;
	type: string;
	base_url?: string;
	has_api_key: boolean;
	model_ids: string[];
	legacy: boolean;
	managed: boolean;
	label?: string;
	preset_name?: string;
	custom?: boolean;
	discoverable?: boolean;
	probeable?: boolean;
	/** The preset's per-site endpoints, so the page can label which site the account points at. */
	site_endpoints?: SiteEndpoints;
}

/** Model body from the webui (NewModelBody). */
export interface NewModelInput {
	model: string;
	display_name?: string;
	context_window?: number;
	max_tokens?: number;
	supports_vision?: boolean;
	reasoning_effort?: string;
}

export class ProviderAccountError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.status = status;
	}
}

export function providerAccountsPath(agentDir = getAgentDir()): string {
	return join(agentDir, "models.json");
}

async function readModelsJson(path: string): Promise<ModelsJsonFile> {
	let content: string;
	try {
		content = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { providers: {} };
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripJsonComments(stripBom(content)));
	} catch (error) {
		throw new ProviderAccountError(
			`models.json is not valid JSON: ${error instanceof Error ? error.message : error}`,
			500,
		);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new ProviderAccountError("models.json is not an object", 500);
	}
	const file = parsed as ModelsJsonFile;
	if (file.providers === undefined) return { ...file, providers: {} };
	if (typeof file.providers !== "object" || file.providers === null || Array.isArray(file.providers)) {
		throw new ProviderAccountError('models.json "providers" is not an object', 500);
	}
	return file;
}

async function updateModelsJson<T>(path: string, update: (file: ModelsJsonFile) => T): Promise<T> {
	await mkdir(dirname(path), { recursive: true });
	// Replace the file the user configured, including when models.json is a symlink.
	const target = await realpath(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return readlink(path).then(
			(link) => resolve(dirname(path), link),
			(linkError: NodeJS.ErrnoException) => {
				if (linkError.code === "ENOENT" || linkError.code === "EINVAL") return path;
				throw linkError;
			},
		);
	});
	const release = await lockfile.lock(target, {
		realpath: false,
		retries: { retries: 20, minTimeout: 10, maxTimeout: 100, randomize: true },
	});
	try {
		const file = await readModelsJson(target);
		const result = update(file);
		const temporaryDirectory = await mkdtemp(join(dirname(target), ".models-"));
		const temporary = join(temporaryDirectory, "models.json");
		try {
			await writeFile(temporary, `${JSON.stringify(file, null, "\t")}\n`, {
				encoding: "utf8",
				mode: 0o600,
				flag: "wx",
			});
			await rename(temporary, target);
		} finally {
			await rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {});
		}
		return result;
	} finally {
		await release();
	}
}

function modelToEntry(input: NewModelInput): ModelsJsonModel {
	const entry: ModelsJsonModel = { id: input.model };
	if (input.display_name) entry.name = input.display_name;
	if (input.context_window) entry.contextWindow = input.context_window;
	if (input.max_tokens) entry.maxTokens = input.max_tokens;
	if (input.supports_vision) entry.input = ["text", "image"];
	if (input.reasoning_effort) entry.reasoning = true;
	return entry;
}

/**
 * The listing protocol behind an `api` id. A models.json account written before
 * the two were separated carries the short name (`openai`), which is also a
 * protocol, so reading one still names the header and path to probe.
 */
function listingProtocol(api: string | undefined): string {
	if (!api) return "openai";
	const choice = [...PROVIDER_PRESETS, ...PROVIDER_PROTOCOLS].find((preset) => preset.api === api);
	if (choice) return choice.type;
	return api === "anthropic-messages" || api === "anthropic" ? "anthropic" : "openai";
}

function resolveChoice(provider: string): ProviderPresetInfo {
	const choice = [...PROVIDER_PRESETS, ...PROVIDER_PROTOCOLS].find((preset) => preset.id === provider);
	if (!choice) throw new ProviderAccountError(`unknown provider preset or protocol: ${provider}`, 400);
	return choice;
}

function checkAccountId(id: string): void {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) {
		throw new ProviderAccountError(
			`invalid account id "${id}": must start with a letter or digit and contain only letters, digits, . _ -`,
			400,
		);
	}
}

function toView(id: string, entry: ModelsJsonProvider): ProviderAccountView {
	const preset =
		PROVIDER_PRESETS.find((p) => p.id === id) ??
		PROVIDER_PRESETS.find((p) => p.api === entry.api && p.default_base_url === entry.baseUrl);
	const protocol = PROVIDER_PROTOCOLS.find((p) => p.api === entry.api);
	const choice = preset ?? protocol;
	return {
		id,
		provider: preset && preset.id === id ? preset.id : (protocol?.id ?? "openai-compatible"),
		display_name: entry.name,
		type: listingProtocol(entry.api),
		base_url: entry.baseUrl,
		has_api_key: typeof entry.apiKey === "string" && entry.apiKey.length > 0,
		model_ids: (entry.models ?? []).map((model) => model.id),
		legacy: false,
		managed: false,
		label: entry.name ?? id,
		preset_name: preset && preset.id !== id ? preset.display_name : undefined,
		custom: !preset || preset.id !== id,
		discoverable: choice?.discoverable ?? true,
		probeable: Boolean(entry.baseUrl),
		site_endpoints: preset?.id === id ? preset.site_endpoints : undefined,
	};
}

export async function listAccounts(path: string): Promise<ProviderAccountView[]> {
	const file = await readModelsJson(path);
	return Object.entries(file.providers).map(([id, entry]) => toView(id, entry));
}

export interface CreateAccountInput {
	id?: string;
	provider: string;
	display_name?: string;
	base_url?: string;
	api_key?: string;
	models: NewModelInput[];
}

export async function createAccount(
	path: string,
	input: CreateAccountInput,
): Promise<{ account: string; models: string[] }> {
	const choice = resolveChoice(input.provider);
	const id = (input.id ?? input.provider).trim();
	checkAccountId(id);
	if (!input.models.length) throw new ProviderAccountError("at least one model is required", 400);
	if (input.models.some((model) => !model.model?.trim())) {
		throw new ProviderAccountError("every model needs an id", 400);
	}

	return updateModelsJson(path, (file) => {
		if (file.providers[id]) throw new ProviderAccountError(`account "${id}" already exists`, 409);
		const baseUrl = (input.base_url?.trim() || choice.default_base_url || "").trim();
		if (choice.requires_api_key && !input.api_key?.trim()) {
			throw new ProviderAccountError(`${choice.display_name} requires an API key`, 400);
		}

		const models = input.models.map(modelToEntry);
		const entry: ModelsJsonProvider = { api: choice.api, models };
		if (input.display_name?.trim()) entry.name = input.display_name.trim();
		if (baseUrl) entry.baseUrl = baseUrl;
		if (input.api_key?.trim()) entry.apiKey = input.api_key.trim();
		file.providers[id] = entry;
		return { account: id, models: models.map((model) => model.id) };
	});
}

export interface EditAccountInput {
	display_name?: string;
	base_url?: string;
	api_key?: string;
}

export async function editAccount(path: string, id: string, input: EditAccountInput): Promise<void> {
	await updateModelsJson(path, (file) => {
		const entry = file.providers[id];
		if (!entry) throw new ProviderAccountError(`no such account: ${id}`, 404);
		if (input.display_name !== undefined) {
			const name = input.display_name.trim();
			if (name) entry.name = name;
			else delete entry.name;
		}
		if (input.base_url !== undefined) {
			const baseUrl = input.base_url.trim();
			if (baseUrl) entry.baseUrl = baseUrl;
			else delete entry.baseUrl;
		}
		// An omitted or empty key keeps the stored one; keys are never sent back.
		if (input.api_key?.trim()) entry.apiKey = input.api_key.trim();
	});
}

export async function deleteAccount(path: string, id: string): Promise<void> {
	await updateModelsJson(path, (file) => {
		if (!file.providers[id]) throw new ProviderAccountError(`no such account: ${id}`, 404);
		delete file.providers[id];
	});
}

export async function addAccountModels(path: string, id: string, models: NewModelInput[]): Promise<string[]> {
	return updateModelsJson(path, (file) => {
		const entry = file.providers[id];
		if (!entry) throw new ProviderAccountError(`no such account: ${id}`, 404);
		const existing = new Set((entry.models ?? []).map((model) => model.id));
		const created: string[] = [];
		for (const model of models) {
			if (!model.model?.trim()) throw new ProviderAccountError("every model needs an id", 400);
			if (existing.has(model.model)) continue;
			existing.add(model.model);
			entry.models ??= [];
			entry.models.push(modelToEntry(model));
			created.push(model.model);
		}
		return created;
	});
}

export interface EditModelInput {
	model?: string;
	display_name?: string;
	context_window?: number;
	max_tokens?: number;
	clear_max_tokens?: boolean;
	supports_vision?: boolean;
	clear_supports_vision?: boolean;
	reasoning_effort?: string;
	clear_reasoning_effort?: boolean;
}

export async function editAccountModel(
	path: string,
	id: string,
	modelId: string,
	input: EditModelInput,
): Promise<void> {
	await updateModelsJson(path, (file) => {
		const entry = file.providers[id];
		const model = entry?.models?.find((candidate) => candidate.id === modelId);
		if (!model) throw new ProviderAccountError(`no such model: ${id}/${modelId}`, 404);
		if (input.display_name !== undefined) {
			const name = input.display_name.trim();
			if (name) model.name = name;
			else delete model.name;
		}
		if (input.context_window) model.contextWindow = input.context_window;
		if (input.max_tokens) model.maxTokens = input.max_tokens;
		if (input.clear_max_tokens) delete model.maxTokens;
		if (input.supports_vision !== undefined) model.input = input.supports_vision ? ["text", "image"] : ["text"];
		if (input.clear_supports_vision) delete model.input;
		if (input.reasoning_effort) model.reasoning = true;
		if (input.clear_reasoning_effort) delete model.reasoning;
	});
}

export async function deleteAccountModel(path: string, id: string, modelId: string): Promise<void> {
	await updateModelsJson(path, (file) => {
		const entry = file.providers[id];
		if (!entry?.models) throw new ProviderAccountError(`no such model: ${id}/${modelId}`, 404);
		const next = entry.models.filter((model) => model.id !== modelId);
		if (next.length === entry.models.length) {
			throw new ProviderAccountError(`no such model: ${id}/${modelId}`, 404);
		}
		entry.models = next;
	});
}

/** The saved API key of one models.json provider, or undefined when it has none. */
export async function readAccountApiKey(path: string, id: string): Promise<string | undefined> {
	const entry = (await readModelsJson(path)).providers[id];
	return typeof entry?.apiKey === "string" && entry.apiKey.length > 0 ? entry.apiKey : undefined;
}

/** Gateway-assigned headers a models.json entry carries, minus the API key. */
export async function readAccountHeaders(path: string, id: string): Promise<Record<string, string> | undefined> {
	const headers = (await readModelsJson(path)).providers[id]?.headers;
	if (!headers || typeof headers !== "object" || Array.isArray(headers)) return undefined;
	const entries = Object.entries(headers as Record<string, unknown>).filter(
		(entry): entry is [string, string] => typeof entry[1] === "string",
	);
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export interface DiscoveredModel {
	id: string;
	name?: string;
}

export interface DiscoverModelsResult {
	models: DiscoveredModel[];
	/** The endpoint that answered. Present when `site` was asked to probe the vendor's hosts. */
	base_url?: string;
	/** Which host it was: `cn` for the domestic site, `global` for the international one. */
	site?: "cn" | "global";
}

/**
 * List models from the endpoint, through the same reader the built-in catalog
 * refresh uses: `{base}/models`, falling back to `{base}/v1/models` (or the
 * reverse for an Anthropic-shaped gateway), so a models.json entry is listed
 * whether or not its baseUrl carries the version segment.
 *
 * With `site`, the vendor's hosts are probed instead and the answer says which
 * one took the key: a vendor whose China and international sites issue separate
 * keys can be set up from the key alone.
 */
export async function discoverModels(input: {
	type: string;
	base_url?: string;
	api_key?: string;
	headers?: Record<string, string>;
	site?: SiteEndpoints;
}): Promise<DiscoverModelsResult> {
	if (input.site) {
		try {
			const resolved = await resolveSiteBaseUrl(input.site, {
				type: input.type,
				apiKey: input.api_key,
				headers: input.headers,
			});
			return { models: resolved.models ?? [], base_url: resolved.baseUrl, site: resolved.site };
		} catch (error) {
			throw new ProviderAccountError(error instanceof Error ? error.message : String(error), 502);
		}
	}
	const baseUrl = input.base_url?.trim() ?? "";
	if (!baseUrl) throw new ProviderAccountError("base_url is required", 400);
	try {
		return {
			models:
				(await fetchModelListing({ baseUrl, type: input.type, apiKey: input.api_key, headers: input.headers })) ??
				[],
		};
	} catch (error) {
		throw new ProviderAccountError(error instanceof Error ? error.message : String(error), 502);
	}
}
