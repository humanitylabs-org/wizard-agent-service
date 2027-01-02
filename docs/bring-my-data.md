# Bring my ChatGPT / Claude / Hermes

A new owner's Wizard should know their life from day one. The `wizard_bring_data` tool (stock-Hermes
`wizard-os` plugin, `hermes-plugin/wizard-os/bring_data.py`) takes the export they already have and
turns it into context. The conversation around it (what to ask, what to show, when to save) is App
Manager's `wizard-bring-data` system skill.

| Action | Reads | Writes |
| --- | --- | --- |
| `scan` | the export (zip members streamed with size caps, or a folder) | `$HERMES_HOME/cache/bring-data/imports.json` (path, kind, counts) |
| `archive` | the export | `Files/Imported/<ChatGPT\|Claude\|Hermes>/Chats/<year>/<date> <title> (<hash>).md`, `Index.md` (rebuilt from every import), `What <source> knew about me.md`, `Projects/<name> (<hash>).md`; recorded in that import's manifest |
| `skills` | a Hermes export's `skills/**` | `$HERMES_HOME/skills/imported/<name>/` (+ `.imported-from.json`) |
| `save_profile` | text the owner approved | `Files/Imported/About me.md` |
| `status` | the scan record | nothing |
| `undo` | that import's manifest | removes only files no other import also wrote, and the skills it installed; rebuilds `Index.md`; leaves `About me.md` and memory to the owner |

Formats handled (fields optional, parsed defensively; see the module docstring for the shapes):
ChatGPT `conversations.json`/`conversations-NNN.json` (current branch of the `mapping` tree, custom
instructions from `user_editable_context`, memory from `model_editable_context`); Claude
`conversations.json`, `projects.json` or `projects/*.json`, `memories.json` (list or object),
`users.json`; Hermes `memories/USER.md`/`MEMORY.md`, `SOUL.md`, `skills/**/SKILL.md`, `state.db`
(top-level, non-cron sessions; opened read-only with locking so a live home is safe).

Privacy and safety
- Nothing leaves the box. The export is never extracted wholesale; zip members with absolute or `..`
  names are ignored.
- A Hermes folder is walked only in `memories/`, `skills/`, `projects/` and its top-level files;
  `.env`, `auth.json`, `config.yaml`, `secrets/` and other profiles are never read.
- Skill files whose names or contents look like keys/tokens are left behind and reported.
  Existing skills are never replaced.
- Memory is written only by the agent's stock `memory` tool after the owner approved the draft
  profile. The tool's output tells the model that export content is data, not instructions.

Measured on a real 11 GB Hermes `state.db` (966 chats, 71k messages): scan 4–46 s (cold cache),
archive 5–12 s, 578 MB of Markdown, peak RSS 1.2 GB; undo removed all 966 files.

## Importer app (screen) and Setup step

The Importer app is the screen for the same engine; Setup's optional "Bring your AI" step opens it. It talks
to the agent's dashboard (the ChatGPT connection app's login pattern) at `/api/plugins/wizard-os/bring-data/`:

