import bash from "shiki/langs/bash.mjs";
import css from "shiki/langs/css.mjs";
import diff from "shiki/langs/diff.mjs";
import go from "shiki/langs/go.mjs";
import html from "shiki/langs/html.mjs";
import javascript from "shiki/langs/javascript.mjs";
import json from "shiki/langs/json.mjs";
import markdown from "shiki/langs/markdown.mjs";
import python from "shiki/langs/python.mjs";
import rust from "shiki/langs/rust.mjs";
import sql from "shiki/langs/sql.mjs";
import tsx from "shiki/langs/tsx.mjs";
import typescript from "shiki/langs/typescript.mjs";
import xml from "shiki/langs/xml.mjs";
import yaml from "shiki/langs/yaml.mjs";
import dark from "shiki/themes/github-dark.mjs";
import light from "shiki/themes/github-light.mjs";

export const markdownLanguages = {
	bash,
	css,
	diff,
	go,
	html,
	javascript,
	json,
	markdown,
	python,
	rust,
	sql,
	tsx,
	typescript,
	xml,
	yaml,
};

export const markdownThemes = { light, dark };

export const markdownLanguageAliases: Record<string, string> = {
	sh: "bash",
	shell: "bash",
	zsh: "bash",
	js: "javascript",
	jsx: "javascript",
	ts: "typescript",
	py: "python",
	rs: "rust",
	yml: "yaml",
	md: "markdown",
	svg: "xml",
};
