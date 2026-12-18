import assert from "node:assert/strict";
import test from "node:test";
import { buildPanelDocument, loadingDocument, statusDocument, webuiOrigin } from "../src/panel-html.ts";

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

// Issue #1125: the panel carries one script of its own so the webui's card can
// ask the editor to open a change in its diff view. It is the only script, it
// is nonce-gated, and it forwards one message shape from the webui's origin.
test("the document's only script is the nonce-gated diff bridge", () => {
	const { html } = buildPanelDocument(URL, { nonce: "test" });
	assert.match(html, /default-src 'none'/);
	assert.match(html, /script-src 'nonce-test'/);
	const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0]);
	assert.equal(scripts.length, 1);
	assert.match(scripts[0], /nonce="test"/);
	assert.match(html, /nanopi:open-diff/);
	assert.match(html, /event\.origin !== ORIGIN/);
	assert.match(html, /acquireVsCodeApi\(\)/);
});

test("the bridge never uses a wildcard message target and carries no token", () => {
	const { html } = buildPanelDocument(URL, { nonce: "test" });
	const script = /<script[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
	assert.doesNotMatch(script, /abcdef0123/);
	assert.doesNotMatch(script, /postMessage\([^)]*"\*"/);
});

test("the bridge's origin is the webui's, not anything the page can set", () => {
	const { html } = buildPanelDocument(URL, { nonce: "test" });
	assert.match(html, /const ORIGIN = "http:\/\/127\.0\.0\.1:41001"/);
});

test("the bridge forwards ready and terminal requests and relays host payloads to the iframe", () => {
	const { html } = buildPanelDocument(URL, { nonce: "test" });
	assert.match(html, /type: "nanopi:embed-ready", draftId: data\.draftId/);
	assert.match(html, /type: "nanopi:pick-terminal", requestId: data\.requestId, draftId: data\.draftId/);
	assert.doesNotMatch(html, /terminalId|nanopi:request-terminals/);
	assert.match(
		html,
		/type: "nanopi:context-received", requestId: data\.requestId, draftId: data\.draftId, accepted: data\.accepted === true/,
	);
	assert.match(html, /nanopi-host/);
	assert.match(html, /FRAME\.contentWindow\.postMessage\(data\.payload, ORIGIN\)/);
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

test("restoration persists the folder identity on loading, ready and retry pages", () => {
	const options = { nonce: "test", folderUri: "file:///work/repo" };
	for (const { html } of [
		loadingDocument(options),
		buildPanelDocument(URL, options),
		statusDocument("Forwarding failed", { ...options, retry: true }),
	]) {
		assert.match(html, /setState\(\{ folderUri: "file:\/\/\/work\/repo"/);
	}
	const { html } = statusDocument("Forwarding failed", { ...options, retry: true });
	assert.doesNotMatch(html, /<iframe|token=/);
	assert.match(html, /postMessage\(\{ type: "retry" \}\)/);
});

test("a URL with a quote cannot break out of the src attribute", () => {
	const { html } = buildPanelDocument('http://127.0.0.1:1/?token="><script>', { nonce: "test" });
	assert.match(html, /src="http:\/\/127\.0\.0\.1:1\/\?token=&quot;&gt;&lt;script&gt;"/);
	// The launch URL's own `<script>` stayed escaped: the only real script tag is
	// the bridge, which carries the nonce.
	const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0]);
	assert.equal(scripts.length, 1);
	assert.match(scripts[0], /nonce="test"/);
});