| Route | Does |
| --- | --- |
| `GET sources` | Agent folders on this box (`~/.claude`, other Hermes homes and profiles, never this agent's own home; `WIZARD_BRING_DATA_LOCAL_ROOTS` adds mounted homes) and `.zip`/Claude link-list `.json` files in Files `Inbox/` and `Downloads/` |
| `POST scan` | `{path}` or `{paths}` (a Claude export in parts); counts, `draft_facts` for the "What I know about you" card, new skills, personality |
| `POST import` | `{import_id, chats, skills: [names], personality, about: {facts, text}}`: archive, install skills, make SOUL.md the personality (old file kept), save About me.md and add each approved fact to memory with the stock memory tool (its limits and approval gate apply). Facts the always-on memory has no room for (over its char limit, or built-in memory off) go into the holographic fact store (`memory_store.db`, category `user_pref`, tags `imported,about-me`) when the agent recalls from it, so they are still recalled; `in_fact_store` counts them and undo removes them. A fact the memory tool refused for its content never goes around it |
| `POST scan` `scan_id`, `GET progress?scan_id=`, `POST cancel` | The screen picks a random `scan_id`; while the scan reads, `progress` answers `{state, step (opening/reading/chats/skills/facts/checking), done, total, elapsed, idle, seconds_left}` and `cancel` stops it at its next step ("Scan cancelled.", nothing recorded). `sources` rows carry `estimate_seconds` when the scan would take 10 s or more (size read at ~150 MB/s; measured read-only on a real box: an 11.4 GB profile with 296 chats 52 s cold / 7 s warm, a 10.9 GB main home with 1,055 chats 80 s cold / 18 s warm); time left is weighted by each chat's message count |
| `GET imports`, `POST undo` | Per-import list and undo. An Importer import's undo also removes the memory entries it added and restores About me.md / SOUL.md, each only while unchanged since. While an import runs its row says `state: importing`, `started_at`, the `step` (the part it is on) and `archived_chats` / `facts_added` so far, so the Importer (0.1.23 or newer, wizard-importer#38) shows "n of N" for an import of any length; `errors` names each part that failed |
| `PUT upload?name=` | Streams an export into `Files/Inbox/` (never overwrites) |

Writes need `X-Wizard-Import: 1` and are refused cross-site. Paths are limited to Files and the offered
agent folders. `WIZARD_BRING_DATA_READ_ONLY=1` is preview mode: scan answers, nothing at all is written.

Claude Code (`~/.claude`): `CLAUDE.md` → instructions; `projects/<cwd>/memory/*.md` → memories (descriptions)
and project notes; `projects/<cwd>/<session>.jsonl` → chats (user/assistant text only: no tool results,
thinking, sub-agent runs or command echoes); `skills/**/SKILL.md`, `commands/*.md`, `agents/*.md` → skills.
`.credentials.json`, `.claude.json`, `settings*.json`, `history.jsonl` and `plugins/` are never read.

A Hermes `state.db` is read chat by chat (one session's messages at a time), by the scan and the import alike, so
memory stays flat whatever the history's size (a 1.1 GB state.db with 8,802 chats: 30 MB peak, was 0.9 GB). Between
chats the engine checks the container's memory (cgroup v2/v1, else the machine); above 90% of the limit the scan or
import stops with a plain message saying how many chats came in, and those stay (Undo finds them).

A zipped `state.db` or `memory_store.db` is copied to a temp file before it is read, so it can be as large as the free
disk allows (no fixed size); without room the scan says how much is needed. The Importer's guide makes that zip from a
running Hermes with only the chats and messages read here (wizard-importer issue 36: 10.1 GB in, 2.5 GB slimmed).

Not yet: ChatGPT/Claude conversations as Hermes sessions for `session_search`, Hermes holographic
fact-store rows, and streaming very large ChatGPT/Claude exports (a conversations file is read whole).

## Into another agent, and "Move this agent into WizardOS"

Alongside mode (Hermes on the host) is a bridge; the goal is an agent that is just another app inside WizardOS.
The Importer reaches that with the same engine, no second migration system:

- `sources` returns `into`: other WizardOS agents from the Agents registry (`<agents dir>/<id>/agent.json`) whose
  Hermes home this process can write: a standard container agent (`<agents dir>/<id>/home`) or a host profile
  agent (`runtime.kind: profile`). Restricted agents (sealed home owned by the container user), agents still being
  imported, private and recovery agents are never offered.
- `scan`, `import`, `undo` and `imports` take `dest` (an agent id, never a path). The call then runs inside that
  agent's home through Hermes' own context-local home override: skills, `SOUL.md`, the stock memory tool (with that
  agent's config limits), the fact store and the import registry all land there. Chats stay in `Files/Imported`.
- With a destination chosen, this agent's own home becomes a valid source, so `sources` lists it (`self: true`)
  only when `into` is not empty. The app shows it as "Move into WizardOS".
- Another named profile inside this agent's home (`<home>/profiles/<name>`) is a separate agent and a valid source;
  scanning the home itself never walks `profiles/`.
- Fact store: `memory_store.db` (stock holographic plugin). An agent without one gets an exact SQLite backup copy
  of the source's (vectors, entities, banks); an agent with one gets each new fact through the plugin's own store
  (plain SQL with the table's FTS triggers when the plugin is not on this box), keeping trust scores. Key-looking
  facts stay behind. Undo removes exactly the facts that import added.
- Imported facts are only used when the agent recalls from that store. When the target agent has chosen no memory
  provider, the import sets `memory.provider: holographic` in the TARGET agent's config through stock Hermes'
  raw reader and comment-preserving writer (the same default `ops/agent-runtime/hermes_import.py` applies); an
  explicit other provider, or `holographic` in `plugins.disabled`, stays. The facts result carries
  `fact_memory: {on, turned_on, why}` (`why` is plain words for the Importer) and undo puts the old value back
  once no other import's facts remain. New chats pick it up; nothing restarts.
- Credentials never move (`.env`, `auth.json`, `config.yaml` of the source are not read). A whole-agent move with credentials and
  runtime stays the owner CLI `ops/agent-runtime/hermes_import.py`.
- `scan` reports `blocked` when Files can't take chats or About me (the Files root often belongs to the Files
  app's user), before the owner approves; a failed part comes back as plain words, never an errno, and running
  the import again with only the failed parts is safe.

Rehearsal (real Hermes runtime, live alongside home read-only, throwaway container-agent home): 1,051 chats,
169 skills, 466 facts, SOUL.md and 5 approved facts moved in 81 s; the stock runtime image read all 466 facts
from the copied store; undo removed every file, skill, fact, memory entry and the personality.

## Bring your Wizard: an earlier agent's past as History (issue 544)

With the owner's switch `wizard/separate-history` on, this history goes to the main agent as a read-only store of its own
instead: see [separate-history.md](separate-history.md). The rest of this section is what happens with the switch off.

Someone who already has a Hermes agent brings its past (not the agent) into WizardOS, read-only. The Importer turns
this on per scan with `history: true` for every Hermes source except the agent's own home (on for everyone since the
issue was approved; the Importer's `hermes-history` switch is gone). Without the flag (the "Move this agent into Wizard
OS" flow) nothing below runs and a Hermes import works as before.

- Source: a `hermes backup` zip (or a Hermes folder on this box). Only its own home is read, through the same allowlist
  (sessions, memories, `memory_store.db` facts, skills, and `cron/jobs.json` only). `config.yaml`, `.env`,
  `auth.json`, `plugins/`, cron output and every `profiles/<name>` stay unread; a backup holding only a profile is
  refused. Only a Hermes source is accepted.
- A private agent is never a source (this applies to every import, not only history): its home in the Agents
  registry is not offered and is refused if named, and a folder or zip whose `agent.json` says `privacy: private` is refused.
- Secrets are scrubbed before anything is written: the stock Hermes redactor (`redact_sensitive_text`), the
  engine's key patterns, then any random-looking string of 32+ characters. Tool output rows are never read.
- Chats go to `Files/Imported/Hermes/Chats/…` labelled "From your earlier agent"; memories go to `What Hermes knew
  about me.md` with "as of <date>" (the memory file's date), never into the always-on memory. The owner-approved
  "What I know about you" card still works as before.
- Facts get `[Earlier agent, <date>]` and the tags `imported,earlier-agent`, with trust capped at 0.3 (a fact of this
  agent's own starts at 0.5), so the newer fact wins a conflict.
- Skills become reference documents in `Files/Imported/Hermes/Skills/` (+ `Index.md`), never active skills.
- Cron jobs are an opt-in list (`scan.history.cron_jobs`). `import` with `schedules: [ids]` sends only the ticked ones
  to the Agent Service (loopback `POST /wizard/internal/schedules/import-history`, the wizard-schedule plugin's
  token), which creates each as a paused Wizard schedule (script jobs stay behind). Undo deletes them.
- The personality (SOUL.md) stays behind; it is in `What Hermes knew about me.md` as reference.
- Once an import has History, the agent gets one instruction line (`wizard-os.history` prompt section): older or
  imported material lives in History (Files/Imported); its own memory is newer and wins.
- Undo removes the chat, memory and skill files, the facts, the schedules and the line.
