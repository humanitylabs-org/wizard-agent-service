"""Scheduled-job failures stay on the box; only a failure that keeps going is told, in plain words (wizard-os issue 1515).

Hermes sends every failed run of a scheduled job to the job's chat at once, as its own failure notice: the raw error
(a Python traceback), the output folder, the job id and `hermes cron run/edit/pause` commands. A run that failed and
worked again two minutes later still left that text in the owner's chat.

Two parts, Hermes left stock:

- ``before_call`` (``pre_tool_call``): a ``cronjob`` create the agent makes without a ``failure_deliver`` gets
  ``failure_deliver: "local"``, Hermes' own switch for "keep failure notices in the run output". The job's ``deliver``
  (where its results go) is unchanged, and an explicit ``failure_deliver`` the agent or owner chose is kept.
  ``after_call`` notes the new job's id, so only jobs quieted here are watched below.
- ``Watcher`` (the gateway process, which runs the jobs): every few minutes it reads the jobs. A quieted job that is still failing an hour
  after its first failure, or 3 runs in a row, gets one short message to the job's normal targets: what stopped,
  since when, and a plain reason. Never the raw error, paths, ids or commands. A good run ends the episode silently; a
  failure that keeps going is told again at most once a day.
"""
from __future__ import annotations

import contextlib
import contextvars
import json
import logging
import os
import re
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

logger = logging.getLogger(__name__)

STATE_FILE = "wizard-quiet-failures.json"
HOLD_SECONDS = 3600          # a failure is told only once it has lasted this long...
HOLD_RUNS = 3                # ...or this many runs in a row failed
REMIND_SECONDS = 86400       # while it keeps failing, at most one more message a day
CHECK_SECONDS = 300
RETRY_SECONDS = 3600         # a message that could not be sent is tried again after this long
FORGET_SECONDS = 30 * 86400  # a job gone from the list is forgotten after this long
FAILING = ("error", "blocked_config")
_JOB_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
_lock = threading.Lock()

_REASONS = (
    (r"timed? ?out|timeout|stalled|inactiv|took too long|deadline", "it took too long and was stopped"),
    (r"\b(401|403)\b|unauthori[sz]ed|forbidden|api[ _-]?key|credential|sign[ -]?in|\bauth(?!or)",
     "the AI service refused its sign-in"),
    (r"\b429\b|rate[ _-]?limit|quota|usage limit|too many requests|insufficient[ _]credit|billing",
     "the AI service's usage limit was reached"),
    (r"no space|disk full|enospc|out of disk", "the disk is full"),
    (r"permission denied|eacces|not permitted", "it wasn't allowed to open something it needs"),
    (r"connection|network|unreachable|resolve host|dns|refused|temporar|unavailable|\b50[234]\b",
     "it couldn't reach a service it needs"),
    (r"not found|no such file|modulenotfound|importerror|cannot import|missing", "something it needs is missing"),
)


def _home() -> Path:
    try:
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home())
    except Exception:  # noqa: BLE001
        return Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")


def plain_reason(text) -> str:
    """One plain phrase for why runs failed. Never the raw text: no traceback, paths, ids or commands."""
    low = str(text or "").lower()
    for rx, phrase in _REASONS:
        if re.search(rx, low):
            return phrase
    return "it stopped with an error"


def message(name: str, since: float, runs: int, reason: str) -> str:
    when = time.strftime("%d %b %H:%M UTC", time.gmtime(since))
    tries = "1 try" if runs <= 1 else "%d tries in a row" % runs
    return ("%s hasn't worked since %s (%s): %s. The details are kept on your Wizard; ask me to look into it "
            "if you need it to run." % (name, when, tries, reason))


# ---- the default: failures of new jobs stay local -------------------------------------------------------------

# Hermes 0.23 names the tool cronjob_manage (cronjob is its legacy alias, renamed before hooks run).
CRON_TOOLS = ("cronjob", "cronjob_manage")


def _is_create(tool_name, args) -> bool:
    return str(tool_name or "") in CRON_TOOLS and isinstance(args, dict) and \
        str(args.get("action") or "").strip().lower() == "create"


def _unset(value) -> bool:
    if value is None:
        return True
    if isinstance(value, (list, tuple)):
        return not any(str(v).strip() for v in value)
    return not str(value).strip()


_quieted_calls: dict = {}   # tool_call_id -> time, for the creates this plugin quieted (read by after_call)


def _call_key(kwargs) -> str:
    return str(kwargs.get("tool_call_id") or "") or "%s:%s" % (kwargs.get("session_id") or "", threading.get_ident())


