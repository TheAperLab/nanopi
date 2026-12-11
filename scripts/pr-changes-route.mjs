// Pure routing helpers for PR change checks. Kept separate from the executable so
// tests can assert which checks run without invoking pnpm/build/test.

const YAML = /\.ya?ml$/i;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const JS = /\.(?:mjs|cjs|js|jsx)$/i;
const TS = /\.[cm]?tsx?$/i;

export function routeChangedFiles(files) {
	const list = files.map((file) => file.trim()).filter(Boolean);
	const yamls = list.filter((file) => YAML.test(file));
	const workflows = yamls.filter((file) => WORKFLOW.test(file));
	const jsFiles = list.filter((file) => JS.test(file));
	const tsFiles = list.filter((file) => TS.test(file));
	return {
		files: list,
		yamlFiles: yamls,
		workflowFiles: workflows,
		jsFiles,
		tsFiles,
		fullChecks: tsFiles.length > 0,
	};
}
