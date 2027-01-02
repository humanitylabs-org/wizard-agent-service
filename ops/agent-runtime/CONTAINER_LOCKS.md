# What an agent's container may do

Every standard and level agent's container gets `AGENT_LOCKS` (`agent_access.py`, issue 1093): in `compose_doc()` for
standard agents, in `LevelDriver.document()` for agents with an access level. Restricted and imported agents have
stricter ones of their own (`restricted-agent/README.md`, `hermes_import.py`).

Agents installed before get them too. `RuntipiDriver.reconcile_claude_logins()` (at the helper's start, then every five
minutes) puts them in the installed recipe and restarts a running agent once; a stopped one has them at its next start.
A running level agent gets them from `Runs.refresh_levels()` in the same check. With `--driver compose` nothing checks:
there an agent gets them at its next apply or start.

| Lock | Why |
|---|---|
| `no-new-privileges:true` | `su`, `mount` and the image's other setuid programs give nothing. |
| `cap_drop: [ALL]` | Hermes and everything it runs are the agent's own user, without any capability. |
| `cap_add`, six | Only for the image's start-up, which begins as root (below). |
| `pids_limit: 2048` | A runaway script can't use up the box's processes. Threads count; a browser and a build fit in it. |

## The six capabilities

Each was taken away by itself from `gateway run` of the pinned image (Hermes v0.23.6), with a home of mode 0700 that
belongs to user 1000:

| Without | What happens |
|---|---|
| `CHOWN` | The gateway's service folder stays root's: no gateway, the container ends. |
| `DAC_OVERRIDE` | Root can't open the agent's home: `usermod` fails, the container ends. |
| `FOWNER` | It starts, but the modes of folders that already belong to the agent can't be set. |
| `SETUID`, `SETGID` | Root can't become the agent's user: no gateway, the container ends. |
| `KILL` | It starts, but a stop can't reach the agent's processes: Docker waits the whole grace period and kills them (exit 137 instead of 0), in the middle of what they were writing. |

## Not read-only, on purpose

The stock image can't start on a read-only system for the user of a real box. At every start it writes that user
(`HERMES_UID`, usually 1000) into `/etc/passwd` with `usermod`; on a read-only system (with tmpfs on `/run`, `/tmp` and
`/var/tmp`, and `S6_READ_ONLY_ROOT=1`) that fails and Hermes, still user 10000, can't open its home
(`PermissionError: /opt/data/gateway_state.json`). It only starts when the user is the image's own 10000. An `/etc` of
our own would be a copy of the image's files that goes stale with each new Hermes.

What is left open is small: the system belongs to root and the agent is not root, so besides its home it can write
only to `/tmp`, `/var/tmp`, the empty `/claude`, `/run/lock`, `/var/cache/debconf` and the image's lock files. All of that belongs to this one
container and is gone when it is recreated.

Follow-up: add `read_only: true` with those tmpfs mounts to `AGENT_LOCKS` once the Hermes image can take its user
without writing to `/etc`. Restricted agents have a read-only system today because they always run as 10000.
