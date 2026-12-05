# Wizard Agent Service

The back end that Wizard front ends talk to. It runs on the Wizard's host, sits in front of Hermes Agent, and owns everything a Wizard client needs beyond the raw agent:

- **Threads**: session listing, history and paging, built from Hermes's own session database (`session-truth.mjs`)
- **Runs and steers**: a durable run queue with a cap on concurrent threads, steering a live run, and approval decisions (`run-queue.mjs`)
- **Files**: uploads, attachments and agent-made artifacts, with private-path projection so host paths never reach the client
- **Read state**: thread-seen, dismissed failures, and thread dispositions (deferred, archived)
- **Voice**: transcription passthrough and recovery receipts for voice notes interrupted mid-send
- **AI usage**: per-thread model and cost readout
- **Access**: loopback-only listener, plus optional Cloudflare Access JWT verification

## Where it sits in WizardOS

```
Wizard UX (wizard-ux)         legacy Wizard Mobile (wizard-mobile)
        │  /wizard/...                 │  /wizard/...
        └──────────────┬───────────────┘
                       ▼
            Wizard Agent Service  (this repo)
                       │  Hermes API server + read-only state.db
                       ▼
                 Hermes Agent
```

**WizardOS** is the whole system. The **Wizard Agent Service** is one Service in it. **Wizard UX** is the active View (front end). **Legacy Wizard Mobile** is the previous View, kept as a porting reference.

## Origin

This code was extracted from `humanitylabs-org/wizard-mobile` (`server/`, branch `james/stable` at `ed8407b`), with its git history preserved. The `server/` copy in `wizard-mobile` stays in place until front ends are switched over, so nothing deployed changes because this repo exists.

## Run

```bash
npm ci
npm test                       # Service Vitest suites
node --test tests/locked-run-bridge.test.mjs  # native locked-route regressions (node:test)
npm run fixture                # deterministic fake Hermes + service on a random port
cp ops/wizard-mobile.env.example .env.local   # fill in, then:
npm run start:local
```

Requires Node 22.5 or later, because it uses the built-in `node:sqlite` module.

### Portable work and remote builds

Heavy execution is opt-in. Set `WIZARD_HEAVY_ROOT` (fallback `WIZARD_WORK_ROOT`)
to the absolute **remote** allowed cwd/storage root on the service and SSH sidecar;
set `WIZARD_BUILD_HOST` to your worker SSH target. No root means
`heavy lane not configured: set WIZARD_HEAVY_ROOT`; no host is guessed. See
[resource lanes](ops/resource-lanes.md) for spool/lock configuration.

```sh
export WIZARD_WORK_ROOT="${TMPDIR:-/tmp}/wizard-work"
mkdir -p "$WIZARD_WORK_ROOT"
# For real remote work, explicitly select the worker storage and SSH host:
# export WIZARD_HEAVY_ROOT=<absolute-remote-work-root>
# export WIZARD_BUILD_HOST=<your-ssh-target>
python3 tests/heavy-worker.remote.py  # isolated temporary roots, no Android builds
```

Fixtures set their own temporary heavy root; they do not require an owner volume.
`HERMES_HOME` defaults to `~/.hermes`. Android SDK overrides use `ANDROID_HOME`
or `ANDROID_SDK_ROOT`. The Android build helper retains its macOS-only execution
guard; Python worker/queue fixtures also run on Linux.

### Configuration

Tailscale source inclusion is not activation. Read [the activation and immutable-release gates](docs/tailscale-activation.md) before setting auth environment variables; the current Serve → nginx → Service identity provenance remains unproven.

