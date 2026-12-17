# Box-wide shell preferences

The Agent Service owns `GET /wizard/v1/ui-preferences` and `PUT /wizard/v1/ui-preferences`.
Both require the same verified owner access as bootstrap. Agent/MCP tokens alone do not
bypass that check. The API serves no secrets and sends `Cache-Control: no-store`.

The response is a flat JSON object:

```json
{"archiveAfterDays":7,"compact":false,"chatLayout":"day","readyOrder":"newest","subjectOrder":[],"pinnedChats":[],"unpinnedChats":[],"spaces":[],"savedWizards":[],"forgottenWizards":[],"wizardReach":{}}
```

PUT accepts a **partial** object and merges only the specified fields. Unknown fields,
arrays at the root, wrong types and invalid values are rejected (400). Send
`Content-Type: application/json`; cross-site browser writes are rejected.

- `archiveAfterDays`: 0 (Never), 1, 3, 7, 14 or 30. Default: 7.
- `compact`: boolean. Default: false.
- `chatLayout`: `day` (Ready, Yesterday, Past week) or `status` (Working, Ready, Archive). Default: `day`.
- `workingOrder`: optional `alphabetical`, `newest` or `oldest`. When absent the shell defaults to A to Z; independent of Ready.
- `phoneSlot`: optional app id (letters, digits, `.`, `_`, `-`, up to 80) or `''`: the app pinned to the phone bar's Messenger slot (wizard-ux#1929, switch `wizard/phone-sections`). `''` = back to Messenger. When absent each phone keeps its own copy.
- `readyOrder`: `newest`, `oldest`, `priority` or `subject`. Default: `newest`.
- `replyShortcuts`: optional list (at most 30) of `{id,label,text}`: the owner's reply shortcuts under the text
  selection menu (wizard-ux#2186, switch `wizard/reply-shortcuts`). `id` is lowercase letters, digits and `-` (up to
  40), `label` 1-24 and `text` 1-500 characters without control characters, ids unique. When absent the shell shows its
  defaults; the first edit stores them (see `seed` below).
- `saveTo`: optional installed app id (lowercase letters, digits, `.`, `_`, `-`) or `''`: where the selection menu's Save sends the selected words
  (wizard-ux#2186). When absent the shell uses the first installed app that answers `wizard.saved-text/1`.
- `replySummary`: optional `{on,start?,length?}` for the shell's short-answer view. `on` is boolean;
  `start` is `collapsed` or `expanded`; `length` is `line`, `sentences` or `paragraph`. Unknown nested
  keys are rejected. Absent stays absent: reopening the view reads the box before saving its choice.
  While `on`, `length` sets the status ask's character budget in run instructions (80, 140, 300;
  `thread-status.mjs` `askMaxFor`); the chat list still clips at 140. Off or absent, replies are unchanged.
- `subjectOrder`: at most 60 unique strings, each at most 120 characters without control
  characters. Default: empty (natural order).

- `pinnedChats`: at most 300 unique canonical thread ids (`[A-Za-z0-9._:-]{1,180}`). Default: empty.
- `unpinnedChats`: the owner's Unpin of a chat the shell pins by itself (said urgent, critical, #priority, today's Daily; wizard-ux issue 2326). Same ids and limits as `pinnedChats`; an `add` on a full list drops its oldest entry. A new urgent Sent row in that chat removes it, so the owner's own "urgent" pins it again. Default: empty.
- `spaces`: at most 50 owner-created `{id,name,threads,createdAt}` records, unique by id.
  `id`: `[a-z0-9-]{1,48}`; `name`: 1–60 characters, nonblank and without controls;
  `threads`: at most 500 unique canonical thread ids (same regex as pins); `createdAt`: ISO timestamp.
  Default: empty. Extra record fields are rejected. Deleted/unknown member ids are harmless in Chats.
  PUT replaces the whole array; shells and tools edit Spaces with PATCH operations (below).
  Wizard UX ships `skills/wizard-spaces` with an owner HTTP read/merge/write/readback helper and
  the requested-collection/back-fill skill; this is not an MCP-token authorization bypass.
- `savedWizards`: the owner's other Wizards for the shell's Wizard switcher, so every device signed into
  this box shows the same list (wizard-ux issue 1237). At most 100 `{id,name,url}` records, unique by id
  and by the address's origin. `id`: `[A-Za-z0-9._:-]{1,120}`; `name`: 1–120 characters, nonblank and
  without controls; `url`: a normalized `http:`/`https:` URL (what `new URL(x).href` gives) of at most 2048
  characters, without credentials. Extra record fields are rejected. Name and address only: an entry
  never grants access to that Wizard, whose own sign-in decides. Default: empty. Separate from the
  `devices.json` registry (the owner-proof record), which this route never reads or writes. Clients that
  get no `savedWizards` key back (older services) keep their list on the device.
