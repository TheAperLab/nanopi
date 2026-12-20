import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { devinOAuth } from "../src/auth/oauth/devin.ts";
import type { OAuthCredential } from "../src/auth/types.ts";
import { DEVIN_CATALOG_ENDPOINTS, type DevinChatModel, fetchDevinCatalog } from "../src/devin/catalog.ts";
import { bytesField, decodeProto, messageField, uintField } from "../src/devin/connect-wire.ts";
import { createModels, getSupportedThinkingLevels } from "../src/models.ts";
import { devinProvider, filterDevinModels } from "../src/providers/devin.ts";

const nativeFetch = globalThis.fetch;
const token = `devin-session-token$${Buffer.from("header").toString("base64url")}.${Buffer.from(
	JSON.stringify({ sub: "test" }),
).toString("base64url")}.fixture`;
const neverAbortedSignal = new AbortController().signal;

/** Build a GetCliModelConfigsResponse with the selectors the account can name. */
function catalogResponse(
	selectors: readonly string[],
	disabled: readonly string[] = [],
	fieldsBySelector: Record<string, Buffer[]> = {},
): Buffer {
	const configs = [
		...selectors.map((selector) =>
			messageField(1, [
				bytesField(1, `${selector} label`),
				bytesField(22, selector),
				...(fieldsBySelector[selector] ?? []),
			]),
		),
		...disabled.map((selector) => messageField(1, [uintField(4, 1), bytesField(22, selector)])),
	];
	return Buffer.concat(configs);
}

/** Build a GetUserStatusResponse with a plan and a per-selector credit-rate table. */
function statusResponse(plan: string, rates: Record<string, number>): Buffer {
	const rateConfigs = Object.entries(rates).map(([selector, rate]) => {
		const bytes = Buffer.alloc(4);
		bytes.writeFloatLE(rate);
		return messageField(1, [
			bytesField(22, selector),
			Buffer.concat([Buffer.from([0x1d]), bytes]), // field 3, wire type 5 (fixed32)
		]);
	});
	const account = Buffer.concat([
		messageField(33, rateConfigs),
		messageField(13, [
			messageField(1, [bytesField(2, plan)]),
			uintField(16, 80_000_000),
			uintField(17, 1_800_000_000),
			uintField(18, 1_900_000_000),
		]),
	]);
	return Buffer.concat([messageField(1, [account])]);
}

function unaryReply(body: Buffer): Response {
	return new Response(new Uint8Array(body), { headers: { "content-type": "application/proto" } });
}

