# Security Policy

This document should guide you about understanding the security concept behind
nanopi and also where the boundaries are.

In general nanopi is a coding agent that runs locally within the security boundary
of the user that is running it.  It's the responsibility of the user to monitor
its operations or to contain it within a container, virtual machine or other
Sandbox solution.

nanopi treats the local user account and files writable by that account as inside
the same trust boundary as the nanopi process itself.  If an attacker can modify files
under the user's home directory, workspace, shell startup files, environment, or
nanopi configuration, they can generally influence nanopi or other local developer tools.
Reports that depend on such prior local write access are not security
vulnerabilities unless they demonstrate how nanopi grants that write access or crosses
an operating-system privilege boundary.

nanopi relies on users installing trustworthy extensions and loading trustworthy
skills and only to use nanopi within trusted repositories.  This is because files
like `AGENTS.md` or instructions in comments can be used to prompt inject the
coding agent trivially and this cannot be protected against.

## Shell sandbox boundary

The optional `/sandbox` backend (`packages/extra/src/sandbox.ts`) constrains only
commands run by the built-in `bash` tool: bubblewrap on Linux and `sandbox-exec`
(Seatbelt) on macOS. It is filesystem/network containment for those commands,
not a sandbox for the nanopi process or its plugins.

Outside that boundary:

- **Other tools and shell entry points are not sandboxed.** `edit` and `write`
  write with the nanopi process's OS permissions, and `read` reads with them.
  User-typed `!`/`!!` commands run through the local (or SSH remote) shell
  backend directly, and `powershell` is not routed to the sandbox backend.
- **MCP servers are not sandboxed.** stdio MCP servers are spawned under the
  user's OS account by `mcp-lite`, outside the session filesystem sandbox;
  HTTP MCP servers control their own remote side effects. Shell sandbox rules
  do not apply to either.
- **Extensions, skills, and LSP servers are not sandboxed.** Extensions and
  skills run in-process as trusted code, and language servers are spawned as
  ordinary child processes outside `/sandbox`.
- **Windows has no sandbox backend.** `detectSandbox` reports unsupported there;
  `/sandbox on` fails rather than enabling. Pointing `shellPath` at Git Bash or
  a WSL `bash.exe` on Windows does not change this because detection checks the
  nanopi host's platform. Run nanopi itself inside WSL or a Linux container/VM
  to get containment on a Windows machine.
- **Environment credentials are inherited.** Apart from overriding `HOME`,
  sandboxed commands receive the caller's environment variables, so API keys
  and tokens in environment variables remain readable inside the sandbox.

`/sandbox on` refuses to enable when no launcher is found. If a configured
launcher is missing at session start, interactive sessions warn and run `bash`
locally without containment, while unattended sessions (`print`, `json`, `rpc`)
fail closed so commands cannot silently run without containment. An SSH
workspace disables the local sandbox backend for that session and leaves saved
settings untouched.

## Reporting a Vulnerability

If you believe you found a security vulnerability in nanopi or another package in
this repository, please report it privately by opening a private report through
GitHub Security Advisories for this repository.

Please include:

- A description of the issue and its impact
- Steps to reproduce, proof of concept, or relevant logs
- Affected package, version, commit, or configuration
- Any known mitigations

Do not open a public issue for security-sensitive reports.  We will review
reports and coordinate disclosure as appropriate.

## Scope

Security issues in the distributed packages, command-line tools, APIs, and
repository code are in scope.

## Out Of Scope

- Local code execution by the agent itself, or treating `/sandbox` as a sandbox for the whole nanopi process (the nanopi process is not sandboxed by `/sandbox`)
- Behavior of nanopi extensions or skills installed by the user
- Risks from working in untrusted repositories
- Risks from installing untrusted extensions, skills, packages, or tools
- Isuses caused by non trustworthy MITM proxies
- Public internet exposure of a nanopi installation
- Prompt injection attacks
- Exposed secrets that are third-party/user-controlled credentials
- Reports requiring the ability to create, modify, delete, or replace files,
  directories, symlinks, environment variables, shell configuration, or other
  user-controlled local state on the target machine. This includes `~/.nanopi`,
  `~/.nanopi/agent/models.json`, workspace files, `AGENTS.md`, skills, extensions,
  extension configuration, dotfiles, and files synchronized through NFS, roaming
  profiles, or dotfile managers, unless the report shows how nanopi itself grants
  that access.
- Issues caused by intentionally weakened user configuration.
- Resource/DOS claims that require trusted local input/config against the nanopi coding agent.
- Reports about malicious model output.
- User-approved or user-initiated local actions presented as vulnerabilities.

## Notes for Reporters

The most useful reports show a current, reproducible security boundary bypass
with demonstrated impact.  Reports that only show expected local-agent behavior,
prompt injection, or a malicious trusted extension/skill are not security
vulnerabilities under this model.

For example, a report showing that malicious contents written to a trusted nanopi
configuration file cause nanopi to execute commands, load attacker-controlled tools,
send credentials to an attacker-controlled endpoint, or otherwise change behavior
is out of scope.

When possible, include the exact affected path, package version or commit SHA,
configuration, and a proof of concept against the latest release or latest
`main`.  For dependency reports, include evidence that the shipped dependency is
affected and that the issue is reachable through nanopi.