| Variable | Default | Purpose |
|---|---|---|
| `WIZARD_HERMES_API_KEY` | required | Key for the Hermes API server |
| `HERMES_ORIGIN` | `http://127.0.0.1:8642` | Hermes API server |
| `WIZARD_HOST` / `WIZARD_PORT` | `127.0.0.1` / `8787` | Listener (loopback only) |
| `WIZARD_AUTH_MODE` | see right | `tailscale` (Tailscale Serve identity, the WizardOS default), `cloudflare` (Access JWTs) or `none` (box-only, behind a gateway that checks identity). Unset: `tailscale` when `WIZARD_TAILNET_ORIGIN` is set, else from `WIZARD_REQUIRE_CF_ACCESS` |
| `WIZARD_TAILNET_ORIGIN` / `WIZARD_TAILNET_LOGIN` | — | Tailscale mode: the exact `https://<box>.<tailnet>.ts.net[:port]` origin Serve publishes, and the owner's Tailscale login (comma list allowed). Set both or neither: with neither, they come from settings `access.tailscale`, written by "Connect your phone" and read per request. Only requests from the Serve proxy (loopback, or the container gateway in a WizardOS container) are trusted; never use Funnel |
| `WIZARD_TAILNET_PORT` | — | A second listener for Tailscale Serve only: every request on it must be the enrolled owner through Serve, whatever `WIZARD_AUTH_MODE` says about the main port. See [docs/phone-setup.md](docs/phone-setup.md) |
| `WIZARD_PRIVATE_ACCESS_SOCKET` | `/run/wizard-private-access/sock` | Unix socket of the box's `wizard-private-access` helper (`ops/private-access/`); missing means the phone setup step is `unavailable` |
| `WIZARD_TAILNET_SHELL_ORIGIN` | — | Loopback/container origin of the Wizard shell's static files, served to verified phones on the tailnet listener (GET/HEAD only, no identity forwarded). Alternative: `WIZARD_UX_DIR` |
| `WIZARD_REQUIRE_CF_ACCESS` | `1` | Older switch: `0` means no access check (same as `WIZARD_AUTH_MODE=none`) |
| `WIZARD_STATIC_DIR` | `.ui-live` | Optional static front end to serve at `/wizard/` |
| `WIZARD_HERMES_STATE_PATH` | unset | Optional explicit Hermes session database (read-only); never inferred from the host home. `/wizard/health` reports it as `hermes_state` (`reason: stale_mount` when Hermes replaced a bind-mounted `state.db`/`-wal`/`-shm` and the container needs a restart) |
| `WIZARD_STT_ORIGIN` | `http://127.0.0.1:8864` | Voice-to-text |
| `WIZARD_INBOX_*` | see `ops/` | Wizard Files (uploads) |
| `WIZARD_UPLOAD_RESERVE_BYTES` | `5368709120` (5 GiB) | Resumable uploads (`/wizard/v1/uploads`, `/wizard/v1/shares`) are refused with 507 when a file would leave less free disk than this |
| `WIZARD_UPLOAD_MAX_BYTES` | `0` (disk-bound only) | Optional per-file cap for resumable uploads |
| `WIZARD_UPLOAD_STATE_PATH` / `WIZARD_UPLOAD_STAGING_DIR` | under `~/.hermes/state/wizard-mobile/` | Upload/share records; staging for the Wizard Inbox backend (a WizardOS box stages in `<media>/.wizard-uploads`) |
| `WIZARD_*_STATE_PATH` | under `~/.hermes/state/wizard-mobile/` | Read state, dispositions, run queue, voice recovery |
| `WIZARD_STALL_PROFILE` | on | `0` turns off the light event-loop sampler. While on, one 60 s window in `WIZARD_STALL_PROFILE_EVERY` is sampled (plus the window after any slow unsampled one), and a logged `[event-loop]` line of a sampled window carries `blocking`: its longest busy stretches (ms), the functions that ran longest in each (`self`) and the Service frames they ran under (`under`), function names and line numbers only |
| `WIZARD_STALL_PROFILE_EVERY` | 10 | Sample one event-loop window in this many (the sampler costs CPU on every window it runs; issue 761). `1` samples every window |

Every variable is listed in `server/index.mjs`. `ops/` has a hardened systemd unit and an env template. Their `wizard-mobile` file names are kept for now so existing deployments keep matching them.

## Open items for the split

