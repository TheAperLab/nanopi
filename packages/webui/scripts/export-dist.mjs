import { cpSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadBuildConfig } from "../../../scripts/buildconfig.mjs";

const root = process.cwd();
const flavor = process.argv[2];
if (!flavor || !Object.hasOwn(loadBuildConfig(join(root, "..", "..")).flavors, flavor)) {
	throw new Error("Expected a configured WebUI build flavor");
}
const out = join(root, "out", flavor);
const dist = join(root, "dist", flavor);

if (!existsSync(join(out, "index.html"))) {
	console.error("next export output is missing: run `next build` first");
	process.exit(1);
}

rmSync(dist, { recursive: true, force: true });
cpSync(out, dist, { recursive: true });
console.log("webui static export copied to dist/%s/", flavor);
