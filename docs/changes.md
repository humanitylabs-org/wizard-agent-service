# Change number

One cheap long-poll that tells a Wizard client *which kind* of owner state moved, so the phone shell holds a single
request instead of re-reading the Chats list every 15 s (wizard-ux issue 2332). The client re-reads only the parts
whose hash changed. Code: `server/changes.mjs`, route in `server/service.mjs` next to workspaces.

Same verified owner access as `GET /wizard/v1/workspaces` (agents and, with an owner proof configured, anonymous
local callers get 403). GET only (405 with `Allow: GET`). Answers carry `Cache-Control: no-store`.

## GET /wizard/v1/changes?since=&lt;rev&gt;&wait=&lt;seconds&gt;

```json
{ "rev": "3f9c0a7d12e45b60",
  "parts": { "sessions": "9b1e…", "seen": "…", "inbox": "…", "schedules": "…",
             "preferences": "…", "workspaces": "…", "agents": "…", "channels": "…", "restart": "…" } }
```

- `since`: the `rev` the client last saw; opaque, at most 64 characters (missing = `''`).
- `wait`: seconds to hold, clamped to 0..30. A non-number is a 400 `{ "error": "invalid_query" }`.
- Answers at once when `since` is not the current `rev` or `wait` is 0. Otherwise the request is held until `rev`
  changes (the new one is answered) or `wait` seconds pass (the unchanged `rev` is answered). A closed connection
  releases its waiter at once; the hold is left out of the speed meter (`meterDone.idle`).
- Every part is always present: the first 16 hex characters of a sha256 over that part's internal signature. `rev`
  is the same hash over all parts in the order above. A source that is not configured on the box hashes like `-`.
  No path, mtime or size is ever sent.

## What each part watches

Signatures are file stats only (`mtimeMs:size`, `-` when missing), plus the `-wal` file for SQLite stores, and the
restart gate's in-memory hold.

| Part | Sources |
|---|---|
| `sessions` | main Hermes `state.db`, the Wizard inbox db, the run queue's list revision, every routed agent's own run queue (its list revision when open, else `wizard-run-queue.sqlite3` stats; every kind, restricted included), `background-dismissed.json`, and the `state.db` of every registered agent whose home the Service can read (host profiles, containers; restricted homes are not readable) |
| `seen` | thread-seen store (and its manual-unread file), thread dispositions, dismissed failures |
| `inbox` | agent inbox store, `sent-log.json`, `alert-rules.json`, `catch-up.json` |
| `schedules` | the scheduler's SQLite state |
| `preferences` | `ui-preferences.json` |
| `workspaces` | `workspaces.json` |
| `agents` | every `agents/<id>/agent.json`, `.main-agent.json`, `.agent-grants.json`, `app-bindings.json` |
| `channels` | `channels.sqlite` |
| `restart` | a graceful restart hold (`restart-gate.mjs`): its phase, active and held counts, Restart now and request time; `-` with no hold. A restart notice (docs/restart-notice.md) moves it too |

A part may move without a visible change (a SQLite checkpoint, an unchanged rewrite); the client then re-reads that
part once and finds nothing new.

## Cost

One shared checker for every waiter: while at least one request is held, the signatures are recomputed every 2 s by
a single unref'd timer, which stops when the last waiter leaves. With nobody waiting there is no timer and no work.
A box whose Service predates this route answers 404, and the shell keeps its old polling.
