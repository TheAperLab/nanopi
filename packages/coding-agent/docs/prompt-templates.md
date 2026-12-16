# Prompt Templates

Prompt templates turn Markdown files into reusable `/` commands. Use one when you want to reuse the same prompt without adding executable behavior or a larger set of supporting instructions.

A template can accept arguments and appear in command completion. nanopi can load templates from personal configuration, project configuration, an explicit path, or a nanopi package. Project configuration loads only after project trust is granted.

## Create a template

Create `~/.nanopi/agent/prompts/review-staged.md`:

```markdown
---
description: Review staged git changes
argument-hint: "[focus]"
---
Review the staged changes. Focus on ${1:-correctness, security, and error handling}.
```

The filename becomes the command name, so this template is available as `/review-staged`. Use a name that is not already a built-in command: built-ins take precedence over templates, so a `review.md` template would be shadowed by nanopi's built-in `/review`. The `description` appears in command completion. If it is omitted, nanopi uses the first non-empty line.

`argument-hint` is optional. Use `<angle brackets>` for required arguments and `[square brackets]` for optional arguments.

Restart nanopi after adding or changing a template.

<a id="invoke-a-template"></a>

## Use a template

Type the template command in the editor:

```text
/review-staged
/review-staged concurrency
```

nanopi expands the template before the resulting text enters the agent. Modules receive the raw input first through the `input` event unless a module command with the same name handles it.

Templates support these substitutions:

| Syntax | Result |
|---|---|
| `$1`, `$2`, … | One positional argument |
| `$@` or `$ARGUMENTS` | All arguments joined with spaces |
| `${1:-default}` | First argument, or a default value |
| `${@:-default}` | All arguments, or a default value |
| `${@:N}` | Arguments starting at position `N` |
| `${@:N:L}` | `L` arguments starting at position `N` |

Arguments follow shell-like quoting, so `/review-staged "API compatibility"` supplies one argument containing a space.

<a id="choose-where-it-loads"></a>

## Add it to nanopi

Place the template in your user or project prompt directory. Conventional prompt directories load direct `.md` children only.

Settings can select nested Markdown files. See [Settings](settings.md#resources) for these options.

Project templates become commands in the editor after trust is granted. Review their content before trusting an unfamiliar project. See [Security](security.md#understand-project-trust).
