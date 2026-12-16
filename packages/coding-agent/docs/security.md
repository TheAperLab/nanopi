# Run nanopi safely

Treat model-generated commands and code as untrusted. nanopi can read, change, and execute files with the permissions of the account that started it, and it does not ask for approval before every tool call. Extensions, package installers, language servers, and other child processes run with those same permissions unless an operating-system or virtualization boundary restricts them.

Files, comments, instructions, command output, and model responses can steer the model through prompt injection. Project trust controls which project resources load at startup, but it does not make that content or the resulting actions safe.

Safety comes from limiting the files, credentials, processes, and network services nanopi can access and affect if a generated action is wrong or hostile. Watching the transcript, using project trust, and reviewing changes do not create a security boundary.

## Choose how to run nanopi

Different ways of running nanopi place different limits on what generated commands can access:

| How nanopi runs | What remains protected |
|---|---|
| Directly, with the permissions of its operating-system user | Anything that user cannot access. A dedicated user account can narrow those permissions, but nanopi still shares the operating system and network with other users. |
| Entirely inside a container, virtual machine, or sandbox | Host files and processes that you do not expose to the environment. Credentials and network services remain accessible if you make them available inside it. This is usually the strongest practical option. |
| Outside the isolated environment, with only its built-in tools running inside | Host resources are protected from actions performed through those tools. nanopi itself and anything else in-process remain outside the boundary, so this is a narrower form of isolation. |

The working folder controls resource discovery and the default location for tools, but it does not prevent commands from accessing other paths available to the nanopi process.

Whichever option you choose, only provide the files and services required for the task. Keep credentials outside the environment where possible, or use narrowly scoped, short-lived credentials. Restrict network access when commands do not need it.

For setup instructions and the limitations of each isolation method, see [Run nanopi in an isolated environment](containerization.md).

<a id="project-trust"></a>

## Understand project trust

Project trust controls whether nanopi loads most settings and resources supplied by a working folder. It prevents a folder from silently changing settings or resources before you approve it. Modules are compiled in, so a project cannot add executable code without a rebuild.

Project trust is not a complete startup boundary. nanopi reads the project `sessionDir` setting while selecting or creating a session, before it resolves project trust. Declining trust prevents the remaining project settings and protected resources from loading, but it cannot undo that initial session-directory lookup.

Project trust does not limit what tool calls can access or affect. After nanopi starts, enabled tools still use the operating-system permissions of the nanopi process. Instructions and other content in the folder can also influence the model.

### Resources protected by project trust

nanopi requires a project-trust decision when it finds any of these resources from the current working directory:

- `.nanopi/settings.json`
- `.nanopi/skills` or `.nanopi/prompts`
- `.nanopi/SYSTEM.md` or `.nanopi/APPEND_SYSTEM.md`
- `.agents/skills` or `.agents/prompts` in the current directory or an ancestor directory (the user's own `~/.agents` is not a project resource)

A bare `.nanopi` directory does not require project trust.

Granting project trust allows nanopi to load:

- project settings
- skills and prompt templates under `.agents`, and system-prompt files under `.nanopi`

Declining project trust skips those protected resources, except for the initial `sessionDir` lookup described above.

Context files such as `AGENTS.override.md`, `AGENTS.md`, and `CLAUDE.md` load regardless of project trust unless you disable context loading. Treat instructions in a folder as untrusted input even when you decline project trust.

### How nanopi chooses a trust decision

A command-line `--approve` or `--no-approve` override applies first. When protected resources exist and there is no command-line override:

1. User-level and command-line modules can handle the `project_trust` event. The first handler that returns yes or no owns the decision.
2. If no handler decides, nanopi looks for a saved decision for the current directory or one of its parents. The closest decision applies.
3. If no saved decision applies, nanopi follows the global `defaultProjectTrust` setting, whose default is `"ask"`.

Saved decisions use canonical directory paths and live in:

```text
~/.nanopi/agent/trust.json
```

Use `/trust` to save a decision for future nanopi processes.

### Project trust without an interactive prompt

Print, JSON, and RPC modes cannot show the built-in trust prompt. If no command-line override, module handler, or saved decision applies:

- `defaultProjectTrust: "always"` loads protected project resources.
- `defaultProjectTrust: "ask"` or `"never"` skips them.

Use `--approve` or `--no-approve` when an automated run needs an explicit one-time decision.

## Reduce impact and improve recovery

These practices do not replace isolation, but they reduce exposure or make recovery easier:

- Give nanopi access only to files and services required for the task.
- Use snapshots, backups, or version control before substantial changes.
- Review code you compile in. Modules execute inside the nanopi process.
- Prefer narrowly scoped, short-lived credentials.
- Review diffs and generated output before applying results to another system.
- Review sessions before exporting or sharing them. They can contain prompts, tool arguments, command output, file contents, and credentials exposed during the conversation.
- Reach the browser UI through an encrypted tunnel instead of binding the webui daemon to a public interface. The launch token is the only check on it and it cannot be scoped; `--token-ttl` can bound its lifetime. See [Reach the webui from another device](webui-remote.md).

## Report a security issue

Follow the repository [Security Policy](https://github.com/NekoSekaiMoe/nanopi/blob/main/SECURITY.md). Do not open a public issue for a security-sensitive report.

Expected local-agent behavior, prompt injection from untrusted content, lack of a built-in sandbox, and behavior from compiled-in modules or skills are generally outside the security boundary unless the report demonstrates a privilege-boundary bypass or access that the local user did not already have.
