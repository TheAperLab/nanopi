import type { DevinModelQuota, Model, Provider } from "@nanopi/pi-ai";
import { devinProvider as createDevinProvider } from "@nanopi/pi-ai/providers/devin";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listModels } from "../src/cli/list-models.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { resolveCliModel } from "../src/core/model-resolver.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

function devinModel(quota?: DevinModelQuota): Model<"devin-connect"> & { quota?: DevinModelQuota } {
	return {
		id: "swe-2",
		name: "SWE-2",
		api: "devin-connect",
		provider: "devin",
		baseUrl: "https://server.codeium.com/exa.api_server_pb.ApiServerService/GetChatMessage",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 64000,
		...(quota ? { quota } : {}),
	};
}

function devinProvider(model: Model<"devin-connect"> & { quota?: DevinModelQuota }): Provider {
	const unused = () => {
		throw new Error("unused");
	};
	return {
		id: "devin",
		name: "Devin",
		auth: {
			oauth: {
				name: "Devin",
				login: async () => {
					throw new Error("not used");
				},
				refresh: async () => {
					throw new Error("not used");
				},
				toAuth: async () => ({ apiKey: "devin-session-token$x.y.z" }),
			},
		},
		getModels: () => [model],
		stream: unused,
		streamSimple: unused,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

it("uses a cached Devin OAuth context window for explicit and direct model selection", async () => {
	const credentials = AuthStorage.inMemory({
		devin: {
			type: "oauth",
			access: "devin-session-token$x.y.z",
			refresh: "",
			expires: Number.MAX_SAFE_INTEGER,
			devinCatalog: {
				fetchedAt: 1,
				plan: "free",
				selectors: ["swe-2-flash-medium"],
				creditRates: {},
				contextWindows: { "swe-2-flash-medium": 262_144 },
			},
		},
	});
	const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
	runtime.registerNativeProvider(createDevinProvider());
	await runtime.refresh({ allowNetwork: false, providers: ["devin"] });
	await runtime.refresh({ allowNetwork: false, providers: ["anthropic"] });

	const model = runtime.getModel("devin", "swe-2-flash");
	expect(model?.contextWindow).toBe(262_144);
	expect(resolveCliModel({ cliModel: "devin/swe-2-flash", modelRuntime: runtime }).model).toBe(model);
});

// Regression for shinytale/agent/nanopi#996: --list-models shows account-entitled models with quota.
describe("list-models quota column", () => {
	it("prints plan and per-model credit rate for a Devin model", async () => {
		const credential = {
			type: "oauth" as const,
			access: "devin-session-token$x.y.z",
			refresh: "",
			expires: Number.MAX_SAFE_INTEGER,
		};
		const credentials = AuthStorage.inMemory({ devin: credential });
		const runtime = await ModelRuntime.create({ credentials, refreshOnCreate: false });
		runtime.registerNativeProvider(devinProvider(devinModel({ plan: "pro", creditRate: 6 })));
		await runtime.refreshAvailability();
		const lines: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...args) => lines.push(args.join(" ")));

		await listModels(runtime, undefined, { signal: new AbortController().signal });

		const header = lines.find((line) => line.startsWith("provider"));
		const row = lines.find((line) => line.includes("swe-2") && !line.startsWith("provider"));
		expect(header).toContain("quota");
		expect(row).toContain("pro");
		expect(row).toContain("6 credits");
	});

	it("shows a dash when the provider reports no quota", async () => {
		const credential = {
			type: "oauth" as const,
			access: "devin-session-token$x.y.z",
			refresh: "",
			expires: Number.MAX_SAFE_INTEGER,
		};
		const credentials = AuthStorage.inMemory({ devin: credential });
		const runtime = await ModelRuntime.create({ credentials, refreshOnCreate: false });
		runtime.registerNativeProvider(devinProvider(devinModel()));
		await runtime.refreshAvailability();
		const lines: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...args) => lines.push(args.join(" ")));

		await listModels(runtime, undefined, { signal: new AbortController().signal });

		const row = lines.find((line) => line.includes("swe-2") && !line.startsWith("provider"));
		expect(row?.trim().endsWith("-")).toBe(true);
	});
});
