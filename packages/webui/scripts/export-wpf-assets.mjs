import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { POEMS } from "../src/lib/greeting.ts";
import { EN } from "../src/lib/i18n.ts";
import { markdownLanguageAliases, markdownLanguages, markdownThemes } from "../src/lib/markdown-syntax.ts";

const path = process.argv[2];
if (!path) throw new Error("Expected an output path for the WPF assets.");

const grammars = new Map();
const scopes = {};
const injections = new Map();
for (const [id, group] of Object.entries(markdownLanguages)) {
	const primary = group.find((grammar) => grammar.name === id || grammar.aliases?.includes(id));
	if (!primary) throw new Error("Could not find the primary grammar for " + id);
	scopes[id] = primary.scopeName;
	for (const grammar of group) {
		grammars.set(grammar.scopeName, grammar);
		scopes[grammar.name] = grammar.scopeName;
		for (const alias of grammar.aliases ?? []) scopes[alias] = grammar.scopeName;
		for (const target of grammar.injectTo ?? []) {
			const current = injections.get(target) ?? new Set();
			current.add(grammar.scopeName);
			injections.set(target, current);
		}
	}
}

const themes = Object.fromEntries(
	Object.entries(markdownThemes).map(([key, theme]) => [
		key,
		{
			name: theme.name,
			settings: [
				{ settings: { foreground: theme.colors["editor.foreground"], background: theme.colors["editor.background"] } },
				...theme.tokenColors,
			],
		},
	]),
);

const output = resolve(path);
const styles = await readFile(new URL("../src/app/globals.css", import.meta.url), "utf8");
const properties = {
	Canvas: "--background",
	Sidebar: "--sidebar",
	Card: "--card",
	Muted: "--muted",
	Ink: "--foreground",
	Secondary: "--muted-foreground",
	Hairline: "--border",
	HairlineSoft: "--border-soft",
	FieldEdge: "--field-edge-rest",
	FocusEdge: "--composer-edge-focus",
	ComposerBackground: "--surface-composer",
	PlaceholderInk: "--field-placeholder",
	ControlLabel: "--control-label",
	Brand: "--brand",
	BrandInk: "--brand-foreground",
	Bubble: "--chat-user-bubble",
	BubbleInk: "--chat-user-bubble-fg",
	Hover: "--overlay-hover",
	Selected: "--selected-bg",
	Success: "--success",
	Danger: "--destructive",
	BrandSoft: "--brand-soft",
};

function declarations(selector) {
	const source = styles.split(`\n${selector} {`)[1]?.split("\n}")[0] ?? "";
	return Object.fromEntries([...source.matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)].map((rule) => [rule[1], rule[2]]));
}

function oklchToArgb(lightness, chroma, hue, alpha = 1) {
	const radians = (hue * Math.PI) / 180;
	const a = chroma * Math.cos(radians);
	const b = chroma * Math.sin(radians);
	const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
	const linear = [
		4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
	];
	const hex = (value) => Math.round(Math.max(0, Math.min(1, value)) * 255).toString(16).padStart(2, "0");
	const srgb = linear.map((channel) => channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055);
	return `#${hex(alpha)}${srgb.map(hex).join("")}`;
}

function colorFor(name, variables) {
	const value = variables[name];
	if (value?.startsWith("#")) return value;
	const reference = value?.match(/^var\((--[\w-]+)\)$/);
	if (reference) return colorFor(reference[1], variables);
	const plain = value?.match(/^oklch\(([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)$/);
	if (plain) return oklchToArgb(Number(plain[1]), Number(plain[2]), Number(plain[3]), Number(plain[4] ?? 1));
	const relative = value?.match(/^oklch\(from var\((--[\w-]+)\) ([\d.]+) ([\d.]+) calc\(h \+ (\d+)\)\)$/);
	const hue = relative && variables[relative[1]]?.match(/^oklch\([\d.]+ [\d.]+ ([\d.]+)/);
	if (relative && hue) return oklchToArgb(Number(relative[2]), Number(relative[3]), Number(hue[1]) + Number(relative[4]));
	const mix = value?.match(/^color-mix\(in oklab, var\((--[\w-]+)\) (\d+)%, transparent\)$/);
	if (mix) {
		const base = colorFor(mix[1], variables);
		const transparency = Math.round((Number(mix[2]) / 100) * Number.parseInt(base.slice(1, 3), 16)).toString(16).padStart(2, "0");
		return `#${transparency}${base.slice(3)}`;
	}
	throw new Error(`Cannot export ${name} = ${value} as a WPF color.`);
}

const light = declarations(":root");
const dark = { ...light, ...declarations(".dark") };
const palettes = Object.fromEntries(
	Object.entries({ light, dark }).map(([mode, variables]) => [
		mode,
		Object.fromEntries(Object.entries(properties).map(([name, source]) => [name, colorFor(source, variables)])),
	]),
);

await mkdir(dirname(output), { recursive: true });
await writeFile(
	output,
	JSON.stringify({
		grammars: Object.fromEntries(grammars),
		scopes,
		injections: Object.fromEntries([...injections].map(([key, values]) => [key, [...values]])),
		aliases: markdownLanguageAliases,
		themes,
		palettes,
		english: EN,
		poems: POEMS,
	}),
);