function sweModel(): DevinChatModel {
	const candidate = devinProvider()
		.getModels()
		.find((entry) => entry.id === "swe-2");
	if (!candidate) throw new Error("Missing built-in Devin SWE-2 model");
	return candidate as DevinChatModel;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

// Regression for shinytale/agent/nanopi#996: only account-entitled selectors are advertised.
describe("Devin account catalog", () => {
	it("decodes catalog selectors, plan and credit rates from the two read-only RPCs", async () => {
		const fetch = vi.fn<typeof nativeFetch>(async (url) => {
			if (url === DEVIN_CATALOG_ENDPOINTS.catalog) {
				return unaryReply(
					catalogResponse(["swe-2-medium", "swe-2-high"], ["swe-2-flash-medium"], {
						"swe-2-medium": [uintField(18, 262_000), messageField(23, [uintField(4, 200_000)])],
						"swe-2-high": [uintField(18, 0), messageField(23, [uintField(4, 262_000), uintField(13, 128_000)])],
					}),
				);
			}
			if (url === DEVIN_CATALOG_ENDPOINTS.status) {
				return unaryReply(statusResponse("Pro", { "swe-2-medium": 6 }));
			}
			throw new Error(`Unexpected URL: ${String(url)}`);
		});
		vi.stubGlobal("fetch", fetch);

		const catalog = await fetchDevinCatalog(token, neverAbortedSignal);
		expect(catalog.models.map((entry) => entry.selector)).toEqual(["swe-2-medium", "swe-2-high"]);
		expect(catalog.models.map((entry) => entry.contextWindow)).toEqual([262_000, 262_000]);
		expect(catalog.plan).toBe("pro");
		expect(catalog.creditRates).toEqual({ "swe-2-medium": 6 });
		expect(catalog.dailyQuotaResetAt).toBe(1_800_000_000_000);
		expect(catalog.weeklyQuotaResetAt).toBe(1_900_000_000_000);
		expect(catalog.balanceUsd).toBe(80);
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("filters out selectors the account cannot name and annotates each model with quota", () => {
		const meta = {
			fetchedAt: Date.now(),
			plan: "pro",
			selectors: ["swe-2-medium", "swe-2-high"],
			creditRates: { "swe-2-medium": 6 },
			dailyQuotaResetAt: 1_800_000_000_000,
		};
		const credential: OAuthCredential = { type: "oauth", access: token, refresh: "", expires: 0, devinCatalog: meta };
		const models = [sweModel()];
		const filtered = filterDevinModels(models, credential);

		expect(filtered).toHaveLength(1);
		expect(filtered[0].quota).toMatchObject({
			plan: "pro",
			creditRate: 6,
			dailyQuotaResetAt: 1_800_000_000_000,
		});
		expect(filtered[0].thinkingLevelMap?.high).toBe("swe-2-high");
		expect(filtered[0].thinkingLevelMap?.max).toBeNull();
		expect(filtered[0].contextWindow).toBe(models[0].contextWindow);
		expect(getSupportedThinkingLevels(filtered[0])).toEqual(["medium", "high"]);
	});

	it("keeps the full catalog when no catalog metadata is stored", () => {
		const credential: OAuthCredential = { type: "oauth", access: token, refresh: "", expires: 0 };
		const models = [sweModel()];
		expect(filterDevinModels(models, credential)).toEqual(models);
	});

	it("stores the fetched catalog on the credential during availability refresh", async () => {
		const fetch = vi.fn<typeof nativeFetch>(async (url) => {
			if (url === DEVIN_CATALOG_ENDPOINTS.catalog) return unaryReply(catalogResponse(["swe-2-medium"]));
			if (url === DEVIN_CATALOG_ENDPOINTS.status) return unaryReply(statusResponse("Free", {}));
			throw new Error(`Unexpected URL: ${String(url)}`);
		});
		vi.stubGlobal("fetch", fetch);

		const credential: OAuthCredential = { type: "oauth", access: token, refresh: "", expires: 0 };
		const refreshed = await devinOAuth.refreshAvailability?.(credential, neverAbortedSignal);
		expect(refreshed?.type).toBe("oauth");
		if (refreshed?.type !== "oauth") throw new Error("Expected OAuth credential");
		expect(refreshed.devinCatalog).toMatchObject({ plan: "free", selectors: ["swe-2-medium"] });

		const credentials = new InMemoryCredentialStore();
		await credentials.modify("devin", async () => refreshed);
		const models = createModels({ credentials });
		models.setProvider(devinProvider());
		const available = await models.getAvailable("devin");
		expect(available.map((model) => model.id)).toContain("swe-2");
	});

	it("keeps the last known catalog when a successful reply has no selectors", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof nativeFetch>(async (url) => {
				if (url === DEVIN_CATALOG_ENDPOINTS.catalog) return unaryReply(messageField(4, []));
				if (url === DEVIN_CATALOG_ENDPOINTS.status) return unaryReply(statusResponse("Free", {}));
				throw new Error(`Unexpected URL: ${String(url)}`);
			}),
		);
		const credential: OAuthCredential = {
			type: "oauth",
			access: token,
			refresh: "",
			expires: 0,
			devinCatalog: { fetchedAt: 1, plan: "free", selectors: ["swe-2-flash-medium"], creditRates: {} },
		};
		const refreshed = await devinOAuth.refreshAvailability?.(credential, neverAbortedSignal);
		expect(refreshed).toEqual(credential);
	});

	it("accepts a catalog where the upstream explicitly disables every selector", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn<typeof nativeFetch>(async (url) => {
				if (url === DEVIN_CATALOG_ENDPOINTS.catalog) {
					return unaryReply(catalogResponse([], ["swe-2-flash-medium"]));
				}
				if (url === DEVIN_CATALOG_ENDPOINTS.status) return unaryReply(statusResponse("Free", {}));
				throw new Error(`Unexpected URL: ${String(url)}`);
			}),
		);
		const catalog = await fetchDevinCatalog(token, neverAbortedSignal);
		expect(catalog.selectors).toEqual([]);
	});

	it("falls back to the stored credential when a catalog probe fails", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("boom", { status: 500 })),
		);
		const credential: OAuthCredential = { type: "oauth", access: token, refresh: "", expires: 0 };
		const refreshed = await devinOAuth.refreshAvailability?.(credential, neverAbortedSignal);
		expect(refreshed).toEqual(credential);
	});
});

