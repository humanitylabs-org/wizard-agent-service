"""Scheduled runs that already told the owner (humanitylabs-org/notifications issue 39).

A watcher cron job calls the Notifications app's ``notify`` tool when its event happens and then ends with a short
log reply. The Notifications app relays every run's reply to the owner's inbox, so the owner got each event twice.
The app cannot see which session made a ``notify`` call (MCP calls carry no session or job id), but Hermes can: this
``post_tool_call`` hook notes, for a successful ``notify`` made inside a scheduled run, the job id and the time of
the call in ``<HERMES_HOME>/cron/wizard-notified/<job id>.jsonl``. That folder is inside the cron folder the
Notifications app already reads (read-only), and its relay then leaves that run's success reply out.

Only the job id, the session id and the time are written: no message text. Chat sessions, delegated children and
script-only jobs never write here, so an unrelated notification can never silence a scheduled run.
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from pathlib import Path

logger = logging.getLogger(__name__)

FOLDER = "wizard-notified"
KEEP_SECONDS = 14 * 86400
KEEP_LINES = 200
_CRON_SESSION = re.compile(r"^cron_(.+)_\d{8}_\d{6}$")
_JOB_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
# Hermes names an MCP tool mcp_<server>_<tool> (direct connection: mcp_notifications_notify) and the Wizard gateway
# names app tools <app prefix>__<tool> (mcp_wizard_notifications__notify / mcp__wizard__notifications__notify).
_NOTIFY_TOOL = re.compile(r"(?:^|_)notifications_+notify$")
_SENT = re.compile(r'\\*"sent\\*"\s*:\s*true')  # the tool's {"sent": true}, also inside Hermes' JSON-escaped wrap
_lock = threading.Lock()


def _home() -> Path:
    try:
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home())
    except Exception:  # noqa: BLE001
        return Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")


def cron_job_of(session_id) -> str:
    """The scheduled job this call runs inside, or '' (a chat, a delegated child, anything else)."""
    try:
        from cron.execution_identity import current_cron_execution
        execution = current_cron_execution()
        if execution is not None and execution.job_id:
            return str(execution.job_id)
    except Exception:  # noqa: BLE001 - older Hermes has no execution identity; the session id carries the job
        pass
    m = _CRON_SESSION.match(str(session_id or ""))
    return m.group(1) if m else ""


def is_notify(tool_name) -> bool:
    return bool(_NOTIFY_TOOL.search(str(tool_name or "").lower()))


def sent(result, status=None) -> bool:
    """Only a notification that really went out counts; a refused or failed call keeps the run's reply."""
    if status not in (None, "", "ok", "success"):
        return False
    return bool(_SENT.search(str(result or "")))


def record(job_id: str, session_id: str = "", at: float | None = None, home: Path | None = None) -> Path | None:
    if not _JOB_ID.match(job_id or ""):
        return None
    folder = (home or _home()) / "cron" / FOLDER
    path = folder / (job_id + ".jsonl")
    now = time.time() if at is None else at
    line = json.dumps({"at": round(now, 3), "session": str(session_id or "")[:200]}, separators=(",", ":"))
    with _lock:
        folder.mkdir(parents=True, exist_ok=True)
        try:
            kept = [x for x in path.read_text().splitlines() if _fresh(x, now)]
        except OSError:
            kept = []
        kept = (kept + [line])[-KEEP_LINES:]
        tmp = folder / ("." + job_id + ".tmp")
        tmp.write_text("\n".join(kept) + "\n")
        os.replace(tmp, path)
        _purge_stale(folder, now)
    return path


def _purge_stale(folder: Path, now: float) -> None:
    """Notes of jobs that were removed or stopped notifying go too, so the folder never outgrows 14 days."""
    for old in folder.glob("*.jsonl"):
        try:
            if now - old.stat().st_mtime >= KEEP_SECONDS:
                old.unlink()
        except OSError:
            pass


def _fresh(line: str, now: float) -> bool:
    try:
        return now - float(json.loads(line)["at"]) < KEEP_SECONDS
    except (ValueError, KeyError, TypeError):
        return False


def after_call(tool_name=None, args=None, result=None, session_id=None, status=None, **_kwargs) -> None:
    try:
        if not is_notify(tool_name) or not sent(result, status):
            return
        job = cron_job_of(session_id)
        if job:
            record(job, session_id or "")
    except Exception:  # noqa: BLE001 - a note that can't be written leaves the run's reply in place, never fails a call
        logger.debug("wizard-os: cron notify note skipped", exc_info=True)


def register(ctx) -> None:
    ctx.register_hook("post_tool_call", after_call)
