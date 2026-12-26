# Run nanopi in an isolated environment

Use an isolated environment to limit the files, credentials, processes, and network services that generated commands can access or affect.

You can isolate the complete nanopi process or keep nanopi on the host and route selected tools into an isolated environment.

## Choose an isolation method

| Method | Where nanopi runs | What is isolated | Credential handling | Best for |
|---|---|---|---|---|
| Plain Docker | Container | nanopi, built-in tools, `!` commands, and modules | Credentials passed into the container | A straightforward local container boundary |
| Docker Sandboxes | Managed sandbox | nanopi, built-in tools, `!` commands, and modules | Provider credentials remain on the host and are substituted by the proxy | Managed local isolation without exposing the real provider key |
| OpenShell | Local or remote sandbox | nanopi, built-in tools, `!` commands, and modules | Policy-controlled credentials and inference routing | Filesystem, process, network, and credential policies |
| Shell sandbox (`/sandbox`) | On the host, inside `bubblewrap` or `sandbox-exec` | Commands started by the `bash` tool | The host process keeps every credential; the sandbox narrows what a command can write or reach | Blocking writes and network for shell commands without a container |

The method changes where module tools run. When the complete nanopi process runs inside an isolated environment, its module tools run there too.

## Confine shell commands without a container

`/sandbox on` wraps the `bash` tool in `bubblewrap` (Linux) or `sandbox-exec` (macOS). Only the command execution is wrapped: the model keeps the same tool description and output handling, and the host nanopi process stays outside the boundary.

The local shell sandbox is unavailable in SSH workspaces. In an SSH session, `/sandbox` reports that limitation and leaves your local settings intact.

On Windows `/sandbox` has no backend (`bwrap` is Linux-only and `sandbox-exec` is macOS-only). Pointing `shellPath` at Git Bash or a WSL `bash.exe` does not help: platform detection runs on the nanopi host process, not on the shell. To isolate work on a Windows machine, run nanopi itself inside WSL2 (install `bubblewrap` in the distro, then use `/sandbox on` there) or inside a Linux container or VM with one of the whole-process methods below. For Windows-native isolation without WSL, run nanopi in the Windows Sandbox feature (the disposable VM, not `/sandbox`) or under a separate low-privilege Windows user account.

```text
/sandbox on
/sandbox on --network
/sandbox on --engine bwrap --writable /tmp/build
/sandbox
/sandbox off
```

What the sandbox does:

- `cwd` is writable. Also writable: the sandbox home and any existing directories passed with `--writable` (non-existent paths are skipped).
- On Linux, bwrap starts from an empty root and read-only bind-mounts system roots (`/usr`, `/bin`, `/lib`, `/etc`, `/opt`, `/nix/store`, and so on) so ordinary toolchains run. Host paths that are not mounted — including your real home directory — are not visible inside the sandbox at all, rather than read-only. bwrap does not bind the host's `/tmp` by default: `/tmp` only exists inside the sandbox if another mount path (such as a `cwd` under `/tmp`) forces it to be created as a parent directory, and files written there then land on the sandbox's private root tmpfs and vanish on exit rather than reaching the host `/tmp`. Pass `--writable /tmp` (or a dedicated directory under it) when a command needs a real shared temp dir.
- On macOS, Seatbelt uses `(allow default)` plus `(deny file-write*)` and re-allows writes under `/tmp`, `/private/tmp`, `/private/var/tmp`, and the writable directories. Reads are **not** restricted: real dotfiles and `~/.ssh` remain readable, and their writes are blocked by the write deny (subject to the relative-path caveat below).
- `$HOME` inside sandboxed commands is `<agentDir>/sandbox` by default (or the `home` setting), on both Linux and macOS. This directory is **not created automatically**: create it beforehand (for example `mkdir -p ~/.nanopi/agent/sandbox`) or point `home` at an existing directory. When it does not exist, it is not writable inside the sandbox, so tools that write to `$HOME` can fail.
- Network is blocked unless the sandbox was enabled with `--network` (`--unshare-net` on Linux, explicit `(deny network*)` on macOS). When network is off, interactive calls to `bash` show a UI-only `network blocked by sandbox` notice that is not sent to the model.

