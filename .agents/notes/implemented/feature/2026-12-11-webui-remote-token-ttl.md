# Agent Note: WebUI remote access and expiring launch token

Status: implemented

Ref: shinytale/agent/nanopi#1072

See [remote access is a tunnel, not a public bind](../architecture/2026-12-11-webui-remote-access-is-a-tunnel-not-a-bind-flag.md) for the transport decision this note builds on.

## Problem

`nanopi webui` already had a local HTTP server with a random token in the launch URL, but no documented path for reaching it from another machine. A naive fix is to bind `0.0.0.0` and share the URL: that sends a long-lived credential over plain HTTP, with no expiry and no revocation. The alternative considered in issue #1072 was a hosted platform's relay, pairing, TLS pinning, and device management, which would add several system-level dependencies to a single-bundle, Node-only tool.

## Decision

Remote access stays a deployment concern. The docs now recommend keeping the default loopback bind behind an HTTPS tunnel (`cloudflared`, Tailscale Funnel) or a reverse proxy (`Caddy`) that terminates TLS. nanopi itself gains no relay, pairing UI, or certificate code.

`nanopi webui --token-ttl <duration>` makes the launch URL token expire. Durations are positive integers with `s`/`m`/`h`/`d` suffixes, capped at one year; no flag keeps the current never-expiring behaviour. `parseTokenTtl()` accepts `string | undefined`: a missing value rejects (returns `undefined`) the same as a malformed one, so the CLI prints its friendly invalid-TTL error instead of crashing on `value.trim()`. The token timestamp is recorded at startup. HTTP API auth checks `tokenValid()` inside `authorized()`; the `/terminal` WebSocket upgrade checks it first with an early `if (!tokenValid()) reject(401)` so expiry gates every credential form — `Authorization`, `?token=`, and `sec-websocket-protocol` — before any comparison. An expired token cannot keep a shell connection open after HTTP calls start failing. The launch output prints the expiry time and logs once when it passes; `scheduleTokenExpiryLog()` waits in `setTimeout` slices capped at 2^31-1 ms so a TTL up to one year does not fire the log immediately.

## Alternatives considered

- **Bind `0.0.0.0` and share the token URL.** Rejected: plain HTTP carries the credential in the URL, there is no TLS, no expiry, and no revocation. The token grants file read/write and shell access in the workspace.
- **Build a relay + pairing flow with TLS pinning and device management.** Rejected: that is a platform layer (multiple Rust crates in the compared project) and conflicts with nanopi's single-bundle, zero-system-dependency design. The tunnel/proxy path gives the same remote reach without owning that infrastructure.
- **Rotate tokens automatically on a fixed schedule.** Rejected: a fixed schedule would break a long-running session that outlives the first TTL. An opt-in flag keeps the default behaviour intact for local use.
- **One `setTimeout(remaining)` for the expiry log.** Rejected: `remaining` can reach one year (~3.15e10 ms), past Node's signed-32-bit timer limit; the timer would fire at boot and log "expired" while the token was still valid. Bounded slices that re-check `Date.now()` avoid that.

## Consequences

- A leaked remote URL stops working after its TTL; a valid token is still fully privileged until then. There are no user accounts or per-device revocation.
- Restarting `nanopi webui` issues a new token even without `--token-ttl`, so any previously printed URL stops working.
- WebSocket and HTTP auth share the same expiry check; an expired token is rejected on the next request or upgrade, but an already established shell session is not torn down.
- `packages/coding-agent/test/webui-auth.test.ts` pins duration parsing, rejection of missing/malformed/oversized values, the expiry boundary, and a fake-timer check that the expiry log waits past the 2^31-1 ms limit and fires once.
- `packages/coding-agent/test/webui-token-ttl-upgrade.test.ts` drives the real server over a raw WebSocket handshake to prove the `?token=` upgrade is accepted before the TTL and rejected with 401 after it.
