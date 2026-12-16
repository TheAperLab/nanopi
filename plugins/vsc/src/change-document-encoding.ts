import { isUtf8 } from "node:buffer";

export const UTF8_BOM = "\uFEFF";
const UTF8_BOM_BYTES = Buffer.from(UTF8_BOM, "utf8");

/** A BOM makes VS Code open and save this virtual file as UTF-8. */
export function encodeChangeDocument(text: string): Buffer {
	return Buffer.from(text.startsWith(UTF8_BOM) ? text : UTF8_BOM + text, "utf8");
}

export function normalizeChangeDocumentBytes(bytes: Uint8Array): Uint8Array | undefined {
	if (!isUtf8(bytes)) return undefined;
	// VS Code sometimes writes plain UTF-8, for example for .code-workspace files.
	return UTF8_BOM_BYTES.equals(bytes.subarray(0, UTF8_BOM_BYTES.length))
		? bytes
		: Buffer.concat([UTF8_BOM_BYTES, bytes]);
}
