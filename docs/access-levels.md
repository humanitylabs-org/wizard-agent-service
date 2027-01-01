# Access levels

Issue 1089. Switch `wizard/access-levels` (the owner's Look file), off by default; `WIZARD_ACCESS_LEVELS=1` or `0` forces it.

What an agent can reach and which AI it uses are two choices. The owner picks an AI per level; the level alone decides the
account, folders, network and apps.

| Level | Who | Reaches |
|---|---|---|
| `app-access` | the default assistant (the main agent, or the standard agent the owner made the default) | its apps, through the Agent Service's gateway |
| `no-app-access` | its own agent, made when an AI is first picked | its home and the internet; no gateway, no other agent's chats |
| `machine-access` | its own agent, made when an AI is first picked | its home, and `wizard_repair`: fixed commands, each change approved by the owner |

The level is `access` in `agent.json`. It is set once, by the Service; no request can change it, and a level without apps
refuses apps, app bindings, grants and shared files (409 `access_level_closed`). A sealed private agent is no level: it
still takes confidential AI only.

## Running

Level agents run through `LevelDriver` (`ops/agent-runtime/agent_access.py`): one Compose project on its own network
`wizard-agent-<id>`. The Service reaches it over `agents/<id>/gateway/ingress.sock`, through the restricted runtime's edge.
The Service can't write into the agent's home, so its files go to `managed/` and are copied in before every start.

Its home is another account's, so the Service reads the pages a grant or the owner opens (memory, skills, notes) through
the helper's `state` action, which reads them inside the container as the agent (`openStateStore`, agent-bridge.mjs).
Files for and from a chat use `place` and `fetch` as before. Two things need a home the Service can open and say so or
stay empty: sharing a file straight to such an agent, and its own past chats in Look up.

A sign-in is handed over as a copy of the current access token, never the refresh token, and leaves with the model:
Claude's is mounted read-only; ChatGPT's stays in a relay container beside the agent, which adds it to each request;
Tinfoil uses its own key and attestation proxy as before.

## Accounts

A box with separate Linux accounts has the root-written `/etc/wizard-users/layout` (wizard-app-manager#1827). There each
level runs as its own account, and every extra agent runs through this driver, whatever the switch says, so none runs as
the account that owns Docker and the app data. A missing, shared or root account stops the start. Agents made before the
layout existed move over when the Service starts. Imported host-profile agents can't run there yet (`access_import_unsupported`).

Without that file a level agent runs as the image's own user, 10000. `kept_by` in the state says what is true now, read from
the running container: `account`, `container` (no Linux account of its own) or `shared` (the main agent, as the box owner).

## Routes

- `GET /wizard/v1/access-levels`: `{ on, separate_accounts, levels: [{ level, agent, ai, model, starts_with, choices, kept_by, status }], private_agents }`
- `POST /wizard/v1/access-levels { level, ai, model? }`: the owner's pick; answers once written, the agent then starts on it.
- `GET /wizard/v1/repairs/<id>`, `POST { approve }`: the card of one repair. An agent's key never opens these.