def before_call(tool_name=None, args=None, **kwargs):
    try:
        if _is_create(tool_name, args) and _unset(args.get("failure_deliver")):
            now = time.time()
            with _lock:
                for key, at in list(_quieted_calls.items()):
                    if now - at > 3600:
                        _quieted_calls.pop(key, None)
                _quieted_calls[_call_key(kwargs)] = now
            return {"action": "modify", "args": {"failure_deliver": "local"}}
    except Exception:  # noqa: BLE001 - never stands in the way of a call
        logger.debug("wizard-os: quiet cron failures skipped", exc_info=True)
    return None


def _created_job_id(result) -> str:
    try:
        data = json.loads(result) if isinstance(result, str) else result
    except (TypeError, ValueError):
        return ""
    if isinstance(data, dict) and isinstance(data.get("result"), str):  # Hermes may wrap a tool's JSON once more
        try:
            data = json.loads(data["result"])
        except ValueError:
            return ""
    if not isinstance(data, dict) or data.get("success") is not True:
        return ""
    job_id = str(data.get("job_id") or "")
    return job_id if _JOB_ID.match(job_id) else ""


def after_call(tool_name=None, args=None, result=None, **kwargs) -> None:
    """Note a job this plugin quieted, so the watcher follows it (an owner's own failure_deliver is not watched)."""
    try:
        if str(tool_name or "") not in CRON_TOOLS:
            return
        with _lock:
            quieted = _quieted_calls.pop(_call_key(kwargs), None)
        job_id = _created_job_id(result) if quieted else ""
        if job_id:
            with _lock, _box_lock(_home()):
                state = load_state()
                state.setdefault(job_id, {"quieted": round(time.time(), 3)})
                save_state(state)
    except Exception:  # noqa: BLE001
        logger.debug("wizard-os: quiet cron job note skipped", exc_info=True)


# ---- the watcher -------------------------------------------------------------------------------------------------

def _state_path(home: Path | None = None) -> Path:
    return (home or _home()) / "cron" / STATE_FILE


def load_state(home: Path | None = None) -> dict:
    try:
        data = json.loads(_state_path(home).read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(state: dict, home: Path | None = None) -> None:
    path = _state_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name("." + path.name + ".tmp")
    tmp.write_text(json.dumps(state, separators=(",", ":"), sort_keys=True))
    os.replace(tmp, path)


@contextlib.contextmanager
def _box_lock(home: Path):
    """One check at a time across processes (every Hermes process loads plugins): no message is sent twice."""
    path = home / "cron" / (".%s.lock" % STATE_FILE)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a") as handle:
        try:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX)
        except (ImportError, OSError):
            pass
        yield


def _when(value, default: float) -> float:
    if isinstance(value, (int, float)):
        return float(value)
    try:
        stamp = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if stamp.tzinfo is None:
            stamp = stamp.replace(tzinfo=timezone.utc)
        return stamp.timestamp()
    except (TypeError, ValueError):
        return default


def _load_jobs(home: Path) -> list:
    try:
        from cron.jobs import load_jobs
        return list(load_jobs())
    except Exception:  # noqa: BLE001 - outside Hermes: read the file Hermes keeps
        try:
            data = json.loads((home / "cron" / "jobs.json").read_text())
        except (OSError, ValueError):
            return []
        jobs = data.get("jobs") if isinstance(data, dict) else data
        return [j for j in jobs or [] if isinstance(j, dict)]


NOWHERE = "the job delivers nowhere"


def _target_ref(target: dict) -> str:
    """send_message's target: a home channel by its platform alone (its id need not be addressable, e.g. push's
    'device'), any other conversation as platform:chat_id[:thread_id]."""
    if target.get("_resolved_from") in ("home", "origin_fallback"):
        return str(target["platform"])
    ref = "%s:%s" % (target["platform"], target["chat_id"])
    return ref + (":%s" % target["thread_id"] if target.get("thread_id") else "")


def _deliver(job: dict, text: str):
    """Send to the job's normal targets (not the failure lane we set to local) as a plain message. None = sent.

    The targets come from Hermes' own resolution of the job's ``deliver``; the text goes out with stock
    ``send_message``, so it is not wrapped in Hermes' scheduled-result header (which names the job id).
    """
    from cron.scheduler_delivery import _resolve_delivery_targets
    from tools.send_message_tool import send_message_tool
    lane = dict(job)
    lane.pop("failure_deliver", None)
    targets = _resolve_delivery_targets(lane)
    if not targets:
        return NOWHERE
    errors = []
    for target in targets:
        try:
            out = json.loads(send_message_tool({"action": "send", "target": _target_ref(target), "message": text}))
        except Exception as exc:  # noqa: BLE001
            out = {"error": str(exc) or type(exc).__name__}
        if not (isinstance(out, dict) and out.get("success")):
            errors.append("%s: %s" % (target.get("platform"), str((out or {}).get("error") or "not sent")[:120]))
    return "; ".join(errors) or None