- `forgottenWizards`: Wizards the owner removed (wizard-ux issue 3118), as origins (`https://host[:port]`,
  what `new URL(x).origin` gives), at most 200, unique. Every device leaves them out of its switcher whatever
  remembered them (`savedWizards`, the `devices.json` managed entries, a device's own list, the Android app's
  list), and the Android app forgets them too. The owner's agent removes a dead Wizard from all his devices with
  `{"op":"add","key":"forgottenWizards","item":"<origin>"}`. Default: empty.
- `wizardReach`: whether each of the owner's other Wizards answered when a device last checked it (wizard-ux issue
  3118; the Android app checks them, a browser page can't), so every device's switcher folds a dead one under
  "Not reachable". `{<origin>: {ok?, fail?, down?}}`: when it last answered, last failed, and first failed since it last
  answered (ms since 1970). At most 200 origins (the oldest goes). Default: `{}`.

## Item operations (PATCH)

`PUT` replaces a whole list, so a device that has not pulled yet would erase another device's or an
agent's change (last writer wins per key). `PATCH /wizard/v1/ui-preferences` with `{"ops":[…]}` (1–100
operations) changes single items instead. The service applies them to the stored lists inside the same
synchronous read/merge/atomic rename as PUT and answers with the full preferences, like PUT:

- `{"op":"add"|"remove","key":"pinnedChats"|"unpinnedChats"|"subjectOrder","item":"<string>"}`: add appends when absent.
- `{"op":"front","key":"subjectOrder","items":[…]}`: these first, in this order; every other stored
  subject keeps its relative order after them (at most 60 kept).
- `{"op":"add","key":"spaces","item":{id,name,threads,createdAt,agent?}}`: no-op when that id exists.
- `{"op":"remove","key":"spaces","item":"<space id>"}`.
- `{"op":"add"|"remove","key":"spaces/<id>/threads","item":"<thread id>"}` and
  `{"op":"set","key":"spaces/<id>/name","item":"<name>"}`: no-op when the Space no longer exists.
- `{"op":"add","key":"savedWizards","item":{id,name,url}}`: no-op when that id or that address's origin
  is already saved (two devices uploading the same Wizard keep one entry).
- `{"op":"remove","key":"savedWizards","item":"<id>"}` and
  `{"op":"set","key":"savedWizards/<id>/name","item":"<name>"}`: no-op when the entry no longer exists.
- `{"op":"add"|"remove","key":"forgottenWizards","item":"<origin>"}`: add appends when absent (the oldest goes
  at 200) and also removes any `savedWizards` entry at that origin; remove is for a Wizard added again.
- `{"op":"set","key":"wizardReach","item":{"origin":"<origin>","ok":true|false,"at":<ms>}}`: one check's result;
  results merge in any order (newest ok and fail, `down` = earliest failure after the last answer); `at` may not be in the future.
- `{"op":"add"|"remove","key":"appFavorites"|"appRecentHidden","item":"<app id>"}` (the phone Apps panel,
  wizard-ux issue 2047): add appends when absent; on a full list (100) Favorites stay as they are and
  Recent removals drop their oldest.
- `{"op":"move","key":"appFavorites","item":"<app id>","items":[…],"after":[…]}`: the app goes right before
  the first of `items` (the apps that followed it on that device) still listed, else right after the first
  of `after` (optional: those before it, nearest first) still listed, else last; no-op when the app is no
  longer a Favorite. With both neighbours a resent batch lands it in the same place. Services from before these operations answer them with 400; the shell then replays
  them onto a fresh read, as for 405.
