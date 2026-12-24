# AI Look up (`POST /wizard/v1/lookup/stream`)

Stateless, fast-model explanation of a selected word, phrase, sentence or paragraph inside one chat message. Powers **Ask AI** (named Look up before wizard-ux#3157) in the
Chats text-selection menu (wizard-ux `web/core/lookup-pop.js`). A core WizardOS feature (issue 885): it depends on no
optional app's helper; apps that want Look up (Wisdom) use this endpoint.

Request (owner session, same-origin JSON): `{text, before?, after?, frame?, agent?, session?}`
- `text` ≤1200 chars / 200 words (about a paragraph; wizard-ux issue 2991: a word gets its meaning in this message,
  a sentence or passage gets what it is saying plus any unfamiliar idea, from one prompt; wizard-ux cuts a longer
  selection to its first ~1200 characters and says so); `before`/`after` ≤1600 accepted, the nearest 800 characters each side are used;
  `frame` ≤80 chars one-line thread label; `agent`/`session` let the server refuse private sources.
- Bad input: plain `400 {error:'invalid_request'}`; non-JSON `415`; >16 KB `413`; private agent / incognito /
  hidden session `403 private_thread` (checked before any route is read).

Response: `application/x-ndjson`, `{type:'delta',text}`… then exactly one `{type:'done',text,model,provider}` or
`{type:'error',status,error}`. The model reads the selection whole plus its ≤800-character context each side
(at most 2,800 characters). Deltas are provisional; `{type:'reset'}` means the route that streamed them really failed and
the next one starts over (drop the partial text). `done.text` is always one plain paragraph (≤70 words, ≤700 chars, no
markdown/links/lists): an answer that streamed in stays (issue 1027), so a format or length miss is tidied
(`server/lookup-answer.mjs`: markup and links stripped, lines joined, cut at the last full sentence), never thrown away.
Only an answer that is empty or just the term counts as unusable (one that arrives whole also needs 12
characters). `done.model` is the model that answered (for example `claude-haiku-4-5`), never a fixed literal. `done.note` is
present only when a route's shown text was dropped: one line to show under the answer (`Claude stopped part-way;
answered by ChatGPT`).

Routes (read fresh on every request, so Retry re-checks them): every running, connected `ai-connection` app in
apps.json that serves `wizard.ai-connection/2`, using the first `tier: fast` model of its `/api/connection` catalogue,
called at its box-only `POST /api/infer` (the Connection Router's stateless contract: `{model, system, messages,
max_tokens}` → SSE `delta` … `done{model}` / `error{code}`; no Hermes, thread, memory, persona or tools). The
owner's primary subscription (the main agent's provider in Hermes `GET /api/model/options`) goes first, then the other
connected subscriptions. A route that is refused, signed out, at its limit, slower than 20 s, breaks part-way, has nothing
usable to say, or names another model before showing any text is skipped and the next one is tried (30 s in all). A private (Tinfoil) primary never falls
back to a cloud subscription, and when Hermes cannot say which provider the main agent uses (error or 2 s), no route is
tried at all (`lookup_primary_unknown`).

No usable route: `503` with a plain `detail` naming what is missing, never a secret or the generic "unavailable":
`lookup_no_provider` (nothing connected, or every app signed out / without a fast model), `lookup_provider_failed`
(each connected route failed; the reasons are listed), `lookup_private_primary`, `lookup_primary_unknown`, `lookup_busy` (3 at once).
Nothing is persisted or logged. A closed client aborts the upstream call.

## Research: the wider thread and a quick web search (issue 988, on for everyone)

This is Look up's only behaviour now (`server/lookup-research.mjs`):
- The Service reads the thread's own history for the `session` the shell sends (this Service's proxy,
  `/wizard/hermes/api/sessions/<id>/messages?order=latest&limit=100&view=wizard&agent=<agent>`, 1.5 s at most; only
  what the owner sees), finds the message the text was selected in, and sends the model the thread label, the nearest
  earlier messages first (6,000 characters, 1,500 each) and up to 1,500 characters that follow, under its own fixed
  system prompt `SYSTEM_RESEARCH` (name the referent; never "the context doesn't say"; most likely meaning + what was
  checked when unsure).
- When the term looks like a name (≤6 words / 60 characters, with a capital, a digit or a hyphenated word) and its key
  word appears nowhere else in the thread or the message, one web search goes to the installed Search app
  (`provides: web-search`, `GET <its local route>/api/web?q=<term>`, 4 s at most). Only the term goes (a leading ex-/former
  dropped), never the passage or the thread. The top 4 results go to the model, which cites one as `[n]`; `done` then
  carries `source: {url, title, host}` (the cited result, else the first). A failed or empty search still answers.
- A private (Tinfoil) primary never searches (the Search app's engines are not private) and its thread context goes only
  to its own private model. Incognito, private agents and hidden threads are refused before any read, as above.

Tests: `node --test tests/lookup.node.mjs tests/lookup-research.node.mjs tests/lookup-research-parity.node.mjs`,
`npx vitest run tests/lookup-privacy.test.ts`.

## Own context: the agent's notes and earlier chats (issue 996, switch `wizard/lookup-own-context`)

Off by default (reason personal-data, DECISIONS no. 118: notes and older chats go to the owner's model only once he
turns it on in Try new features). With it on, Look up reads three sources in parallel inside the existing deadline,
like Kindle X-Ray finding a character's earlier mentions in the book (`server/lookup-own-context.mjs`):

- **The agent's notebook**: the thread's agent's `notes_dir` (else `wiki`), only where the Notes app shows it
  (`agent-notes-http.mjs` `noteSources`), through the same path gates (`stateList`/`stateText`). The term's key word is
  matched against file names, titles, headings and text; at most 3 snippets of at most 600 characters, with titles.
- **The agent's recent chats**: that agent's own `state.db` message index (read only, no shared index), owner-visible
  root threads of the last 30 days, never the current thread, never one the request may not see; at most 3 snippets
  with thread title and date.
- **The web**: the Search app, now for every name-like term, possessive and edge punctuation stripped
  (`Shaheed's` -> `Shaheed`).

Local reads are bounded to 1.5 s. One fixed prompt (`SYSTEM_OWN_CONTEXT`) asks the fast model to answer from the
source that defines the term best and end with its marker (`[N1]` note, `[T1]` earlier chat, `[1]` web result).
`done.source` gains `kind`: `{kind:'note', agent, path, title}`, `{kind:'thread', session, title, date}` or
`{kind:'web', url, title, host}`; an uncited answer that had notes or chats shows no source. A private (Tinfoil) primary
keeps everything on its private model and never searches; private agents, incognito and hidden threads are refused
before any read. Nothing is stored or logged. Switch off: the request is exactly the research request above.

## Channel emoji from a model (wizard-ux issue 1605)

`POST /wizard/v1/channel-emoji {name, agent?}` rides Wisdom's lookup broker (`WIZARD_LOOKUP_URL` + `WIZARD_LOOKUP_TOKEN`) with its own short system prompt
(`server/channel-emoji-ask.mjs`). The shell calls it in the background after New channel creates a channel whose
name has no emoji and matches no keyword (switch `wizard/channel-model-emoji`, off by default). Only the name (at
most 60 characters) is sent. The answer must be exactly one emoji (not 💬 or #️⃣): `200 {emoji}`; anything else,
no broker, a busy service or a 7-second deadline is `503 channel_emoji_unavailable`, and the channel keeps 💬. A
private (Tinfoil) or recovery agent is refused with `403 private_agent` before any call. Owner only; nothing is
stored or logged.