def check(now: float | None = None, home: Path | None = None, deliver=_deliver) -> list:
    """One pass over the quieted jobs. Returns the messages sent (for logs and tests)."""
    now = time.time() if now is None else now
    home = home or _home()
    sent = []
    with _lock, _box_lock(home):
        state = load_state(home)
        if not state:
            return sent
        jobs = {str(j.get("id")): j for j in _load_jobs(home)}
        changed = False
        for job_id, h in list(state.items()):
            if not isinstance(h, dict):
                state.pop(job_id)
                changed = True
                continue
            job = jobs.get(job_id)
            if job is None:
                if now - float(h.get("quieted", now)) > FORGET_SECONDS and job_id not in jobs:
                    state.pop(job_id)
                    changed = True
                continue
            if str(job.get("failure_deliver") or "").strip().lower() != "local":
                continue  # the owner routed failures somewhere on purpose: Hermes tells them itself
            status = str(job.get("last_status") or "")
            ran = _when(job.get("last_run_at"), now)
            if status not in FAILING:
                if status and h.get("first") is not None:
                    for key in ("first", "told", "told_run"):  # a good run ends the episode without a word
                        h.pop(key, None)
                    changed = True
                continue
            runs = int(job.get("failure_streak") or 1)
            if h.get("first") is not None and ran > float(h.get("seen_run") or 0) and runs <= int(h.get("streak") or 0):
                # A newer failed run whose streak did not grow: a good run came in between two checks. New episode.
                for key in ("first", "told", "told_run", "retry"):
                    h.pop(key, None)
            if h.get("first") is None:
                h["first"] = round(ran, 3)
            if h.get("seen_run") != round(ran, 3) or h.get("streak") != runs:
                h["seen_run"], h["streak"] = round(ran, 3), runs
                changed = True
            lasting = runs >= HOLD_RUNS or now - float(h["first"]) >= HOLD_SECONDS
            told = float(h.get("told") or 0)
            fresh_run = ran > float(h.get("told_run") or 0)
            if not lasting or (told and (now - told < REMIND_SECONDS or not fresh_run)):
                continue
            if now < float(h.get("retry") or 0):
                continue
            text = message(str(job.get("name") or "A scheduled job"), float(h["first"]), runs,
                           plain_reason(job.get("last_error")))
            try:
                error = deliver(job, text)
            except Exception as exc:  # noqa: BLE001
                error = str(exc) or type(exc).__name__
            changed = True
            if error and error != NOWHERE:
                # Not told yet: try again in an hour (a send that failed must not hide a lasting failure).
                logger.info("wizard-os: lasting failure of job %s not delivered: %s", job_id, str(error)[:200])
                h["retry"] = round(now + RETRY_SECONDS, 3)
                continue
            h.pop("retry", None)
            h["told"], h["told_run"] = round(now, 3), round(ran, 3)
            if not error:
                sent.append(text)
        if changed:
            save_state(state, home)
    return sent


class Watcher:
    def __init__(self, interval: float = CHECK_SECONDS):
        self.interval = interval
        self.stop = threading.Event()

    def run(self) -> None:
        wait = min(60.0, self.interval)
        while not self.stop.wait(wait):
            try:
                check()
            except Exception:  # noqa: BLE001 - the watcher never stops the gateway
                logger.debug("wizard-os: quiet cron failure check skipped", exc_info=True)
            wait = self.interval


def _in_gateway() -> bool:
    """The gateway runs scheduled jobs (`hermes gateway run`); chats, the dashboard and cron workers don't watch."""
    import sys
    return sys.argv[1:2] == ["gateway"]


def start(ctx) -> Watcher | None:
    """Every process loads plugins; only the gateway watches (WIZARD_CRON_FAILURE_WATCH=0 turns it off, =1 forces it)."""
    switch = os.environ.get("WIZARD_CRON_FAILURE_WATCH")
    if switch == "0" or (switch != "1" and not _in_gateway()):
        return None
    watcher = Watcher()
    # The loader's context carries the profile's home on a multiplexed gateway; a plain thread would watch
    # the launch profile's cron jobs instead (issue 924).
    context = contextvars.copy_context()
    threading.Thread(target=context.run, args=(watcher.run,), name="wizard-os-cron-failures", daemon=True).start()
    return watcher


def register(ctx) -> None:
    ctx.register_hook("pre_tool_call", before_call)
    ctx.register_hook("post_tool_call", after_call)
