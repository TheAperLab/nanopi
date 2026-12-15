import assert from "node:assert/strict";
import test from "node:test";
import { buildPanelDocument, loadingDocument, webuiOrigin } from "../src/panel-html.ts";

// The webview document is the only place the extension writes HTML, and its
// CSP is what decides whether the iframe can load the webui at all. VS Code
// rewrites the CSP meta tag for webviews; the `frame-src` entry is the part
// that has to name the loopback origin exactly.

const URL = "http://127.0.0.1:41001/?token=abcdef0123";

test("webuiOrigin keeps the loopback origin and drops the token", () => {
	assert.equal(webuiOrigin(URL), "http://127.0.0.1:41001");
});

test("frame-src allows exactly the origin the supervisor started", () => {
	const { html } = buildPanelDocument(URL, { nonce: "test" });
	assert.match(html, /frame-src http:\/\/127\.0\.0\.1:41001;/);
	assert.doesNotMatch(html, /frame-src [^;]*\*/);
});

test("the iframe points at the full launch URL, token included", () => {
	const { html } = buildPanelDocument(URL, { nonce: "test" });
	assert.match(html, /<iframe[^>]+src="http:\/\/127\.0\.0\.1:41001\/\?token=abcdef0123"/);
});

test("the document loads no scripts", () => {
	const { html } = buildPanelDocument(URL, { nonce: "test" });
	assert.doesNotMatch(html, /<script/);
	assert.match(html, /default-src 'none'/);
});

test("the style nonce appears on the style element and in the CSP", () => {
	const { html, nonce } = buildPanelDocument(URL);
	assert.match(html, new RegExp(`<style nonce="${nonce}">`));
	assert.match(html, new RegExp(`style-src 'nonce-${nonce}'`));
});

test("the loading document has no iframe and no frame-src", () => {
	const { html } = loadingDocument({ nonce: "test" });
	assert.doesNotMatch(html, /<iframe/);
	assert.doesNotMatch(html, /frame-src/);
	assert.match(html, /Starting the NanoPi web UI/);
});

test("a URL with a quote cannot break out of the src attribute", () => {
	const { html } = buildPanelDocument('http://127.0.0.1:1/?token="><script>', { nonce: "test" });
	assert.doesNotMatch(html, /<script\b[^>]*>/i);
	assert.match(html, /src="http:\/\/127\.0\.0\.1:1\/\?token=&quot;&gt;&lt;script&gt;"/);
});