What it does not do:

- It is not a permission prompt. Approving a call still decides whether a command runs; the sandbox only limits what it can touch afterwards. `--yolo` and unattended runs skip the prompt (when not in plan mode or blocked by shell guard) and the sandbox still applies to `bash`.
- It only covers the model's `bash` tool calls. The `edit` and `write` tools write as the nanopi process, `read` can read host files outside the sandbox mounts, `powershell` is not routed through the sandbox backend, and `!` commands run outside the sandbox because they are your own input.
- It does not scrub environment variables other than `HOME`, or restrict network destinations when `allowNetwork` is on (there is no domain/IP allowlist). Do not treat `--network` as safe for untrusted commands just because dotfiles are protected.
- It does not enforce `shellPath` or per-call `timeout` inside the wrapper: sandboxed commands currently run through `/bin/sh -c` via `execInLocalShell`, which ignores `timeout` and only SIGKILLs its direct child on abort (Linux bwrap's `--die-with-parent` cleans up bwrap's children when bwrap dies; macOS `sandbox-exec` children are not reaped by a parent-death mechanism).
- macOS `sandbox-exec` filters on resolved absolute paths only, so writes through relative paths outside the working directory are not stopped. Do not treat it as equivalent to `bubblewrap`.
- It does not protect credentials that sit inside a writable root or arrive in environment variables.

Settings live in `<agentDir>/extra/settings.json`, with an optional `.nanopi/extra/settings.json` project override:

```json
{
  "sandbox": {
    "engine": "bwrap",
    "allowNetwork": false,
    "writable": ["/tmp/build"]
  }
}
```

A project `sandbox` value replaces the whole global `sandbox` object (it is not deep-merged), and project files are read without a project-trust check — only put a `sandbox` block in repositories you trust. Setting `"sandbox": null` in either file disables the sandbox, including overriding a global `sandbox` block. `/sandbox off` deletes only the global block, so a non-null project block keeps the sandbox enabled (the command reports the effective state). Relative `writable` entries resolve against the command's `cwd`; relative `home` resolves against nanopi process's cwd when the session applies settings. Optional fields are `engine` (`"bwrap"` or `"sandbox-exec"`), `home`, `writable`, and `allowNetwork`.

If the launcher is missing, `/sandbox on` refuses to enable it and shell commands keep running unsandboxed. If a configured launcher goes missing at session start, interactive sessions warn and run `bash` unsandboxed, while unattended sessions (`print`, `json`, `rpc`) fail closed with `sandbox unavailable` and exit code 1 on every `bash` call. `detectSandbox` only checks that the launcher binary exists, not whether user namespaces are allowed: where a kernel or outer container blocks user namespaces, `/sandbox on` still enables, and bwrap then fails per command with its own non-zero exit instead of running unsandboxed. For a boundary that also covers `edit`, `write`, `!` commands, and modules, use a container or one of the methods above instead.

## Decide what nanopi can access

An isolated process can still affect resources you expose to it:

- A read-write host mount lets nanopi modify those host files.
- Mounting `~/.nanopi/agent` exposes your nanopi credentials, settings, and sessions.
- Environment variables passed into a container are available to processes inside it.
- Network access may allow code or tool output to leave the environment.
- Tool-only isolation does not constrain the host nanopi process or module tools that do not use the isolated backend.

Expose only the working folder, credentials, and network destinations needed for the task. Use read-only mounts or copy files into and out of the environment when you do not want writes to affect the host.

## Run nanopi in plain Docker

Plain Docker provides the simplest whole-process container boundary.

### Use the published image

Each release tag publishes `ghcr.io/nekosekaimoe/nanopi` (amd64 and arm64). Run it
from the working folder you want nanopi to access:

```bash
docker run --rm -it \
  -e ANTHROPIC_API_KEY \
  -v "$PWD:/workspace" \
  -v nanopi-agent-home:/home/nanopi/.nanopi/agent \
  ghcr.io/nekosekaimoe/nanopi:latest
```

