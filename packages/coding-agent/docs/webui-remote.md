# Reach the webui from another device

`nanopi webui` serves the browser UI on this machine. This page is about opening
that UI from somewhere else: a phone on the same network, a laptop on another
network, or a browser on a remote server's host.

The daemon stays the same. What changes is how a browser gets a route to it.

## What `nanopi webui` already provides

```bash
nanopi webui            # http://127.0.0.1:5335
nanopi webui -p 8080    # another port, still loopback
nanopi webui -p 0       # OS-assigned port, printed in the banner
```

- It prints one line with the URL to open: `http://127.0.0.1:5335/?token=<48 hex>`.
- Every API route requires that token as `Authorization: Bearer <token>`, compared
  in constant time. `/health` and the static assets are the exceptions, because the
  SPA cannot read the token before it answers.
- The token lives in memory only. Restarting the daemon invalidates every open tab.
- The browser moves the token from the URL into `sessionStorage` and strips it
  from the address bar, so an open tab does not re-share it.
- `/terminal` is a WebSocket and takes the token as `?token=` or a
  `sec-websocket-protocol` entry, because a browser cannot set an `Authorization`
  header on an upgrade.

There is no `--host` flag and no plain-HTTP bind on a public interface. Both are
deliberate; see [why not bind the daemon itself](#why-not-bind-the-daemon-itself).

The keepalive and reconnect behaviour of the SSE stream is what makes tunnels
usable: `GET /chat` and `GET /chat/attach` are ordinary HTTP requests, so a link
that drops mid-turn resumes from the tab instead of losing the session.

## Use a tunnel

Any tool that terminates TLS for you and forwards plain HTTP to a local port
works, because the daemon only ever sees a request from `127.0.0.1`. Run
`nanopi webui` first, then start the tunnel.

### Tailscale (private, no public DNS)

Best when both ends are yours. Nothing is exposed to the internet.

```bash
tailscale serve --bg 5335     # https://<machine>.<tailnet>.ts.net
tailscale funnel 5335         # optional: also publish to the internet
```

Open the printed `https://` URL and append `?token=` from the `nanopi webui`
line. Access is limited to devices in your tailnet; `funnel` is the only switch
that changes that.

### Cloudflare Tunnel

Best when the browser is not on your network and installing a VPN is not
practical. Needs a Cloudflare account and a domain on it.

```bash
cloudflared tunnel --url http://127.0.0.1:5335   # quick, throwaway hostname
cloudflared tunnel run nanopi                    # named tunnel, stable hostname
```

A quick tunnel prints a `https://<random>.trycloudflare.com` URL. Anyone holding
that URL and the token gets in, so treat the hostname as a second secret and do
not leave quick tunnels running.

### SSH port forwarding

No extra software, no public endpoint. Newer OpenSSH clients forward the remote
port to the client with `-L`.

```bash
# on the machine that runs nanopi
nanopi webui

# from anywhere that can ssh to it
ssh -N -L 5335:127.0.0.1:5335 user@host
```

Then open `http://127.0.0.1:5335/?token=…` locally. The token still travels over
plain HTTP, but only across loopback and the SSH channel, both of which are
already private.

### Caddy or another reverse proxy

Use this when the machine already terminates TLS for other services.

```caddyfile
nanopi.example.com {
	reverse_proxy 127.0.0.1:5335
}
```

Caddy fetches a certificate automatically. Two things to keep:

- Do not strip the `Authorization` header on the way through.
- Do not add your own basic auth *instead of* the token check. Extra auth in
  front is fine; a proxy that removes or rewrites `Authorization` breaks the
  daemon's only check.

## Treat the URL as a credential

The token is the whole authentication scheme: no users, no roles, no per-route
scopes. Anyone who has the token can read any file the process can read, run
commands in the sidebar terminal, and drive the agent.

So the remote path only holds up if the transport is encrypted:

| Route | Encrypted on the wire | Reachable by |
|---|---|---|
| Loopback only | No, and it does not need to be | Processes on this machine |
| Tailscale / SSH forwarding | Yes | Your devices / your ssh key |
| Cloudflare Tunnel / Caddy | Yes | Whoever has the URL and token |

A tunnel does not give you per-device identity: two browsers sharing a token
are indistinguishable in the daemon. It also does not revoke a token that is
already in use. `nanopi webui --token-ttl 1h` bounds how long a leaked URL keeps
working — the accepted units are `s`, `m`, `h`, and `d` (up to one year) — while
a restart remains the immediate way to invalidate every existing tab.

## Expire the launch URL

```bash
nanopi webui --token-ttl 1h
```

Without `--token-ttl`, the token lives for the process's lifetime. With it, the
launch output prints the expiry time and logs once when the token passes it.
HTTP API calls and the `/terminal` WebSocket both reject the token after that
point; a shell session already open is not torn down. Restarting `nanopi webui`
still issues a new token, which is the immediate revocation story.

## Keep the surface small

- Bind to loopback and let the tunnel do the exposing. The daemon never needs to
  listen on `0.0.0.0`.
- Port-forward only while you need it. `ssh -L` and `tailscale serve` end with
  the process or the `tailscale serve reset`.
- Keep `nanopi webui` on a machine and a working directory you would accept
  model-generated commands on. The webui adds a remote door to the same
  permissions described in [Run nanopi safely](security.md); it does not narrow
  them.
- Put `git` and a backup around the workspace. Reachability is not the risk;
  the agent acting on your repository is.

<a id="why-not-bind-the-daemon-itself"></a>
## Why not bind the daemon itself

A `--host 0.0.0.0` flag would be one line of code and is exactly the change that
turns a local tool into a remotely exploitable one:

- The daemon speaks plain HTTP, so the token would cross the network in clear
  text: any shared Wi-Fi or upstream proxy sees it.
- The token cannot be revoked, rotated, or scoped, so one leaked URL access is a
  permanent grant for the process's lifetime.
- The API is not just a chat: `/fs/write`, `/fs/mkdir`, `/cd`, the sidebar
  terminal, and provider-account endpoints all sit behind the same single
  check. There is no per-route permission story to narrow a leaked token with.

TLS, expiry, and pairing do exist in the wild (see the comparison in
[the webui shape note](https://cnb.cool/shinytale/nanopi/-/blob/main/.agents/notes/implemented/architecture/2026-11-13-webui-is-one-conversation-not-a-chat-hub.md)),
but each is a separate mechanism with its own device model and secret storage.
A tunnel provides the transport layer today with zero code in this repository,
which is why the answer is a page like this one instead of a binding flag.
