# Scheduled app checks (issue 1035)

The owner schedules one read-only action of one installed app: "every morning, the balance of this account". No agent
turn, no script and no account key outside the app. Off unless the owner's switch `wizard/scheduled-app-checks` is on
(`WIZARD_APP_CHECKS` `1` forces it on, `0` off). With the switch off the route answers 404 and nothing runs.

## Who may approve

On a stock box every local caller counts as the owner (`server/principals.mjs`, `BOX_OWNER`), a script beside the agent
included. So the principal, a header or a file in a shared folder proves nothing here. Approval goes through the App
Manager's **owner door**, the listener Store Get uses: it runs on the host, outside the agent's container, and tells the
owner's own device from a program on the box (wizard-app-manager `wam/store_install.py` `check_request`).

    owner's device -> Tailscale Serve -> App Manager owner door -> POST /wizard/v1/app-checks + X-Wizard-Owner-Door

`X-Wizard-Owner-Door` is a key the App Manager makes once and writes as `owner_door` in
`<WIZARD_OS_HOME>/grants/agent-service.json` (0600, this Service's own data folder, beside the gateway's app keys). On a
stock box no agent or app container mounts that folder. A box without the key has no door: every request gets
`403 owner_door_required` and no check runs.

Limit: where Hermes runs on the host as the same user as this Service (an alongside box), that user can read this
Service's files, so this is no wall between the two there (wizard-os `spec/PERMISSIONS.md`, layer 2).

## API

`POST /wizard/v1/app-checks` with `{ "op": ... }`; only through the door, never from a browser, an agent's socket or
the tailnet listener.

| op | Body | Answer |
| --- | --- | --- |
| `list` | | `{ checks, notifications }` |
| `actions` | | `{ apps: [{ id, name, actions: [{ tool, title, description, inputs }] }] }` |
| `preview` | `check: { app, tool, input }` | `{ fields: [{ path, label, value }] }`: one real answer, to pick from |
| `approve` | `check: { id?, name, app, tool, input, fields, notify, when, timezone? }` | the check; with `id` it replaces that approval |
| `pause`, `resume`, `run`, `remove` | `id` | the check, or `{ deleted: true }` |

`when` is the scheduler's (`cron`, `every` in minutes, at least 5, or `once`). `fields` is 1 to 5 paths into the app's
answer. `notify` is `always` or `changed`. An account input is always required, so a check never follows an app's default
to another account.

## What can be a check

Only a tool its app marks `annotations.readOnlyHint: true` (MCP) and not `destructiveHint`. An app without the mark offers
nothing. Inputs are single plain values from the tool's own schema. A tool that needs an open input (`url`, `command`,
`webhook`, ...) is not offered, and an input that is an address is refused. Fields with a credential's name are
never offered or reported.

## Each run

The rows live in the scheduler's database (`app_checks`, `app_check_runs`) and follow its clock, in their own pass. The
ordinary schedule routes and tools never see them. Before a call:

1. the check still matches its seal, an HMAC with the door key over the app, action, inputs, fields and times;
2. the main agent may still use the app, and the gateway holds the app's grant key;
3. the live tool still has the same inputs and the read-only mark.

If the approval no longer fits (1, 3, or the owner turned the app off for the agent), the check stops, the owner is told
and only a new approval starts it again. A missing key or an app that is away fails that time only.

The gateway makes the call with the grant it already has (`X-Wizard-Grant`). Only the picked fields are stored and
sent to Notifications; without a Notifications app they show in Settings › Schedules. The app's own words are never
stored or logged.

One row per check and time, so a time runs once. After a restart an unfinished read is done again; a notification that may
already have left is not sent again (`outcome: interrupted`, the result is kept).

Tests: `tests/app-checks.test.ts` (real HTTP, a fake money app and a fake Notifications app).
