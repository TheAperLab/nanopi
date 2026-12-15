import { randomBytes } from "node:crypto";

// The panel is a single iframe of the local webui. CSP is what makes that
// work: `frame-src` allows only the loopback origin the supervisor started.
// This document itself evaluates no script, so `default-src 'none'` keeps the
// launch URL's `?token=` out of a script context here; the iframe's own script
// is the webui's document and is subject to its own policy.

/** Origin of a webui launch URL, e.g. `http://127.0.0.1:5335`. */
export function webuiOrigin(url: string): string {
	const parsed = new URL(url);
	return `${parsed.protocol}//${parsed.host}`;
}

export interface PanelDocument {
	html: string;
	nonce: string;
}

function documentShell(nonce: string, csp: string, body: string): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>NanoPi</title>
<style nonce="${nonce}">
	html, body { margin: 0; padding: 0; height: 100%; background: var(--vscode-editor-background, #111); }
	body { font-family: var(--vscode-font-family, sans-serif); color: var(--vscode-foreground, #ccc); font-size: 13px; }
	#frame { border: 0; width: 100%; height: 100%; display: block; }
	.message { padding: 16px; }
</style>
</head>
<body>
${body}
</body>
</html>
`;
}

/** The webview document that hosts the webui in an iframe. */
export function buildPanelDocument(url: string, options?: { nonce?: string }): PanelDocument {
	const nonce = options?.nonce ?? randomBytes(16).toString("base64url");
	const csp = ["default-src 'none'", `frame-src ${webuiOrigin(url)}`, `style-src 'nonce-${nonce}'`].join("; ");
	const body = `<iframe id="frame" src="${escapeAttribute(url)}" allow="clipboard-read; clipboard-write"></iframe>`;
	return { html: documentShell(nonce, csp, body), nonce };
}

/** Shown while the child process is starting, before a URL exists. */
export function loadingDocument(options?: { nonce?: string }): PanelDocument {
	const nonce = options?.nonce ?? randomBytes(16).toString("base64url");
	const csp = `default-src 'none'; style-src 'nonce-${nonce}'`;
	return { html: documentShell(nonce, csp, `<p class="message">Starting the NanoPi web UI…</p>`), nonce };
}

function escapeAttribute(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