`latest` follows release tags; pin a tag (`:v20261022`) to keep a version. The image
ships `node`, `git` and `ripgrep` so the read-only tools run at full speed inside the
container, and runs as the non-root user `nanopi`, whose agent directory is
`/home/nanopi/.nanopi/agent`. Without `ripgrep`/`fd` the `grep` and `find` tools still
work through an in-process walker, just slower.

### Build your own image

The published image is `node:24-bookworm-slim` plus the release bundle (see
`Dockerfile` in the repository root). If you need a different base, download the
bundle and copy it in:

```dockerfile
FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep \
  && rm -rf /var/lib/apt/lists/*

COPY nanopi.js /opt/nanopi/nanopi.js

WORKDIR /workspace
ENTRYPOINT ["node", "/opt/nanopi/nanopi.js"]
```

Download the bundle with `install.js` (it lands in `~/.local/bin` by default, so pass
`--out nanopi.js` to get the single file), then build from that directory:

```bash
docker build -t nanopi-sandbox .
```

Replace `ANTHROPIC_API_KEY` with the credential required by your provider. The named `nanopi-agent-home` volume keeps container-local settings, credentials, and sessions between runs.

Do not mount the host's `~/.nanopi/agent` unless the container should have access to your host nanopi configuration and credentials.

### Verify the workspace

Inside nanopi, run:

```text
!pwd
```

The command should report `/workspace`. Changes under `/workspace` write through to the mounted host folder. Remove the bind mount or use a read-only mount when that is not acceptable.

## Run nanopi with Docker Sandboxes

[Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) runs the complete nanopi process inside a managed sandbox. Its proxy can keep the real provider credential on the host and substitute it when requests leave the sandbox.

Configure credentials before creating the sandbox. Do not run `/login` inside the sandbox because that writes a real credential into it.

### Use a Claude Pro or Max token

Generate the token with `claude setup-token` on a machine with Claude Code. If an `anthropic` secret is already configured, remove it first so the proxy does not add an API-key header alongside the bearer token:

```bash
sbx secret rm anthropic

sbx secret set-custom \
  --host api.anthropic.com \
  --env ANTHROPIC_OAUTH_TOKEN \
  --placeholder 'sk-ant-oat01-{rand}'
```

`sbx secret set-custom` reads the real token from standard input. The sandbox receives an OAuth-shaped placeholder, which the proxy replaces only for requests to the configured host.

For an Anthropic API key, use `sbx secret set anthropic` instead.

### Start nanopi

Run this from the working folder you want mounted:

```bash
sbx run --kit "docker.io/sbx/nanopi-kit:latest" nanopi
```

For an existing sandbox, run nanopi non-interactively with:

```bash
sbx exec <sandbox-name> -- nanopi -p "list the failing tests"
```

See the [nanopi kit documentation](https://github.com/docker/sbx-kits-contrib/tree/main/nanopi) for other providers, troubleshooting, and image pinning.

## Run nanopi with OpenShell

[NVIDIA OpenShell](https://docs.nvidia.com/openshell/about/overview) provides local or remote sandboxes with filesystem, process, network, credential, and inference policies.

### Select a gateway

Every sandbox requires an active gateway:

```bash
openshell gateway add <gateway-url> --name <name>
openshell gateway select <name>
```

### Create the sandbox

```bash
openshell sandbox create --name nanopi-sandbox --from nanopi -- nanopi
```

nanopi, its built-in tools, `!` commands, and module tools run inside the OpenShell boundary.

### Transfer files to a remote sandbox

A remote gateway does not bind-mount your host working folder. Clone the repository inside the sandbox or transfer files explicitly:

```bash
openshell sandbox upload nanopi-sandbox ./working-folder /workspace
openshell sandbox download nanopi-sandbox /workspace/working-folder ./working-folder-out
```

OpenShell inference routing can keep raw model credentials outside the sandbox. When configured, point nanopi at the corresponding OpenAI-compatible or Anthropic-compatible endpoint exposed by the gateway.
