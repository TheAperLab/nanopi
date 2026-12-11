import { ok, strictEqual } from "node:assert";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { createCompressedO200kPlugin, O200K_SPECIFIER } from "./o200k-compressed.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** Collect the resolve/load hooks the way esbuild would register them. */
function hooks(plugin) {
	const resolve = [];
	const load = [];
	plugin.setup({
		onResolve: (options, callback) => resolve.push({ filter: options.filter, callback }),
		onLoad: (options, callback) => load.push({ filter: options.filter, namespace: options.namespace, callback }),
	});
	return { resolve, load };
}

describe("compressed o200k plugin", () => {
	it("redirects only the o200k encoding specifier", async () => {
		const { plugin } = await createCompressedO200kPlugin({ repoRoot });
		const { resolve } = hooks(plugin);
		strictEqual(resolve.length, 1);
		ok(resolve[0].filter.test(O200K_SPECIFIER));
		ok(!resolve[0].filter.test("gpt-tokenizer/encoding/o200k_harmony"));
		const resolved = resolve[0].callback({ path: O200K_SPECIFIER });
		strictEqual(typeof resolved.path, "string");
		ok(resolved.namespace);
	});

	it("produces a shim that decodes the table and exposes countTokens", async () => {
		const { plugin, payloadBytes, rawBytes, ranks } = await createCompressedO200kPlugin({ repoRoot });
		strictEqual(ranks, 199998);
		ok(rawBytes > payloadBytes, "compressed payload must be smaller than raw JSON");

		const { load } = hooks(plugin);
		strictEqual(load.length, 1);
		const shim = load[0].callback({ path: "compressed-o200k" });
		strictEqual(shim.loader, "js");
		ok(shim.contents.includes("brotliDecompressSync"));
		ok(shim.contents.includes("GptEncoding.getEncodingApi"));
		ok(shim.contents.includes("export const countTokens"));
	});
});