- Reply shortcuts (wizard-ux issue 2186). The shell's defaults are not stored until the first edit, so every edit
  starts with `{"op":"seed","key":"replyShortcuts","items":[…]}`: it fills an absent list and is a no-op once one is
  stored, so it never replaces another device's edits. Then `{"op":"add","key":"replyShortcuts","item":{id,label,text}}`
  (no-op for a known id or a full list), `{"op":"remove","key":"replyShortcuts","item":"<id>"}`,
  `{"op":"set","key":"replyShortcuts/<id>","item":{label,text}}` (no-op when the chip is gone),
  `{"op":"move","key":"replyShortcuts","item":"<id>","items":[…],"after":[…]}` (as `appFavorites`), and
  `{"op":"reset","key":"replyShortcuts","items":[…]}` (the owner's Reset to defaults: the whole list, on purpose).

Every operation is idempotent, so a client may resend a batch whose response it never saw. Malformed
operations, or a result that breaks a key's limits, are a 400 and write nothing. Access, JSON and
same-site rules are those of PUT. Older services answer PATCH with 405; clients then fall back to
reading fresh, replaying their operations, PUT, and reading back.

## Launcher preferences and atomic migration

`launcher` is optional (absent remains absent in GET, preserving the old response defaults).
PUT replaces the launcher object, just as it replaces a spaces array. It accepts only:

- `nativeLinks`: up to 50 unique `{id,name,icon,href,colors?,phoneOnly?,desc?}` records.
  App ids match `[a-z0-9][a-z0-9-]{0,63}`; names 1–80 chars, icons 1–160,
  descriptions 1–240, hrefs 1–2048, all nonblank without control characters.
  Hrefs accept HTTP(S), `tel:`, `sms:` and Android `intent:…#Intent;…;end` only.
  Colors are one or two hex colors; phoneOnly is boolean. Unknown record fields fail.
- `recents`, `desktopQuick`, `autoOpen`, `hostedThreadApps`: up to 100 unique app ids each.
  These are owner choices, not claims of installed apps; shells intersect with the current registry.
- `displayNames`: up to 100 app-id → nonblank, control-free names (80 chars max).

`migrations` is an optional map of up to 100 marker → UTC ISO timestamp entries.
Markers match `[a-z0-9][a-z0-9._-]{0,79}`; timestamps must name real calendar dates.
The existing 5 MiB request/file limit still applies; no app data or settings schema is changed.

`POST /wizard/v1/ui-preferences/seed` accepts exactly `{marker,launcher}`. It explicitly
requires an owner principal (including the configured gateway owner proof); access verification,
JSON Content-Type, cross-site refusal and byte bounds apply as on PUT. Existing GET/PUT
access behavior is unchanged. A missing marker
fills **only absent launcher keys**, preserving existing owner choices (including empty
arrays), existing fields and unknown future stored fields. The server timestamps the
marker and commits both marker and data with one restricted-mode atomic rename.
Response: `{seeded:true,preferences:{…}}`. If the marker exists, it returns
`{seeded:false,preferences:{…}}` without touching the file or its mtime. Invalid payloads
are 400 even on this no-op path. Corrupt existing launcher/migration/file data returns
503 without replacing it; a missing file can be seeded. A full marker map returns 400.

The read/check/merge/write is synchronous, with no await, under the **same process-local
critical section as PUT**. Concurrent HTTP seeds cannot both win or lose a partial PUT.
This is not a cross-process filesystem lock: run one Agent Service writer per owner store,
as before. Shells must not write a migration-complete marker in browser storage. Old
services may lack this route; clients keep compatibility defaults without making a PUT.

The service saves `ui-preferences.json` under its WizardOS home, using a restricted
mode and atomic rename. It never rewrites operator-owned `settings.json`, app config,
Hermes configuration or user data. Writes within one service process merge
synchronously so simultaneous partial updates do not lose other fields.

PUT is strict; reads are lenient. The stored file may come from a newer or older
service or shell (rollback, two shells on one box), so GET never fails on its content:

- Unknown stored keys are left out of the response. A PUT from this version keeps them
  on disk, so rolling forward again does not lose them.
- A known key with an invalid stored value falls back to its default; other keys are
  unaffected.
- A file that is unparseable, not a JSON object, or over 5 MiB is served as defaults
  and left untouched on disk until the next valid PUT replaces it.

GET and PUT responses only ever contain the validated known keys. 503 means the file could
not be written (for example, a read-only volume), not that the stored content is bad.

Front ends may use browser storage as an offline cache, but this endpoint is the
cross-device source of truth. Poll or refresh on focus; do not overwrite a user's
newer local change with an older in-flight GET. An older Agent Service without the
endpoint leaves the device cache intact and should visibly report local-only saves.

No box-specific proxy, shim route, host path, or production deployment is required by
this contract. This is a proposed API until the companion Agent Service PR is merged
and installed. The UX consumer must not claim cross-device persistence on an older
service. Existing private shim values are not automatically imported: importing them
would be an explicit owner-approved data migration, not part of a source PR.
