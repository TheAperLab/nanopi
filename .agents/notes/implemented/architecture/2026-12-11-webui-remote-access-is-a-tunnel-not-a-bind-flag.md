# Agent Note: Webui remote access is a tunnel plus documentation, not a public bind

Status: implemented

## Problem

Issue #1066 asked whether nanopi should grow a "server + URL" mode the way maka
does, and #1072 answered the follow-up for the third item (OS process
isolation) in a separate issue. The first item is this one: `nanopi webui`
already prints `http://127.0.0.1:5335/?token=<48 hex>`, so a URL exists — what
is missing is reaching it from a phone, another network, or a remote host's
browser.

The tempting patch is one line in `runWebuiMode`: `server.listen(port, host)`
takes a host already, and `WebuiModeOptions.host` exists. Exposing it as
`--host 0.0.0.0` would make the daemon reachable in an afternoon. It would also
be the change that turns a local tool into a remotely exploitable one. Measured
against what maka actually built for the same feature — a relay (iroh QUIC),
signed one-shot pairing URIs, self-signed TLS with a persisted certificate
identity, TLS-exporter-derived SAS, and `access revoke` — the gap is not a flag,
it is a transport and an identity layer.

So the question #1072 asks is not "how do we bind wider" but "what does a user
who needs remote access actually do today, and does the documentation say so".

## Decision

Remote access is a tunnel in front of a loopback daemon, and the repository
ships the documentation instead of the bind flag:
`packages/coding-agent/docs/webui-remote.md`, linked from `docs.json` (Guides →
Run nanopi, after Security), from `docs/index.md`, and from the
`## Reduce impact and improve recovery` list in `docs/security.md`.

The page covers Tailscale (`serve` / `funnel`), Cloudflare Tunnel, SSH `-L`, and
a Caddy `reverse_proxy`, because each is one command against a port and none
requires code here. It also states the properties that do **not** exist and
which the flag would not have added: the token has no expiry, cannot be scoped,
and cannot be revoked without restarting the daemon; two browsers sharing a
token are indistinguishable, and the token is the only check on `/fs/write`,
`/cd`, `/terminal`, and the provider-account routes alike.

`WebuiModeOptions.host` stays what it is: an internal option the tests use, not
a CLI surface. The daemon's loopback bind and its in-memory, per-process token
stay the only authentication model.

## Alternatives considered

### Add `--host` / `--bind` to the CLI

Its strongest case: it is the literal read of "give it a URL and connect from
somewhere else", it costs one `parseArgs` branch, and users who already run
behind their own proxy lose nothing.

Rejected: the daemon speaks plain HTTP, so a wider bind puts the bearer token on
the wire in clear text; the token cannot be rotated, expired, or scoped, so one
leak is a permanent grant for the process's lifetime; and every route sits
behind that single check, so a leaked token is `bash` as the nanopi user, not
"read my chat". A flag that is safe only behind someone else's TLS terminator
should be documented as a tunnel, not exposed as a bind.

### Expiring tokens (`--token-ttl`) on top of the current bind

Its strongest case: #1072's own proposal names it as the cheap half of the maka
comparison — one `Map<token, expiresAt>`, no new dependency, no OS integration.
It bounds exposure of a leaked URL without requiring a tunnel.

Not done here, and not refused forever: expiry fixes one property (a leaked
token stops working) and leaves transport in the clear, so on its own it does
not make a public bind defensible. Adding it now would also touch the WebSocket
`?token=` path and `packages/webui/src/lib/api.ts`'s `sessionStorage` handoff —
a wire-contract change that wants its own issue rather than a rider on a docs
PR. Until then, restart is the revocation story and the page says so.

### Build a relay and pairing flow like maka

Its strongest case: it is the only design that works when neither side has a
reachable address, and it is where the comparison in #1066 comes from.

Rejected: six-plus crates of platform layer (QUIC relay, signed tickets, TLS
pinning, device revocation) against a single-file bundle whose whole premise is
"Node 24 and nothing else". A tunnel gets the same outcome with zero code in
this repository, and the user pays for it with a dependency they already have.

## Consequences

- The user-facing answer to "how do I use this from my phone" is a page, not a
  flag. It costs a tunnel dependency, which is the same dependency they would
  need for any other local service.
- `nanopi webui` keeps one honest security story: one token, one lifetime, one
  bind address. There is no configuration that narrows what a leaked token can
  do, which is why the page tells users to restart rather than to revoke.
- The page is where the next person looks before proposing `--host`. A PR that
  adds it should have to contradict this note rather than slip in as ordinary
  work.
- `WebuiModeOptions.host` remains unreachable from the CLI. If remote access
  ever grows a real transport, the natural first step is expiring tokens, then
  TLS, and the note above says which property each one buys.

## Testing

Documentation only — no behaviour changed. `pnpm run check` covers formatting,
`verify:agent-notes` covers this note's structure, and every command in the page
was checked against the flags the tools actually ship (`nanopi webui -p`,
`tailscale serve`/`funnel`, `cloudflared tunnel --url`, `ssh -L`,
Caddy `reverse_proxy`) and against the auth paths in
`packages/coding-agent/src/modes/webui/webui-server.ts`
(`bearerTokenMatches`, the `/terminal` upgrade check).
