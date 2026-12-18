const raw = process.env.NEXT_PUBLIC_NANOPI_BUILD_COMPONENTS;

/** The component map a flavor build inlined into this bundle, if any. */
export function parseBuildComponents(raw: string | undefined): Record<string, boolean> | undefined {
	if (!raw) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		return parsed as Record<string, boolean>;
	} catch {
		return undefined;
	}
}

const components = parseBuildComponents(raw);

/**
 * Whether this webui build carries a component. An absent map (source checkout,
 * dev server, tests) enables everything, matching coding-agent's build flags.
 */
export function isBuildComponentEnabled(component: string): boolean {
	return components === undefined || components[component] !== false;
}

/** Whether editor plugin integration (host bridge, context cards, @terminal, open-in-editor) is built in. */
export function isPluginComponentEnabled(): boolean {
	return isBuildComponentEnabled("plugin");
}