// End-to-end through Models.refresh with network: the probe writes the credential,
// and getAvailable then filters by that catalog. Mirrors `--list-models --refresh`.
describe("Devin catalog via network refresh", () => {
	it("discovers SWE-2 Flash Medium from the Free account's CLI catalog", async () => {
		const fetch = vi.fn<typeof nativeFetch>(async (url, init) => {
			if (url === DEVIN_CATALOG_ENDPOINTS.catalog) {
				const body = init?.body;
				if (!(body instanceof Uint8Array)) throw new Error("Expected a protobuf request");
				const metadata = decodeProto(Buffer.from(body)).get(1)?.[0];
				if (!Buffer.isBuffer(metadata)) throw new Error("Expected client metadata");
				const fields = decodeProto(metadata);
				// An unrecognized client gets a 200 with defaults but no model configs.
				if (
					fields.get(1)?.[0]?.toString() !== "chisel" ||
					fields.get(12)?.[0]?.toString() !== "chisel" ||
					fields.get(2)?.[0]?.toString() !== "2026.8.18" ||
					fields.get(7)?.[0]?.toString() !== "2026.8.18"
				) {
					return unaryReply(messageField(4, []));
				}
				return unaryReply(
					catalogResponse(["swe-2-flash-medium"], ["swe-2-flash-high", "swe-2-flash-max", "swe-2-medium"], {
						"swe-2-flash-medium": [messageField(23, [uintField(4, 262_144), uintField(13, 131_072)])],
					}),
				);
			}
			if (url === DEVIN_CATALOG_ENDPOINTS.status) return unaryReply(statusResponse("Free", {}));
			throw new Error(`Unexpected URL: ${String(url)}`);
		});
		vi.stubGlobal("fetch", fetch);

		const credentials = new InMemoryCredentialStore();
		await credentials.modify("devin", async () => ({
			type: "oauth",
			access: token,
			refresh: "",
			expires: Number.MAX_SAFE_INTEGER,
		}));
		const models = createModels({ credentials });
		models.setProvider(devinProvider());
		await models.refresh({ allowNetwork: true, providers: ["devin"] });

		const available = await models.getAvailable("devin");
		expect(available.map((model) => model.id)).toEqual(["swe-2-flash"]);
		expect(getSupportedThinkingLevels(available[0])).toEqual(["medium"]);
		expect(available[0].thinkingLevelMap?.medium).toBe("swe-2-flash-medium");
		expect(available[0].contextWindow).toBe(262_144);
		expect(await models.getAvailableOfType("chat", "devin")).toEqual(available);
		const offline = createModels({ credentials });
		offline.setProvider(devinProvider());
		await offline.refresh({ allowNetwork: false });
		expect((await offline.getAvailable("devin"))[0].contextWindow).toBe(262_144);
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("filters available models to the account catalog and attaches quota", async () => {
		const fetch = vi.fn<typeof nativeFetch>(async (url) => {
			if (url === DEVIN_CATALOG_ENDPOINTS.catalog) {
				return unaryReply(catalogResponse(["swe-2-medium"]));
			}
			if (url === DEVIN_CATALOG_ENDPOINTS.status) {
				return unaryReply(statusResponse("Free", { "swe-2-medium": 0 }));
			}
			throw new Error(`Unexpected URL: ${String(url)}`);
		});
		vi.stubGlobal("fetch", fetch);

		const credentials = new InMemoryCredentialStore();
		const credential: OAuthCredential = {
			type: "oauth",
			access: token,
			refresh: "",
			expires: Number.MAX_SAFE_INTEGER,
		};
		await credentials.modify("devin", async () => credential);
		const models = createModels({ credentials });
		models.setProvider(devinProvider());
		await models.refresh({ allowNetwork: true, providers: ["devin"] });

		const available = await models.getAvailable("devin");
		expect(available).toHaveLength(1);
		expect(available[0].id).toBe("swe-2");
		const quota = (available[0] as DevinChatModel).quota;
		expect(quota).toMatchObject({ plan: "free", creditRate: 0 });
	});
});