1. **Static front end.** The service can still serve a built front end (`WIZARD_STATIC_DIR`), which is how legacy Wizard Mobile is deployed today. Decide whether that stays as an option or whether front ends always run as their own Views.
2. **Helm reads.** `WIZARD_HELM_*` remain only for legacy thread-ID mapping. Helm is retired, so they can be removed.
3. **State paths and names.** `~/.hermes/state/wizard-mobile/` and the unit name should become `wizard-agent-service` with a one-time migration.
4. **API contract.** Write down the `/wizard/...` endpoints Wizard UX uses as the versioned contract (sessions, runs, steer, files, thread-seen, thread-dispositions, voice).
5. **Cutover.** Point the live service at this repo, then delete `server/` from `wizard-mobile` and make its front end depend on this service.

## Thread subjects (`server/thread-subjects.mjs`)

Ready's *By subject* order groups threads by the `subject` in each reply's hidden status line. Every run is told what a subject is (a product, sustained project or life area; never a single feature, meeting or one-off). An install can pin its own short list in `~/.wizard-os/subjects.json` (override: `WIZARD_SUBJECTS_PATH`): `subjects` (name + one-line about, sent to every run), `aliases` (older or stray names folded into a listed one when the session list is served) and `threads` (a one-off correction for one thread, applied only while the agent's subject is still `from`). The file is re-read on change; no file means subjects pass through as written.

## Stock Hermes and WizardOS settings (branch `feature/stock-hermes`)

- **Works with unmodified Hermes.** `WIZARD_JOINED_DELEGATION=prefer|require|off` (default `require` keeps today's strict behaviour; new installs use `prefer`). With `prefer`, the service uses joined delegation and Markdown rendering when Hermes advertises them in `/v1/capabilities`, and sends a plain run otherwise.
- **Delegation follow-through.** Stock Hermes finishes `delegate_task` work after the run and saves the result into the thread for the next turn. When Hermes does not join delegated work, the service starts that next turn itself (once per result). The native model-locked lane is detached even when regular runs join, so its threads remain eligible. `WIZARD_FOLLOW_THROUGH=off` disables all automatic continuations on secondary/preview instances.
- **Optional live recovery adapter.** An explicit `WIZARD_HERMES_STATE_PATH` enables recovery of dropped/pending helper receipts, shared delegation-identity deduplication, owner gates, lease checks, and persisted selector locks. Without that mount, the portable HTTP finder remains available and never opens a host state database; dropped receipts absent from the HTTP transcript cannot be recovered. A no-state locked continuation retains the last admitted send's exact model/provider. Existing clients without an explicit send-time lock inherit selector locks only when the state adapter is configured.
- **Locked sends fail closed.** Locked admission uses Hermes's native session chat stream and verifies the selected runtime acknowledgement, with no fallback endpoint/provider. A stock agent lacking that native locked-route contract rejects locked sends; normal unlocked stock-agent runs retain their existing API path.
- **WizardOS settings.** `GET /wizard/v1/bootstrap` returns `~/.wizard-os/settings.json` (owner, agent name, clock, voice vocabulary) and what this box can do; `GET /wizard/v1/apps` merges `apps.json` with the owner's `launcher.json`. Spec: `wizard-os/spec/SETTINGS_AND_BOOTSTRAP.md`.
- **Optional orb router.** `POST /wizard/v1/route` when `WIZARD_ROUTER_URL` + `WIZARD_ROUTER_MODEL` point at any OpenAI-compatible chat endpoint.
- **Serves Wizard UX.** `WIZARD_UX_DIR=/path/to/wizard-ux/web` (+ `WIZARD_UX_PREFIX`, default `wizard-os-home`) serves the UX from the same origin as the API: one service, one address.
- **Voice is honest.** `voice` in bootstrap is true only while the transcription service answers its health check.

Tested 9 Oct 2026 on a fresh Ubuntu 24.04 VM with upstream Hermes `0670ba4524`: UX boots neutral, send → reply, thread listed, delegated work completes through follow-through (`tests/` 166 passing).
