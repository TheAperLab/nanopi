# Editor inline completion

Given the text before and after a cursor, return the text that belongs between
them. Fill-in-the-middle, one HTTP request per suggestion; no chat turn.

The webui server owns the HTTP side (`POST /completions` in
`src/modes/webui/webui-server.ts`) and the VS Code extension owns the editor
side: `plugins/vsc/src/extension.ts` registers the provider, and
`plugins/vsc/src/completion.ts` assembles the request. This directory is
the policy layer in between: which sign-in answers, with which credential,
against which endpoint, and what of the answer is insertable.

## Contract

`completeInline(request, deps)` takes:

- `prefix` / `suffix`: the file around the cursor. `filename` (workspace-relative)
  and `language` (VS Code language id) are forwarded by the extension because
  CodeWhisperer wants both. `language` is optional: when the editor has no
  language id (Visual Studio), `languages.json` derives it from `filename`'s
  extension.
- `maxTokens`, `signal`.

and answers `{ text, source }`. `source` names what answered:
`github-copilot`, `kiro`, `deepseek/<model>` or `<provider>/<modelId>`.

It throws when no source is configured or every source it tried failed. Callers
serving an editor turn that into an empty suggestion: `POST /completions`
answers 200 with `{ text: "", error }` because VS Code asks on every pause in
typing and a non-2xx would surface as a notification per keystroke.

`deps` supplies the model runtime (only `getModel`, `getAuth`,
`listCredentials`, `getAvailableSnapshot`, `getModels`), the `completion`
settings block, an optional `fetch`, and `preferredProvider` — the session's own
model provider, so the account the user picked for chat completes first.

## Sources

`completion.model` in `settings.json` picks the source:

| Value | What is asked |
| --- | --- |
| `auto` (default) | GitHub Copilot first, then every OAuth sign-in that has an adapter of its own, the session's provider first |
| `github-copilot` | Copilot's fill-in-the-middle engine only |
| `<provider>/<modelId>` | that model through its provider adapter, or `POST {baseUrl}/completions` |
| `""` | disabled |

`auto` only asks providers that serve a completion endpoint. Providers with
nothing but a chat endpoint (Anthropic, OpenRouter, Kimi Code, xAI, Meta,
Antigravity, Devin, ChatGPT) are skipped rather than asked one chat turn per
keystroke; API-key providers are left out of `auto` too. The per-provider
evidence and the rejected chat-turn fallback are in
[the inline completion note](../../../../.agents/notes/implemented/feature/2026-12-15-inline-completion.md).

Two providers have an adapter (`providers.ts`):

- `deepseek` — DeepSeek's FIM API, `POST https://api.deepseek.com/beta/completions`.
  The account sign-in authenticates with `x-dsh-auth-token` and suppresses
  `Authorization`, so the adapter must not swap it for a bearer key. The route
  accepts only `deepseek-flash` and `deepseek-v4-pro`; any other chat model id
  falls to the cheapest one.
- `kiro` — CodeWhisperer's completions route, `POST {origin}/generatecompletions`
  with a `fileContext` body. The origin is the resolved auth's base URL, because
  Kiro's sign-in is regional while the catalog only lists `us-east-1`.

Copilot (`copilot.ts`) is not a catalog provider: the GitHub user token comes
from the credential order `nanopi cloud` uses (`gh auth token`, a stored Copilot
OAuth credential, the environment, `.netrc`), is exchanged for a short-lived
Copilot token, and that token asks
`{proxy}/v1/engines/gpt-4o-copilot/completions`. Both the GitHub token lookup
and the Copilot token are cached in process memory — one is a subprocess, the
other a network round trip, and an editor asks on every pause in typing.

## Adding an adapter

A provider earns an entry in `PROVIDER_COMPLETIONS` only when its endpoint has
been seen to take a suffix. Adding one is:

1. Write the adapter in `providers.ts`. It receives `{ model, auth, context,
   baseUrlOverride }` and returns a `CompletionSource`: `url`, `headers`,
   `buildBody(context)`, `parse(raw, contentType)`.
2. If the request body is the OpenAI shape (`prompt` + `suffix`, SSE
   `choices[0].text` back), build it with `openAiFimSource` instead of writing
   the body and the parsing again. Use `authHeaders(auth)` for the credential:
   it honors a `null` header value as "suppress this default", which is how an
   account login keeps a placeholder bearer key off the wire.
3. Add a case to `packages/coding-agent/test/inline-completion.test.ts` for the
   request body and the answer, and to `webui-completions.test.ts` if the route
   forwards extra fields.

`src/core/model-runtime.ts` and the provider catalog are not involved: an
adapter is a request shape, not a chat API.

## Layout

| File | What it holds |
| --- | --- |
| `index.ts` | `completeInline`, source selection for `auto`, the barrel the component stub mirrors |
| `types.ts` | `CompletionRequest` / `CompletionResult` / `CompletionDeps` / `CompletionSource` |
| `prompt.ts` | `trimPrompt` (6000 prefix / 1500 suffix chars) and `trimSuggestion` |
| `languages.json` | shared file extension to language id table, for editors that only send a path; mirrors pi-lsp-mini's `LANGUAGE_IDS` (drift test in `test/inline-completion-languages.test.ts`) |
| `source.ts` | the one POST every source shares, `openAiFimSource`, `authHeaders`, `completionsEndpoint` |
| `copilot.ts` | the GitHub token → Copilot token exchange and its caches |
| `providers.ts` | the per-provider adapters |
| `parse.ts` | SSE / JSON and CodeWhisperer answer parsing |
| `index-disabled.ts` | the stub a build without the component links |

Prompt trimming runs twice from the same numbers: the extension caps the
document around the cursor and the server caps again. Suggestions drop a
trailing repeat of the line after the cursor, which a model that finishes the
statement then repeats would otherwise duplicate on accept.

## Build component

`inline-completion` is a `full`-flavor component: `base` and `minimal` turn it
off (`buildconfig.json`), and `scripts/build-components.mjs` aliases
`index.ts` to `index-disabled.ts` at resolve time, so the completion source and
the GitHub credential readers it pulls in stay out of those bundles.
`index-disabled.ts` keeps the barrel's export names and signatures; two checks
hold it in step — `validateComponentStubExports` compares export names at build
time, and `packages/coding-agent/test/component-stub-types.test.ts` compares
signatures under `pnpm run check`. A trimmed build answers
`POST /completions` with "inline completion is not included in this build".

## Testing

- `packages/coding-agent/test/inline-completion.test.ts` — source selection,
  the Copilot token exchange and FIM body, the DeepSeek and Kiro adapters,
  prompt and suggestion trimming, SSE parsing.
- `packages/coding-agent/test/webui-completions.test.ts` — the `/completions`
  route against a local FIM server: text, error shape, 401, `kiro` body.
- `plugins/vsc/test/completion.test.ts` — the extension side: caps, bearer
  token, abort, forwarded filename/language.
