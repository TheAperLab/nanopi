// Pure routing helpers for PR change checks. Kept separate from the executable so
// tests can assert which checks run without invoking pnpm/build/test.

const YAML = /\.ya?ml$/i;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const JS = /\.(?:mjs|cjs|js|jsx)$/i;
const TS = /\.[cm]?tsx?$/i;

/** Parse `git diff --name-status -z`, keeping old names away from file linters. */
export function parseChangedPaths(output) {
	const fields = output.split("\0");
	const files = [];
	const removedFiles = [];
	for (let index = 0; index < fields.length - 1; ) {
		const status = fields[index++][0];
		const path = fields[index++];
		if (status === "D" || status === "R") removedFiles.push(path);
		if (status === "R" || status === "C") files.push(fields[index++]);
		else if (status !== "D") files.push(path);
	}
	return { files, removedFiles };
}

export function routeChangedFiles(files, removedFiles = []) {
	const current = files.filter(Boolean);
	const list = [...current, ...removedFiles];
	const yamls = current.filter((file) => YAML.test(file));
	const workflows = yamls.filter((file) => WORKFLOW.test(file));
	const jsFiles = current.filter((file) => JS.test(file));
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
