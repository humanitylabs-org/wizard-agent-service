# Separate history (issue 1103)

Switch `wizard/separate-history` (the shell's Look file), off by default; `WIZARD_SEPARATE_HISTORY` `1` or `0` forces it on
one box. Off: Bring your Wizard works as in [bring-my-data.md](bring-my-data.md), no tool, no note, nothing stored here.

On, Bring your Wizard (an earlier Hermes agent, `history: true`) brings the past in for the owner's **main agent**: the
default agent of the box, which on a privacy-mode box is the private agent. The history is a library that agent reads. It
is never part of any agent's memory or fact store.

| Where | What |
| --- | --- |
| `<wizard-os home>/history-stores/<import id>/history.db` | cleaned chats, memories, facts, skills (as documents) and the approved About me card, with dates and a full-text index; sealed `0400` |
| `.../store.json` | the agent it is for, the agents the owner let in, counts |
| `.../export/` | for a private agent: the uploaded backup, taken out of Files › Inbox once everything came in |

No agent's container mounts that folder. An agent gets in through `wizard_history__search` and `wizard_history__read` on its
own gateway key. The tools are listed only for an agent that may read at least one history, and each call checks again. An
agent that may read one also gets a line in its run note, so it searches before it says it doesn't know.

## Who does what

- **The import engine** (`hermes-plugin/wizard-os/bring_data.py`, in the standard agent) reads and scrubs the backup, then
  sends it to `POST /wizard/internal/history/{list,begin,add,finish,abort,take-export,remove}` with the main Hermes's own key.
  None of these answers with a history's text or changes who may read it. A history is written beside the old one and takes
  its place only when it is whole. Parts that did not come in can be brought in again on their own.
- **The owner** lets another agent in, or takes that back: `GET /wizard/v1/history-stores` and
  `POST /wizard/v1/history-stores/<id>/readers {agent, read}`, his own page only. The shell has one sheet for it, opened from
  the Importer and from an agent's settings. Before a private history opens to an agent that isn't private, it names the
  company that would get what the agent reads (`agents[].company`). A removed agent loses it, also when a new agent gets the same id.
- **Undo** in the Importer removes that one history and puts the backup back in Files. An agent can't undo it in a chat.

## Worth knowing

- The preview names the agent. If the main agent changes before the import starts, the import stops and asks to look again.
- On a box with an Agent Service, no answer from it stops the import, whatever the switch says: only the Service knows the
  switch, so the engine never guesses and never falls back to the old way.
- A history brought in the old way has to be undone before the same backup comes in this way, and the other way round.
- Until the import is done the backup lies in Files › Inbox, where the standard agent can read it. A source folder on the box
  stays where it is. To bring in a part that was left out at first, undo the import: the backup is back in Files then. The Importer says so when the backup could not be taken out.
- What an agent already wrote in a chat stays in that chat after the owner takes the access back.
