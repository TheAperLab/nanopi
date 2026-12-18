import type { NextConfig } from "next";

const rawComponents = process.env.NEXT_PUBLIC_NANOPI_BUILD_COMPONENTS ?? "";

function pluginComponentEnabled(): boolean {
	if (!rawComponents) return true;
	try {
		const parsed: unknown = JSON.parse(rawComponents);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return (parsed as Record<string, boolean>).plugin !== false;
		}
	} catch {
		// Fall through to the source default below.
	}
	return true;
}

function pluginStubs(): Record<string, string> {
	if (pluginComponentEnabled()) return {};
	return {
		"@/components/composer-plugin": "./src/components/composer-plugin-disabled.tsx",
		"@/components/permission-card-plugin": "./src/components/permission-card-plugin-disabled.tsx",
		"@/lib/editor-plugin-client": "./src/lib/editor-plugin-client-disabled.ts",
	};
}

const nextConfig: NextConfig = {
	output: "export",
	distDir: process.env.NANOPI_WEBUI_EXPORT_DIR ?? ".next",
	trailingSlash: true,
	images: { unoptimized: true },
	reactStrictMode: true,
	env: {
		// Inlined by Next at build time; empty means source/dev, where every
		// component stays enabled.
		NEXT_PUBLIC_NANOPI_BUILD_COMPONENTS: rawComponents,
	},
	// The full SKU replaces the plugin-only modules with inert stand-ins at
	// resolve time, so their code, strings and dependencies never enter its
	// client bundle.
	turbopack: { resolveAlias: pluginStubs() },
};

export default nextConfig;
