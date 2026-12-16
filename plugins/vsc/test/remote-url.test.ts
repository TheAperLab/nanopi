import assert from "node:assert/strict";
import test from "node:test";
import { externalWebuiUrl, needsForwarding } from "../src/remote-url.ts";

// Issue #1132: in a remote window the webview renders on the client machine
// while the `nanopi webui` child listens on the remote loopback. The raw
// `http://127.0.0.1:<port>` URL points the iframe at the client's own port, so
// it goes through `asExternalUri` first; the forwarded URL carries the launch
// token and is checked before it is loaded.

const LOOPBACK = "http://127.0.0.1:41001/?token=abcdef0123";

test("only a remote window forwards the port", () => {
	assert.equal(needsForwarding(undefined), false);
	assert.equal(needsForwarding(""), false);
	assert.equal(needsForwarding("ssh-remote"), true);
	assert.equal(needsForwarding("dev-container"), true);
	assert.equal(needsForwarding("wsl"), true);
});

test("a forwarded loopback URL with the same token is used as given", () => {
	const forwarded = "http://127.0.0.1:52001/?token=abcdef0123";
	assert.equal(externalWebuiUrl(forwarded, LOOPBACK), forwarded);
	// Localhost is the client's own loopback too, and some servers resolve to it.
	const localhost = "http://localhost:52001/?token=abcdef0123";
	assert.equal(externalWebuiUrl(localhost, LOOPBACK), localhost);
});

test("a relay origin is refused: the URL carries the launch token", () => {
	assert.throws(
		() => externalWebuiUrl("https://abc-52001.westeurope.insiders.browser.relay.example/?token=abcdef0123", LOOPBACK),
		/not a forwarded loopback address/,
	);
	assert.throws(() => externalWebuiUrl("http://example.com:52001/?token=abcdef0123", LOOPBACK), /not a forwarded/);
});

test("an IPv6 literal is refused: the webview CSP cannot name one", () => {
	assert.throws(() => externalWebuiUrl("http://[::1]:52001/?token=abcdef0123", LOOPBACK), /IPv6 literal/);
});

test("a forwarded URL that lost the token is refused", () => {
	assert.throws(() => externalWebuiUrl("http://127.0.0.1:52001/", LOOPBACK), /dropped the launch token/);
	assert.throws(
		() => externalWebuiUrl("http://127.0.0.1:52001/?token=0000000000", LOOPBACK),
		/dropped the launch token/,
	);
});
