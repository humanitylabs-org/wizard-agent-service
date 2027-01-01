# Who gets an answer, and an app's own chats (issue 1083)

## No key, no answer

`server/owner-gate.mjs` stands in front of every route. A caller without a key gets `401 owner_required` (behind a
Tailscale or Cloudflare sign-in that did not pass: `403 access_required`), whatever `WIZARD_AUTH_MODE`, Host or loopback
say. Public, for reading only: `/wizard/health` and the shell's own static files. A new route is closed without doing
anything; its own owner check is the second layer. `tests/owner-gate.test.ts` walks every address in the source.

| Key | Reaches |
| --- | --- |
| Owner proof (`X-Wizard-Owner-Proof`, `WIZARD_OWNER_PROOF_FILE`), or the shell token with the browser boundary on | everything of the owner's |
| An agent's gateway key | the agent routes (`server/principals.mjs`) |
| An app's own token (`<wizard-os home>/app-tokens/<app id>`) | its deliveries, agent-events, agent-inbox door, voice transcription, owner-clock (Calendar) and its own chats (below) |
| The host's delivery token, the heavy-lane token, the App Manager's owner door | their one route each |

A refused caller is logged once an hour per program and route, without ids:
`[auth] refused a caller without a key: GET /wizard/v1/settings (Python-urllib/3.12)`.

**A box with neither an owner proof nor the browser boundary** has no key to ask for: the shell sends none, so every
program that reaches the port still counts as the owner (`BOX_OWNER`). The Service warns about it at start.
`wam browser-boundary on` closes it. New boxes start with the boundary on and older ones follow on an update, unless
an installed app would open blank or the owner turned it off.

## An app's own chats

Movies, Wisdom, the Recorder (`mizel`), Goals and Day Close start chats with the owner's agent. They send
`Authorization: Bearer <own app token>` on the usual addresses:

- `POST /wizard/hermes/api/sessions` `{ id, title?, model?, provider?, require_model_lock? }`: `id` is a new
  `wizard_<ms>_<12 hex>`; one that already exists is `409 thread_exists`.
- `GET | PATCH { title?, archived? } /wizard/hermes/api/sessions/<id>`, `GET .../messages?limit&offset&order`
- `POST /wizard/hermes/v1/runs` `{ session_id, input, instructions?, model?, provider?, require_model_lock? }` with an
  optional `Idempotency-Key`; `input` is text.
- `GET /wizard/hermes/v1/runs/<run id>`
- `GET /wizard/v1/agents`: the agents this app may use, as `{ id, label, privacy, status }`.

`?agent=<id>` picks the main agent (default) or a standard agent the owner gave the app; a private agent never.
An app reaches only the chats and runs it started (`<wizard-os home>/app-threads.sqlite3`); any other answers
`404 not_found`, as if it did not exist. Other fields are dropped. The list, attachments, steering and deleting stay the shell's.

A turn is free text and the agent can read what the owner can, so a token alone is not enough: the app must be on the
list in `server/app-threads.mjs`, or in the box's `WIZARD_APP_THREADS` (comma-separated app ids). Others get
`403 app_not_allowed`. The App Manager hands an app its token through a `<NAME>_AGENT_INBOX_TOKEN` variable in the
app's compose file (wizard-app-manager `wam/inbox_tokens.py`).
