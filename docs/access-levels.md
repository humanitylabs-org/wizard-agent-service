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
`wizard-agent-<id>`. That network is internal and this box has no address on it, so the agent can open no port of the box
(an app, sshd, a Docker API). Its way out is the `egress` sidecar (`agent_egress.py`, the restricted runtime's proxy without
its list of sites): HTTPS to public names only, never a private, tailnet or own address. Own means what `ip addr` shows here (when that
can't be read, no agent starts). A box behind NAT does not know the address its router has: a port the owner opened to the
whole internet there is as open to the agent as to anyone. The Service reaches it over `agents/<id>/gateway/ingress.sock`, through the restricted runtime's edge.
The Service can't write into the agent's home, so its files go to `managed/` and are copied in before every start.

Its home is another account's, so the Service reads the pages a grant or the owner opens (memory, skills, notes) through
the helper's `state` action, which reads them inside the container as the agent (`openStateStore`, agent-bridge.mjs).
Files for and from a chat use `place` and `fetch` as before. Some things need a home the Service can open and say so, stay
empty or are not offered, as for the restricted runtime: sharing a file straight to such an agent, its own past chats in
Look up, its archived chats in the list (Hermes lists only the others), and `wizard_transcribe`. Incognito is not offered either: its container needs a port on the box, which this network has not. So
a private Tinfoil agent from before the accounts keeps every rule and loses Incognito on a box that gets them.

A sign-in is handed over as a copy of the current access token, never the refresh token, and leaves with the model:
Claude's is mounted read-only; ChatGPT's stays in a relay container beside the agent, which adds it to each request;
Tinfoil uses its own key and attestation proxy as before.

## Accounts

A box with separate Linux accounts has the root-written `/etc/wizard-users/layout` (wizard-app-manager#1827). There each
level runs as its own account, and every extra agent runs through this driver, whatever the switch says, so none runs as
the account that owns Docker and the app data. A missing, shared or root account stops the start. Agents made before the
layout existed move over when the Service starts. Imported host-profile agents run as the
helper's account, so there they are stopped and can't start (`access_import_unsupported`).

One place starts an agent: `Runs` in `agent_runtime.py`. The HTTP API and the helper's own restarts (system skills, Claude's
sign-in) all go through its `held`, which reads the record under the agent's lock and picks the driver from it; the older
drivers refuse such an agent themselves. An agent that was an app in Runtipi loses that app when it moves to a level (its
home stays), before its first start there and again when the helper starts, so a reboot, `wam` or a repair has nothing to
start. No repair command takes an agent's app id.

An agent keeps the Hermes image it ran on, also as an app before (`agents/<id>/runtime/image`), until a reviewed promotion.
The helper compares each running agent with the compose file it would get now, when it starts and every five minutes, and
applies it once when a sign-in moved, a sidecar or proxy is newer, or the system skills came (`outdated`). On the Service's
side an apply that failed leaves `.harness-apply-pending`: a timer, the same pick and the next start try it again. The same pick also starts an agent that stopped answering.

Without that file a level agent runs as the image's own user, 10000. `kept_by` in the state says what is true now, read from
the running container: `account`, `container` (no Linux account of its own) or `shared` (the main agent, as the box owner).

## Routes

- `GET /wizard/v1/access-levels`: `{ on, separate_accounts, levels: [{ level, agent, ai, model, starts_with, choices, kept_by, status }], private_agents }`
- `POST /wizard/v1/access-levels { level, ai, model? }`: the owner's pick; answers once written, the agent then starts on it.
- `GET /wizard/v1/repairs/<id>`, `POST { approve }`: the card of one repair. An agent's key never opens these.

## Trying it on one machine

The screens are wizard-ux `web/core/access-levels.js` (Settings › AI, the Welcome, the repair card); everything else is here.
Turn it on with `WIZARD_ACCESS_LEVELS=1` or `wizard/access-levels` in the Look file.

- Agents need the helper beside the Service: `ops/agent-runtime/agent_runtime.py --driver compose --agents-dir <WIZARD_OS_HOME>/agents
  --token-file <file> --port <port> --main-container <the main Hermes container>`, and the Service's `WIZARD_AGENT_RUNTIME_URL`
  and `WIZARD_AGENT_RUNTIME_TOKEN`. The image is `runtime_image` in `hermes-lock.json`.
- A box with separate accounts: point the helper's `WIZARD_USERS_LAYOUT` at a file naming four existing accounts of the
  machine (`APPS_USER`, `APP_ACCESS_USER`, `NO_APP_ACCESS_USER`, `MACHINE_ACCESS_USER`, one `KEY=name` per line), where
  `APPS_USER` runs the helper. Leave the file out for a box without them.
- The tests without Docker: `tests/access-levels.test.ts`, `ops/agent-runtime/test_agent_access.py`.
