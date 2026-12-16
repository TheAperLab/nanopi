/**
 * Built-in modules barrel.
 *
 * `export *` per source, matching the package root: this layer forwards the
 * sources that make up the module set instead of keeping a hand-maintained
 * list. The registry itself lives in `./registry.ts` so it is reached through
 * the same wildcard as every other source.
 */

export * from "./registry.ts";
