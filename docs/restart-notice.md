# Restart notice (wizard-os#1650)

Whoever is about to restart part of the box says so first, so an open app can tell the owner what is happening
("Oscar is restarting · System update · usually back in about 2 min") instead of a bare "Reconnecting…".

Owner-only, same guard as `/wizard/v1/restart` (the box owner or the App Manager on loopback; another app's page,
an app or an agent gets 403; a POST must be JSON):

- `POST /wizard/v1/restart-notice` `{"what": "system"|"hermes"|"agent-service"|"wizardos"|"app", "reason": "System update", "expect_s": 120}`
  (all optional; `reason` is one plain line of at most 80 characters, `expect_s` 1..3600, default 120).
- `DELETE /wizard/v1/restart-notice`: the restart is over or called off.
- `GET /wizard/v1/restart-notice`: `{"notice": {...}}` or `{"notice": null}`.

While a notice is up, `GET /wizard/health` carries `restart_notice: {what, reason, expect_s, at, until}` and the
change long-poll's `restart` part moves (docs/changes.md), so a waiting app hears it within about two seconds.

The notice lives only in this process (a restart of the Agent Service ends it, which tells the app the box is
back) and lapses by itself after three times `expect_s`, at least 10 and at most 30 minutes. With nobody posting,
nothing changes. The shell shows it only with the switch `wizard/restart-notice` on (wizard-ux). The App Manager
posts it around Hermes gateway restarts and from its shutdown hook before a reboot (`wam restart-notice`).
