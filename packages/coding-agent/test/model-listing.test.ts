import { afterEach, describe, expect, it, vi } from "vitest";
import {
	fetchModelListing,
	modelListingUrls,
	parseModelListing,
	resolveSiteBaseUrl,
} from "../src/core/model-listing.ts";
import { discoverModels } from "../src/modes/webui/provider-accounts.ts";

const original = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = original;
});

function listing(ids: string[]): Response {
	return new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200 });
}

describe("parseModelListing", () => {
	it("reads OpenAI-style data[].id and Google-style models[].name", () => {
		expect(parseModelListing({ data: [{ id: "deepseek-chat" }] })).toEqual([{ id: "deepseek-chat" }]);
		expect(parseModelListing({ models: [{ name: "gemini-2.5-pro" }] })).toEqual([{ id: "gemini-2.5-pro" }]);
	});

	it("keeps display names and drops duplicates", () => {
		expect(parseModelListing({ data: [{ id: "a", display_name: "A" }, { id: "a" }, { nope: 1 }] })).toEqual([
			{ id: "a", name: "A" },
		]);
	});

	it("returns nothing for a payload without a list", () => {
		expect(parseModelListing({ error: "nope" })).toEqual([]);
		expect(parseModelListing(null)).toEqual([]);
	});
});

describe("modelListingUrls", () => {
	it("tries the base first and the /v1 sibling second for an OpenAI-compatible endpoint", () => {
		expect(modelListingUrls("https://gw.example", "openai")).toEqual([
			"https://gw.example/models",
			"https://gw.example/v1/models",
		]);
		expect(modelListingUrls("https://gw.example/v1/", "openai")).toEqual([
			"https://gw.example/v1/models",
			"https://gw.example/v1/models",
		]);
	});

	it("puts /v1 first for an Anthropic-shaped endpoint", () => {
		expect(modelListingUrls("https://gw.example", "anthropic")).toEqual([
			"https://gw.example/v1/models",
			"https://gw.example/models",
		]);
	});
});

describe("fetchModelListing", () => {
	it("falls back to /v1/models when the bare base has no listing", async () => {
		const asked: string[] = [];
		globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			asked.push(url);
			return url.endsWith("/v1/models") ? listing(["gw-model"]) : new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		expect(await fetchModelListing({ baseUrl: "https://gw.example" })).toEqual([{ id: "gw-model" }]);
		expect(asked).toEqual(["https://gw.example/models", "https://gw.example/v1/models"]);
	});

	it("carries the key in the header the protocol expects", async () => {
		const seen: Array<Record<string, string>> = [];
		globalThis.fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			seen.push((init?.headers ?? {}) as Record<string, string>);
			return listing(["a"]);
		}) as unknown as typeof fetch;

		await fetchModelListing({ baseUrl: "https://gw.example", type: "openai", apiKey: "sk-1" });
		await fetchModelListing({ baseUrl: "https://gw.example", type: "anthropic", apiKey: "sk-2" });

		expect(seen[0]?.Authorization).toBe("Bearer sk-1");
		expect(seen[1]?.["x-api-key"]).toBe("sk-2");
		expect(seen[1]?.["anthropic-version"]).toBe("2023-06-01");
	});

	// PR #82: require secure transport for configured credentials before dispatch.
	it("allows keyless local discovery and refuses credentials on plain HTTP", async () => {
		const fetchMock = vi.fn<typeof fetch>(async () => listing(["local"]));
		globalThis.fetch = fetchMock;
		const baseUrl = "http://localhost:11434/v1";

		await expect(fetchModelListing({ baseUrl, apiKey: "test" })).rejects.toThrow(/requires HTTPS/);
		await expect(fetchModelListing({ baseUrl, headers: { "x-api-key": "test" } })).rejects.toThrow(/requires HTTPS/);
		expect(fetchMock).not.toHaveBeenCalled();
		await expect(fetchModelListing({ baseUrl })).resolves.toEqual([{ id: "local" }]);
	});

	it("disables redirects when dispatching a model list request with credentials", async () => {
		const fetchMock = vi.fn<typeof fetch>(async () => listing(["a"]));
		globalThis.fetch = fetchMock;
		await fetchModelListing({ baseUrl: "https://gw.example", headers: { "x-api-key": "test" } });
		expect(fetchMock).toHaveBeenCalledWith(
			"https://gw.example/models",
			expect.objectContaining({ redirect: "error" }),
		);
	});

	it("maps an explicit discovery key to the configured protocol", async () => {
		const fetchMock = vi.fn<typeof fetch>(async () => listing(["a"]));
		globalThis.fetch = fetchMock;
		await discoverModels({ base_url: "https://gw.example", api_key: "test", type: "anthropic" });
		expect(fetchMock).toHaveBeenCalledWith(
			"https://gw.example/v1/models",
			expect.objectContaining({ headers: expect.objectContaining({ "x-api-key": "test" }) }),
		);
	});

	// PR #82: reuse an account credential only on its saved origin.
	it("scopes saved model discovery credentials to the configured origin", async () => {
		const fetchMock = vi.fn<typeof fetch>(async () => listing(["a"]));
		globalThis.fetch = fetchMock;
		const savedAuth = { baseUrl: "https://saved.example/v1", apiKey: "saved", headers: { "x-account": "saved" } };
		await discoverModels({ base_url: "https://saved.example/custom", type: "openai", savedAuth });
		expect(fetchMock).toHaveBeenLastCalledWith(
			"https://saved.example/custom/models",
			expect.objectContaining({
				headers: expect.objectContaining({ Authorization: "Bearer saved", "x-account": "saved" }),
			}),
		);
		await discoverModels({ type: "openai", site: { vendor: "example", global: "https://other.example" }, savedAuth });
		expect(fetchMock).toHaveBeenLastCalledWith(
			"https://other.example/models",
			expect.objectContaining({
				headers: { accept: "application/json" },
			}),
		);
		await discoverModels({ base_url: "https://other.example", api_key: "explicit", type: "openai", savedAuth });
		expect(fetchMock).toHaveBeenLastCalledWith(
			"https://other.example/models",
			expect.objectContaining({
				headers: { accept: "application/json", Authorization: "Bearer explicit" },
			}),
		);
	});

	it("reports the first rejection when every candidate path fails", async () => {
		globalThis.fetch = vi.fn(async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
		await expect(fetchModelListing({ baseUrl: "https://gw.example" })).rejects.toThrow(/answered 401/);
	});
});

