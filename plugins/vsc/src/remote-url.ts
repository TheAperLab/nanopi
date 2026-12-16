// Remote windows (SSH, Dev Container, WSL, tunnels) render the webview on the
// client machine while the `nanopi webui` child listens on the remote
// loopback. The raw `http://127.0.0.1:<port>` URL would point the iframe at
// the client's own loopback and every request would be refused; `asExternalUri`
// asks VS Code to forward the port and answers the address the client can use.
//
// The launch URL carries the daemon's bearer token, so the forwarded address is
// checked before it reaches the iframe: a browser relay origin would hand the
// token to a third-party host.

/** Whether a webui URL has to go through `asExternalUri` in this window. */
export function needsForwarding(remoteName: string | undefined): boolean {
	return typeof remoteName === "string" && remoteName.length > 0;
}

/** Hostnames a forwarded URL may use: the client's own loopback, nothing else. */
function isLoopbackHostname(hostname: string): boolean {
	return hostname === "127.0.0.1" || hostname === "localhost";
}

/**
 * Check a URL `asExternalUri` produced for the loopback launch URL, and return
 * it unchanged.
 *
 * Throws for anything the iframe must not load: an IPv6 literal (the webview
 * CSP cannot name it), a non-loopback host (a relay origin would receive the
 * token), and a URL that lost the launch token (it would open the daemon and
 * be refused with 401).
 */
export function externalWebuiUrl(external: string, launch: string): string {
	const forwarded = new URL(external);
	const original = new URL(launch);
	if (
		(forwarded.protocol !== "http:" && forwarded.protocol !== "https:") ||
		forwarded.username ||
		forwarded.password
	) {
		throw new Error("VS Code returned an invalid forwarding URL.");
	}
	if (forwarded.hostname.startsWith("[")) {
		throw new Error("VS Code forwarded the Web UI to an IPv6 literal, which the webview cannot load.");
	}
	if (!isLoopbackHostname(forwarded.hostname)) {
		throw new Error("The address VS Code returned is not a forwarded loopback address.");
	}
	// The token is the only way into the daemon: the forwarded URL must carry
	// the same one. `asExternalUri` keeps path and query, so a mismatch means a
	// relay rewrote the URL.
	if (forwarded.searchParams.get("token") !== original.searchParams.get("token")) {
		throw new Error("The forwarded address dropped the launch token.");
	}
	return external;
}
