# Agent Note: Editor inline completion, with GitHub Copilot first and any OAuth login behind it

Status: implemented

[OpenAI and Devin OAuth inline completion](2026-12-19-openai-devin-inline-completion.md)
adds explicit chat-model sources for Visual Studio and VS Code. The `auto`
selection below still requires a dedicated completion endpoint.

[VS Code approval snapshots and workspace lifetimes](../bug-fix/2026-12-16-vsc-approval-and-lifecycle.md)
records the offline and cancellation behavior.

Ref #1105

## Problem

The VS Code shell (#1105, PR #1113) only opens the webui in a webview panel. The
editor itself had no completion: `plugins/vsc` registered one command and no
`registerInlineCompletionItemProvider`, and nothing in nanopi could answer
"what belongs between this prefix and this suffix".

Two different gaps sit behind that:

- **Prompt side.** Inline completion is a fill-in-the-middle request: `prefix` +
`suffix` in, the middle text out. nanopi's model layer is a chat layer: every
API in `packages/ai` takes a transcript and streams `delta.content`, and there
is no "generate between two strings" operation at all.
- **Credential side.** The interesting source is GitHub Copilot, whose account
credential is a GitHub.com user token, not an API key. nanopi already knows how
to obtain one (`nanopi cloud --provider github-copilot`), but that path lives
in `cloud/` and was not reusable.

## Decision

Inline completion is one endpoint on the existing webui server,
`POST /completions` (`packages/coding-agent/src/modes/webui/webui-server.ts`),
backed by `completeInline` in `packages/coding-agent/src/inline-completion/index.ts`
(issue #1128: the module is a directory, `src/inline-completion/`, with its own
README; `index.ts` is the barrel the component stub mirrors).
The extension does not talk to any provider: it already spawns `nanopi webui`,
so the child is the natural place for credentials, model choice and prompt
policy.

The source is `completion.model` in settings:

- `"auto"` (the default): the first OAuth sign-in that can answer. GitHub
  Copilot is tried first: GitHub user token → `POST
  https://api.github.com/copilot_internal/v2/token` → `POST
  https://copilot-proxy.githubusercontent.com/v1/engines/gpt-4o-copilot/completions`
  with `{ prompt, suffix, max_tokens, temperature, stream: true }`; the text
  arrives as SSE `choices[0].text` chunks. Engine id and proxy base are what
  the Copilot Language Server (the extension's own `dist/main.js`) uses: the
  host in a Copilot token's `proxy-ep` claim is a different, older host, and
  `api.githubcopilot.com/completions` is a 404.
  When no GitHub token resolves, every provider whose stored `auth.json`
  credential is `type: "oauth"` is tried in turn (Anthropic, DeepSeek account,
  Kimi Code, Kiro, xAI, Meta, Antigravity, Devin, ChatGPT, OpenRouter), the
  session's own provider first. Each provider is asked the way it actually
  answers — `PROVIDER_COMPLETIONS` in `src/inline-completion/providers.ts` holds the two that
  serve a completion endpoint of their own:

  - `deepseek` (account sign-in): `POST
    https://api.deepseek.com/beta/completions` with `{ model, prompt, suffix,
    max_tokens, temperature, stream }`, the same OpenAI-shaped completions body
    Copilot's engine takes. The account login's `x-dsh-auth-token` is the
    credential: the FIM route is the same account grant as the chat endpoint, so
    the adapter must not swap it for a bearer key (a fake token on the route
    answers 401 `invalid dsh token`, not 404). Only the two models the FIM docs
    list (`deepseek-flash`, `deepseek-v4-pro`) are accepted, so a chat model id
    falls to `deepseek-flash`.
  - `kiro`: `POST {host}/generatecompletions`, the host taken from the resolved
    auth's `baseUrl`: Kiro's OAuth `toAuth` turns the `region` stored on the
    credential into `https://q.{region}.amazonaws.com/generateAssistantResponse`,
    because the catalog lists only the us-east-1 base URL
    (`packages/ai/src/providers/kiro.ts`) while the token is issued per region
    (`KIRO_REGION`, `regionEndpoints` in `packages/ai/src/auth/oauth/kiro.ts`).
    An api-key sign-in has no region and keeps the model's base URL. The body is
    `{ fileContext: { leftFileContent, rightFileContent, filename,
    programmingLanguage: { languageName } }, maxResults: 1, predictionTypes:
    ["COMPLETIONS"] }`. Kiro's sign-in is issued for the `codewhisperer:completions`
    scope; `/generatecompletions` on `q.{region}.amazonaws.com`,
    `q.eu-central-1.amazonaws.com` and `codewhisperer.us-east-1.amazonaws.com`
    answers the same `403 The bearer token included in the request is invalid`
    for a bad token, which is how the route was confirmed (the path and the
    request/response shape are the `GenerateCompletions` operation of the
    `@amzn/codewhisperer-runtime` client the Amazon Q language server bundles).
    The response is `{ completions: [{ content }] }` or `{ predictions: [{
    completion: { content } }] }`. CodeWhisperer wants a file name and one of its
    own language names, so `CompletionRequest` carries `filename` and `language`
    (workspace-relative path and VS Code language id from the extension) and the
    adapter maps `typescriptreact` → `typescript` and friends. An editor
    without a language id (Visual Studio) sends only the path; the shared
    `languages.json` table derives `language` from the extension.

  The providers with no fill-in-the-middle endpoint — no route at all, or a legacy
  one that takes no `suffix` (Anthropic, OpenRouter, Kimi Code, xAI, Meta,
  Antigravity, Devin, ChatGPT) — are skipped: `auto` never asks them.
  An earlier revision sent each of them one chat turn — a system prompt saying
  "reply with only the code at the cursor, no fence, no explanation", the user
  turn carrying `<prefix>…</prefix>\n<suffix>…</suffix>`, the text blocks of
  the reply trimmed (markdown fence stripped, suffix-repeat dropped) into a
  suggestion, against the cheapest chat model the provider listed. That fallback
  was removed after #1105 pushed back on it: a chat turn per pause in typing is
  a second of latency on every keystroke, and its output is only insertable
  because of prose/fence trimming. A provider without an endpoint is not a
  source at all; when only such providers are signed in, `auto` fails with
  `No OAuth sign-in with a completion endpoint for inline completion (signed in:
  …)` instead of guessing. API-key providers are deliberately left out of `auto`
  too: the issue asked for OAuth sign-ins first, and an API key in `auth.json`
  is not a subscription the user expects a per-keystroke completion to spend.
- `"github-copilot"`: Copilot only; without a GitHub sign-in it fails with the
  `No GitHub sign-in…` message rather than falling through to another source.
- `<provider>/<modelId>`: a FIM model through the model runtime, so any
  configured provider and any OAuth login works. The request is `POST
  {baseUrl}/completions` with the same body; `completion.baseUrl` overrides the
  chat base URL when the FIM endpoint lives elsewhere — DeepSeek's is
  `https://api.deepseek.com/beta`, Mistral's `/v1/fim/completions`,
  SiliconFlow's is its chat route with top-level `prefix`/`suffix` instead. A
  provider with its own adapter (`deepseek`, `kiro`) takes that adapter here
  too, so `deepseek/deepseek-v4-pro` without `completion.baseUrl` still lands on
  the FIM route.

`completion.baseUrl` is documented as a base but users write it both ways
(`…/beta` and `…/beta/completions`), so the join lives in one helper,
`completionsEndpoint`: a value already ending in `/completions` is the endpoint.
The DeepSeek adapter and the generic branch both call it; an adapter that
appended `/completions` unconditionally posted a configured full endpoint to
`…/completions/completions` (404) while the generic branch worked.

`max_tokens` is `completion.maxTokens` (`request.maxTokens` from the POST body
when the extension sends one), falling back to the 256 default. The default is
only a fallback, not a ceiling: the setting's schema range is
`0..MAX_SAFE_INTEGER`, so clamping to the default would turn a value the schema
accepts into a silent 256.

The GitHub user token for the Copilot path comes from the existing cloud
credential order: `gh auth token`, a stored `github-copilot` OAuth credential,
then `COPILOT_GITHUB_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN`, then `.netrc`.
`cloud/github-auth.ts` exposes that list as `githubTokenReaders(signal,
{ deviceSignIn })`. Inline completion reads the candidates without prompting.
The cloud flow can prompt for device sign-in. A token exchange returning
401 or 403 advances to the next distinct candidate when the exchange gives no
rate-limit signal. Network errors and reported rate limits propagate from the
current exchange. See [GitHub's rate-limit
responses](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit).
The Copilot session token is
cached by the GitHub token until a minute before `expires_at`. Inline completion
reuses the last accepted GitHub token for a minute and caches a missing login
for ten seconds, avoiding a subprocess and rejected exchanges on each keystroke.

The extension (`plugins/vsc`) shares the one `nanopi webui` child per workspace
between the panel and completion: `src/workspace-servers.ts` is a refcounted
registry (owners: `panel:<n>` per panel and `completion`; the child stops when
the last owner releases). The panel's owner id identifies that panel rather than
a shared `"panel"` constant, so a panel closed during the cold start releases
its own id and cannot empty the owner set of a panel reopened in the same
folder — see
[the webui shell note](2026-12-15-vscode-webui-shell.md). The completion
provider claims an owner only on its first request and
keeps it until the extension deactivates or its workspace folder is removed,
so a window whose editor is never completed in spawns nothing. An idle timer was
considered and dropped: it turned the first completion after the quiet period
into a CLI cold start (seconds of latency on a keystroke). `nanopi.inlineCompletion`
(default true) turns the provider off; `completion.model` set to `""` disables
the server endpoint.

Failure shape: `POST /completions` always answers 200 with `{ text }`, and
`{ text: "", error }` when there is no source or the request failed. VS Code
calls a provider on every pause in typing; a non-2xx or a thrown error would
surface as a notification per keystroke. The extension logs the reason to a
"NanoPi" output channel instead. The message names the missing piece and is
chosen by the source kind, not by whether the setting is truthy (the default is
`auto`, and `getCompletionSettings()` always fills it in):

- `github-copilot`: no GitHub token resolves → `No GitHub sign-in for GitHub
  Copilot completions.`
- `auto` (the default, and what an unset `completion.model` resolves to): the
  Copilot step is skipped when it has no token, then every OAuth provider is
  tried. Nothing signed in → `No OAuth sign-in for inline completion…`; sources
  that exist but all fail → `Inline completion failed: …` with per-source
  reasons.
- `<provider>/<modelId>`: the model is not in the catalog → `Completion model
  "…" is not available`.
- `""`: `Inline completion is disabled (completion.model is empty)`.

Testing the setting for truthiness alone reported a missing model to everyone on
the default path, hiding the actionable message.

Prompt trimming runs twice from the same numbers: the extension caps the
document around the cursor (6000 prefix / 1500 suffix chars) and the server
caps again. Suggestions also drop a trailing repeat of the line after the
cursor — a model that finishes the current statement then repeats the suffix's
first line would otherwise duplicate it on accept.

## Alternatives considered

- **Add a FIM `ModelType`/API to `packages/ai` first.** The "correct" home
  for a non-chat operation, and the place the image/classifier unification
  puts it. Rejected for this round: it is a model-type change in the catalog
  generator, the provider composer and `Models`, and the only consumer today is
  an editor that needs one function. `completeInline` is that function; if a
  second consumer appears (TUI ghost text, a `nanopi complete` CLI), that is
  when the FIM API is lifted into `packages/ai`. Note that `models.json` works
  today for the FIM path because the request only needs a base URL and auth,
  which the runtime already resolves.
- **Adapt the chat provider to answer with a prompt.** Neither DeepSeek's
  `/beta/completions` nor Copilot's engine route takes a chat body, and a chat
  prompt cannot send the suffix as such. It also puts a conversation through the
  model's chat template and costs a per-keystroke chat turn. This was built for
  the OAuth providers with no FIM endpoint and then removed again (#1105): the
  latency and the post-processing (prose, markdown fences, repeated context) are
  not a suggestion, they are a slow guess. Such a provider is now skipped.
- **Ask the provider catalog for a FIM model instead of a chat model.** The
  catalog has no "supports FIM" flag: `mistralai/codestral` and
  `qwen3-coder` are ordinary chat entries. Picking by id or by price from the
  OAuth provider's own list would send a FIM-shaped body to a chat-only
  endpoint (404 or 400). Rejected; `completion.model:
  "<provider>/<modelId>"` stays the way to name a real FIM endpoint.
- **Restore a local `github-copilot` chat provider for this.** `nanopi cloud`
  deliberately owns that provider id (`.agents/notes/implemented/simplification/2026-12-14-copilot-cloud-only.md`).
  Completion needs a FIM engine, not a chat model, so this is not a reason to
  restore the provider — `github-copilot` here is a completion source only, not
  a catalog entry, and `providers/all.ts` still does not list it.
- **Let the extension call the provider directly.** The extension host's Node
  is older than the repo's `>=24` floor, and it would need its own credential
  store — a second place that reads `auth.json`, `.netrc`, and `gh`. Rejected:
  the child process already has all three.
- **Ask Copilot via the copilot-language-server binary.** The official LSP
  process (the one copilot.vim vendors) is 7 MB plus tree-sitter wasm and keeps
  its own sign-in state. It would replace one POST with a whole second process
  and a config surface for model choice. Rejected.

- **Probe whether the other OAuth providers have a completion route.** Each of the
  eight is checked against its SDK source and docs, not only a live probe: a fake
  token's 401 says a route exists, and does not say it takes `suffix`. None of them
  has a request shape that serves a fill-in-the-middle completion.

  - **Anthropic.** `/v1/complete` exists: it is the legacy Text Completions API,
    and "every path answers 401 before routing" was an artifact of probing with
    a fake key. Without credentials `/v1/complete` answers 404 while
    `/v1/messages` answers 401, so the route is resolved before auth runs. The
    blocker is the request and the retirement: `CompletionCreateParamsBase` in
    `@anthropic-ai/sdk` 0.137.0 has `prompt`, `max_tokens_to_sample`,
    `stop_sequences`, `temperature` and no `suffix`, so it cannot carry the text
    after the cursor; the SDK marked the API legacy in 0.14.1, deprecated it in
    0.132.0 and deleted `src/resources/completions.ts` in 1.0.0 (API version
    2026-10-21).
  - **OpenRouter.** The route exists: `POST /api/v1/completions` answers 401 with
    a fake bearer where `/api/v1/zzz` answers 404, and OpenRouter's own
    router-metadata page lists it as "legacy text completions". What it lacks is
    `suffix`: the published `openapi.json` (145 paths) has only
    `/chat/completions` and `/presets/{slug}/chat/completions`, the documented
    request schema has `prompt?: string` and no `suffix`, and none of the 469
    models in `GET /api/v1/models` lists `suffix` in `supported_parameters`
    (Codestral 2508 advertises the endpoint and does not list it either). The
    generic `<provider>/<modelId>` branch can already try it with
    `completion.baseUrl: "https://openrouter.ai/api/v1"`; it stays out of `auto`
    until someone with a key confirms `suffix` is forwarded.
  - **Kimi Code.** The coding host is the one that lacks the route:
    `/coding/v1/completions` and `/coding/v1/fim/completions` both 404 where
    `/coding/v1/messages` 401s, and `MoonshotAI/kimi-code` has no completion or
    FIM code. The open-platform host `api.moonshot.cn` does have
    `/v1/completions` (401, not the 404 an unknown path gets), but a Kimi Code
    OAuth token is issued for `api.kimi.com/coding`, not for that host;
    Moonshot's documented continuation is Partial Mode (`{"role": "assistant",
    "content": prefix, "partial": true}`), an assistant prefill inside a chat
    request, not a FIM endpoint.
  - **Meta.** The host still does not answer from this network (connection
    reset), but the docs settle it: Meta's API is an OpenAI-compatible Responses
    endpoint (`POST https://api.meta.ai/v1/responses`), and `model/complete` in
    `@muse-code/sdk` is an in-session command, not an HTTP route.
  - **xAI.** `api.x.ai` still times out here; the SDK settles it instead. The
    npm `xai-sdk` is an empty placeholder (24-byte `dist/index.js`), so the real
    client is the Python `xai-sdk` 1.21.0: its generated `sample.proto` has
    `SampleTextRequest` (`prompt`, `model`, `max_tokens`, `stop`, `temperature`,
    no `suffix`) and `SampleTextResponse` (`choices[].text`), and the client
    exposes only chat, batch, collections, files, image, models, tokenize and
    video. A sampling endpoint with no `suffix` is not a fill-in-the-middle
    endpoint.
  - **ChatGPT.** The OAuth credential goes to `chatgpt.com/backend-api` (the
    Codex Responses backend, `packages/ai/src/providers/openai-codex.ts`), which
    has no completion route. OpenAI's public `/v1/completions` does have
    `suffix` in `openai@7.74.1`'s `resources/completions.d.ts`, but the field's
    own doc comment says it is "only supported for `gpt-3.5-turbo-instruct`", a
    model that is not in the ChatGPT subscription catalog and is not reachable
    with an OAuth token.
  - **Antigravity.** Unchanged, with more negative evidence: the actions exist
    (`v1internal:completeCode` and `v1internal:generateCode` answer 401 for a
    fake token where `v1internal:zzzNope` is a 404), the request shape is still
    nowhere — `@google/gemini-cli-core` 0.73.0's `code_assist` speaks only
    `v1internal:generateContent`, and the public antigravity repositories (CLI,
    SDK, Antigravity Manager, CLIProxyAPI, antigravity-proxy) contain no
    prediction or completion call.
  - **Devin.** nanopi's adapter (`packages/ai/src/devin/endpoint.ts`) speaks three
    Connect RPCs on `server.codeium.com` — `ApiServerService/GetChatMessage`,
    `GetCliModelConfigs` and `GetUserStatus` — and none of them is a completion
    route. The host does route `ApiServerService/GetCompletions` and
    `GetChatCompletions`: a malformed proto body answers 400 `unmarshal message:
    unmarshal into *api_server_pb.GetCompletionsRequest` where `…/ZzzNope` is
    404. What is missing is the request, as with Antigravity. The Codeium/Windsurf
    extension's `GetCompletions` is a different service
    (`exa.language_server_pb.LanguageServerService`, taking a `Document` with
    `text` and `cursor_offset` plus `EditorOptions`), and that service answers
    404 on `server.codeium.com` — it is the local language server's RPC, not a
    host route the OAuth token can reach.

  Adding an unverified route to an adapter would ship a request nobody has seen
  answer, so those providers have no adapter and `auto` skips them rather than
  falling back to a chat turn.

## Consequences

- `completion.model` default is `auto`: GitHub Copilot first (the issue's
  "包含 github copilot 的补全"), then every OAuth sign-in that has a completion
  adapter (DeepSeek FIM, Kiro/CodeWhisperer). A machine with neither a GitHub
  sign-in nor such a credential gets `{ text: "", error: "No OAuth sign-in for
  inline completion…" }` and an empty suggestion; a machine signed in only to
  providers without a completion endpoint gets the same empty suggestion with
  `No OAuth sign-in with a completion endpoint … (signed in: …)`. An explicit
  `deepseek/deepseek-v4-pro` with `completion.baseUrl:
  "https://api.deepseek.com/beta"` is still the way to name a FIM endpoint.
  Each `auto` source sends one HTTP request to an endpoint that takes the
  prefix and suffix. The Web UI passes `session.model?.provider` as
  `preferredProvider` so the current session's provider is tried first among
  the dedicated OAuth adapters.
- The extension now activates on `onStartupFinished` (it used to activate only
  on the `Open Web UI` command) so the inline provider is registered without
  opening the panel. Once a completion has been served, the workspace's CLI
  child stays alive until deactivation: closing the panel no longer stops it on
  its own.
- Settings schema, defaults and `SettingsManager.getCompletionSettings()` gain
  a `completion` block, so `schemas/settings.schema.json` is regenerated.
- Not covered: `completion.model` is not in the webui settings page; editing
  `settings.json` is the only way to change it today. The endpoint has no
  cache and no debounce of its own — VS Code debounces the provider call and
  cancels the previous one through `AbortSignal`; the Copilot token cache is
  the only state.
- Verification: `packages/coding-agent/test/inline-completion.test.ts` (the
  Copilot token exchange and FIM POST body, the runtime-authenticated FIM path,
  prompt/suggestion trimming, SSE parsing, the session's own provider first,
  API-key providers being skipped, and — `per-provider OAuth completion
  adapters` — DeepSeek's account token against `/beta/completions`, Kiro's
  CodeWhisperer body and host, the language-id mapping, both CodeWhisperer
  response shapes, a provider without an endpoint being skipped (alone, and in
  favour of the next provider), an explicit `deepseek/<model>` going through
  the adapter, and an adapter failure falling to the next OAuth provider),
  `packages/coding-agent/test/webui-completions.test.ts` (the `/completions`
  route against a local FIM server: text, error shape, 401, and a `kiro`
  provider configured in `models.json` taking the CodeWhisperer body with
  `filename`/`language` forwarded),
  `packages/coding-agent/test/inline-completion-languages.test.ts` (the shared
  `languages.json` table does not drift from pi-lsp-mini's `LANGUAGE_IDS`),
  `plugins/vsc/test/completion.test.ts` (prefix/suffix caps, bearer token,
  failure shape, abort, and the file name/language being forwarded), `plugins/vsc/test/workspace-servers.test.ts` (shared
  child, last owner stops it, failed start not cached, stopAll, a stale panel
  release leaving a reopened panel's child alone).

The "no GitHub sign-in" cases in `inline-completion.test.ts` have to hold on a
machine that is signed in: the file mocks `gh` to fail, stubs `NETRC` to a
missing path and mocks the stored-credential read, so only the env vars each
case clears can supply a token. Without that isolation a developer with
`gh auth login` gets a token, the token exchange runs against the mocked fetch
and the case fails with an unrelated `reading 'ok'` error.