describe("resolveSiteBaseUrl", () => {
	const sites = {
		vendor: "Moonshot AI",
		site: "https://api.moonshot.cn/v1",
		global: "https://api.moonshot.ai/v1",
	};

	it("picks the China site when it lists the key's models", async () => {
		const asked: string[] = [];
		globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			asked.push(url);
			return url.startsWith("https://api.moonshot.cn")
				? listing(["kimi-k2.6"])
				: new Response("unauthorized", { status: 401 });
		}) as unknown as typeof fetch;

		const resolved = await resolveSiteBaseUrl(sites, { type: "openai", apiKey: "sk-cn" });

		expect(resolved).toEqual({
			baseUrl: "https://api.moonshot.cn/v1",
			site: "cn",
			models: [{ id: "kimi-k2.6" }],
		});
		// The international host is never asked once the domestic one answered.
		expect(asked).toEqual(["https://api.moonshot.cn/v1/models"]);
	});

	it("falls back to the international site when the China site rejects the key", async () => {
		globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			return url.startsWith("https://api.moonshot.cn")
				? new Response("unauthorized", { status: 401 })
				: listing(["kimi-k2.6"]);
		}) as unknown as typeof fetch;

		const resolved = await resolveSiteBaseUrl(sites, { type: "openai", apiKey: "sk-ai" });

		expect(resolved.baseUrl).toBe("https://api.moonshot.ai/v1");
		expect(resolved.site).toBe("global");
		expect(resolved.models?.map((model) => model.id)).toEqual(["kimi-k2.6"]);
	});

	it("treats an empty China listing as a miss", async () => {
		const asked: string[] = [];
		globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			asked.push(url);
			return url.startsWith("https://api.moonshot.cn") ? listing([]) : listing(["kimi-k3"]);
		}) as unknown as typeof fetch;

		const resolved = await resolveSiteBaseUrl(sites, { apiKey: "sk-ai" });

		expect(resolved.site).toBe("global");
		expect(asked).toEqual(["https://api.moonshot.cn/v1/models", "https://api.moonshot.ai/v1/models"]);
	});

	it("surfaces the China site's failure when neither site takes the key", async () => {
		globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			return url.startsWith("https://api.moonshot.cn")
				? new Response("unauthorized", { status: 401 })
				: new Response("forbidden", { status: 403 });
		}) as unknown as typeof fetch;

		await expect(resolveSiteBaseUrl(sites, { apiKey: "sk-bad" })).rejects.toThrow(
			/https:\/\/api\.moonshot\.cn\/v1\/models answered 401/,
		);
	});

	it("probes a vendor that only has an international site", async () => {
		globalThis.fetch = vi.fn(async () => listing(["kimi-k3"])) as unknown as typeof fetch;

		const resolved = await resolveSiteBaseUrl({ vendor: "Moonshot AI", global: "https://api.moonshot.ai/v1" });

		expect(resolved.site).toBe("global");
	});
});
