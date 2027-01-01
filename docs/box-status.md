# Box status (issue 1063)

Every agent can read what its own box runs: the WizardOS release, the update state, app health and the end of a log. An agent in a container has no other way to see any of it.

**Off until the owner turns it on:** Settings › Try new features › Box status (`wizard/box-status`). While it is off no agent has the tools and every call is refused. The switch is there because log lines go to the agent's own AI model.

| Tool | Returns |
|---|---|
| `box_status` | installed release, channel, latest available; update state (`idle`, `installing`, `waiting for the owner`, `queued`, `failed`, `interrupted`), what it waits for, the last failure; uptime, load, memory, disk |
| `box_apps` | each installed app's version, health, restart count and containers |
| `box_logs` | the last 1 to 500 lines of one log; without `log`, the names the agent can read. `containers_not_read` names a container docker gave no log of |

## Read-only

The Agent Service asks the box's agent-runtime helper (`ops/agent-runtime/box_status.py`) over the socket it already uses. The helper has three actions, and none changes the box:

- it runs `docker ps`, `docker inspect` and `docker logs`, reads WizardOS's own files and asks the App Manager's `/api/updates`;
- a log name is looked up in a list the helper makes itself, so a caller's text never becomes a path or part of a command.

Changing the box stays with the Troubleshooter, with the owner's approval.

## Who reads what

| Log or app | Who |
|---|---|
| `wizardos-update`, `hermes-restart` | every agent |
| an app's log | agents that may use that app (Connections); for an app without a page or tools, the main agent |
| `app-manager`, and the apps that carry chats (Hermes, Agent Service, shell) | the main agent |
| an agent's own container (`agent-<id>`) | nobody: it can hold that agent's chats |

`box_apps` counts what it may not name in `not_shown`: private apps, other agents, and for a private agent every app it may not use. `waiting_for` gives kinds of work, never names, because a name can be a chat title.

## Secrets

`log_redact.py` cleans every line on the host, before it reaches the Service: the exact values of the box's own keys and of that container's secret environment values, the usual shapes (`password=`, `Bearer`, sign-in links, private keys, known key prefixes), and long random-looking text. It can take a harmless word too. Personal text an app writes to its log is not a secret and stays, which is why the switch is off by default.

## Needs

The helper, which WizardOS installs and updates in standard mode. Without it, or with an older one, the tools say so and name `wam agent-runtime`.
