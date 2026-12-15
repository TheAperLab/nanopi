/** Split a leading UTF-8 byte order mark from decoded text. */
export function splitBom(content: string): { bom: string; text: string } {
	return content.startsWith("\uFEFF") ? { bom: "\uFEFF", text: content.slice(1) } : { bom: "", text: content };
}

/** Remove a leading UTF-8 byte order mark from decoded text. */
export function stripBom(content: string): string {
	return splitBom(content).text;
}

/**
 * Remove every trailing `char`, in linear time. `text.replace(new RegExp(`${char}+$`), "")`
 * retries the run from every position, so a long trailing run is quadratic.
 */
export function stripTrailingRun(text: string, char: string): string {
	let end = text.length;
	while (end > 0 && text.startsWith(char, end - char.length)) end -= char.length;
	return end === text.length ? text : text.slice(0, end);
}
