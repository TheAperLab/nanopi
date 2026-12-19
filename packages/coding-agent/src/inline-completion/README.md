# Editor inline completion

Given the text before and after a cursor, return the text that belongs between
them. The server uses a fill-in-the-middle endpoint or an explicitly selected
chat model.

Visual Studio and VS Code both send the document around the cursor to
`src/modes/webui/editor-plugin.ts`. The default `POST /completions` reads
`completion.model` from NanoPi settings. Selecting a provider in either
editor sends `POST /completions/{provider}`, where `provider` is `devin`,
`openai`, or `github-copilot`. The server selects the model, resolves the
credential, and returns the insertion text.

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
`listCredentials`, `getAvailableSnapshot`, `getModels`, `completeSimple`), the `completion`
settings block, an optional `fetch`, and `preferredProvider` — the session's own
model provider, so the account the user picked for chat completes first.

## Sources

`completion.model` in `settings.json` picks the source:

| Value | What is asked |
| --- | --- |
| `auto` (default) | GitHub Copilot first, then every OAuth sign-in that has an adapter of its own, the session's provider first |
| `github-copilot` | Copilot's fill-in-the-middle engine only |
| `openai` or `openai/<modelId>` | sign in with ChatGPT and generate insertion text through OpenAI Responses |
| `devin` or `devin/<modelId>` | sign in with Devin and generate insertion text through Devin Connect |
| `<provider>/<modelId>` | that model through its provider adapter, or `POST {baseUrl}/completions` |
| `""` | disabled |

`auto` only asks providers that serve a completion endpoint. Providers with
nothing but a chat endpoint (Anthropic, OpenRouter, Kimi Code, xAI, Meta,
Devin, ChatGPT) are skipped rather than asked one chat turn per
keystroke; API-key providers are left out of `auto` too. The per-provider
evidence and the rejected chat-turn fallback are in
[the inline completion note](../../../../.agents/notes/implemented/feature/2026-12-15-inline-completion.md).

For OpenAI or Devin, sign in from the extension's model settings or run
`nanopi auth login --provider openai` or `nanopi auth login --provider devin`.
Select the provider in the editor or set `completion.model` to `openai` or
`devin` in `.nanopi/settings.json`. The short names prefer a lightweight model
available to the signed-in account. Append `/modelId` in NanoPi settings to
select an available model. A qualified name with `completion.baseUrl` selects
a custom FIM endpoint. Chat
completion uses the account's model quota on each request, including while
typing, and OpenAI receives the token budget in the prompt.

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
| `source.ts` | the FIM POST transport, `openAiFimSource`, `authHeaders`, `completionsEndpoint` |
| `copilot.ts` | the GitHub token → Copilot token exchange and its caches |
| `providers.ts` | FIM adapters, OpenAI and Devin OAuth model selection and insertion prompt |
| `parse.ts` | SSE / JSON and CodeWhisperer answer parsing |
| `index-disabled.ts` | the stub a build without the component links |

Prompt trimming runs twice from the same numbers: the extension caps the
document around the cursor and the server caps again. Suggestions drop a
trailing repeat of the line after the cursor, which a model that finishes the
statement then repeats would otherwise duplicate on accept.

## Build component

`inline-completion` ships in the `plugin` flavor, which the npm CLI uses by
default. Standalone `full`, `base`, and `minimal` omit it.
`scripts/build-components.mjs` aliases `index.ts` to `index-disabled.ts` at
resolve time to exclude the completion source and its GitHub credential readers.
`index-disabled.ts` keeps the barrel's export names and signatures; two checks
hold it in step — `validateComponentStubExports` compares export names at build
time, and `packages/coding-agent/test/component-stub-types.test.ts` compares
signatures under `pnpm run check`. A WebUI build without the editor integration
returns HTTP 404 for `POST /completions`.

## Testing

- `packages/coding-agent/test/inline-completion.test.ts` — source selection,
  the Copilot token exchange and FIM body, the DeepSeek and Kiro adapters,
  prompt and suggestion trimming, SSE parsing.
- `packages/coding-agent/test/webui-completions.test.ts` — the `/completions`
  route with FIM, Kiro, OpenAI Responses, and Devin Connect fixtures.
- `plugins/vsc/test/completion.test.ts` — the extension side: caps, bearer
  token, abort, forwarded filename/language.
