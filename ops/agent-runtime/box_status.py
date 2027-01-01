#!/usr/bin/env python3
"""What this box runs, read-only, for every agent (humanitylabs-org/wizard-agent-service#1063).

An agent in a container can't see its own box: not the WizardOS release, not whether an update finished, not an app's
health. The Agent Service asks this helper instead, over the socket it already has, and only while the owner's switch
wizard/box-status is on (server/box-status.mjs checks it on every call, and which apps an agent may read).

Nothing here changes the box, and no text of a caller reaches a command, a path or a file: an app or log name is looked
up in the list this helper made itself, and the Docker calls are `ps`, `inspect` and `logs` only. Log lines are
redacted here (log_redact.py), before they leave the host; they are never logged.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.request
from pathlib import Path

from log_redact import clean, redact, secret_values

ACTIONS = ("status", "apps", "logs")
APP = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
# The update logs on the host: the name an agent uses -> the file WizardOS writes in its own folder.
UPDATE_LOGS = {"wizardos-update": "install.log", "hermes-restart": "hermes-restart.log"}
APP_MANAGER = "app-manager"            # the App Manager's container: installs, updates and starts of every app
APP_MANAGER_CONTAINER = "runtipi"
# Apps that run the main agent or its chats: their logs are kind `core`, which only the main agent may read.
CORE_SLOTS = {"agent-service", "shell"}
CORE_APPS = {"hermes-agent", "wizard-shell"}
DEFAULT_LINES, MAX_LINES = 100, 500
MAX_LINE, MAX_TEXT, MAX_FILE = 2000, 60_000, 512 * 1024


class BoxError(Exception):
    """A short symbolic code for the Agent Service."""

    def __init__(self, code: str, status: int = 409):
        super().__init__(code)
        self.code, self.status = code, status


def read_json(path: Path) -> dict:
    try:
        doc = json.loads(path.read_text())
    except (OSError, ValueError):
        return {}
    return doc if isinstance(doc, dict) else {}


def host(disk: Path, proc: Path = Path("/proc")) -> dict:
    """Uptime, load, memory and the disk the apps live on."""
    memory = {}
    for line in (proc / "meminfo").read_text().splitlines():
        key, _, rest = line.partition(":")
        memory[key] = int((rest.split() or ["0"])[0]) * 1024
    total, free = memory.get("MemTotal", 0), memory.get("MemAvailable", 0)
    gb = lambda n: round(n / 1024 ** 3, 1)  # noqa: E731
    used = shutil.disk_usage(next(d for d in (disk, *disk.absolute().parents) if d.exists()))
    return {"uptime_seconds": int(float((proc / "uptime").read_text().split()[0])),
            "load": [float(n) for n in (proc / "loadavg").read_text().split()[:3]], "cpus": os.cpu_count(),
            "memory": {"total_gb": gb(total), "available_gb": gb(free), "percent_used": round(100 * (total - free) / total) if total else None},
            "disk": {"total_gb": gb(used.total), "free_gb": gb(used.free),
                     "percent_used": round(100 * used.used / (used.used + used.free)) if used.used + used.free else None}}


def app_health(containers: list[dict], stopped: bool) -> str:
    """One word for an app from its containers. A helper container that finished cleanly says nothing."""
    live = [c for c in containers if c["state"] not in ("exited", "created", "dead")]
    if not live:
        return "stopped" if stopped else "down" if containers else "not running"
    if any(c["state"] == "restarting" for c in live):
        return "restarting"
    if any(c["health"] == "unhealthy" for c in live) or any(c["exit_code"] for c in containers if c not in live):
        return "unhealthy"
    if any(c["health"] == "starting" for c in live):
        return "starting"
    return "healthy" if any(c["health"] == "healthy" for c in live) else "running"


class BoxStatus:
    def __init__(self, docker_cmd, home: Path | None = None, disk: Path | None = None, port: int = 7790):
        """`docker_cmd(args)` -> the argv that runs docker for this user (agent_runtime.docker_cmd). `home`: the
        WizardOS folder; `disk`: a folder on the disk the apps use; `port`: the App Manager's own API."""
        self.docker_cmd = docker_cmd
        self.home = Path(home or os.environ.get("WIZARD_OS_HOME") or Path.home() / ".wizard-os")
        self.disk, self.port = Path(disk or self.home), port
        self.lock = threading.Lock()   # one reading at a time: a busy agent never piles up Docker calls

    def handle(self, action: str, payload: dict) -> dict:
        if action not in ACTIONS or not isinstance(payload, dict) or (action != "logs" and payload):
            raise BoxError("invalid_payload", 400)
        if not self.lock.acquire(timeout=60):
            raise BoxError("box_busy")
        try:
            return self.logs(payload) if action == "logs" else getattr(self, action)()
        finally:
            self.lock.release()

    # ---- box_status ----
    def _updates(self) -> dict:
        """The App Manager's own answer, the one Settings shows; {} while it is down."""
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/api/updates", timeout=20) as answer:  # noqa: S310
                doc = json.loads(answer.read(1024 * 1024))
        except (OSError, ValueError):
            return {}
        return doc if isinstance(doc, dict) else {}

    def status(self) -> dict:
        up = self._updates()
        run, receipt = read_json(self.home / "install-status.json"), read_json(self.home / "release.json")
        # While the App Manager is down (often just then an update is running) its files still say what is installed.
        installed = up["installed"] if "installed" in up else receipt.get("release") if receipt.get("status") in ("pinned", "drift") else None
        raw = str(run.get("state") or "")
        queued = up.get("when_idle") or up.get("host_pending")
        waiting = up.get("waiting_for") if isinstance(up.get("waiting_for"), list) else []
        failed = up.get("failed") is True or raw == "failed" or receipt.get("status") in ("install-failed", "mismatch")
        interrupted = up.get("interrupted") is True or raw == "interrupted"
        if raw in ("needs_owner", "needs_admin"):
            state = "waiting for the owner"
        elif up.get("installing") is True or (not up and raw == "running"):
            state = "installing"
        else:
            state = "queued" if queued else "failed" if failed else "interrupted" if interrupted else "idle"
        reason = up.get("failure_reason") or run.get("failure_reason") or run.get("message")
        known = self._known_secrets()
        say = lambda value: redact(clean(str(value)), known)[:600] if value else None  # noqa: E731
        return {
            "wizardos": {"installed": installed, "channel": up.get("channel") or read_json(self.home / "updates.json").get("channel") or "latest",
                         "latest_available": up.get("latest"), "update_available": up.get("update_available"),
                         "installed_by_hand": receipt.get("status") == "unpinned"},
            "update": {"state": state, "step": say(run.get("step")) if state in ("installing", "waiting for the owner") else None,
                       "queued_for": say(queued.get("target")) if isinstance(queued, dict) else None,
                       # What the next update would cut off. Kinds only: a name can be the title of somebody's chat.
                       "waiting_for": sorted({str(row.get("kind")) for row in waiting if isinstance(row, dict)}),
                       "last_run": {"state": raw, "started_at": run.get("started_at"), "updated_at": run.get("updated_at")} if raw else None,
                       "last_failure": say(reason) if failed or interrupted else None},
            "app_manager_answers": bool(up),
            "box": host(self.disk),
        }

    # ---- box_apps ----
    def _docker(self, args: list[str], timeout: int = 30, partly: bool = False) -> tuple[str, str]:
        """stdout and stderr. `partly`: what docker did print counts, though one of the containers asked for is gone."""
        try:
            run = subprocess.run(self.docker_cmd(args), capture_output=True, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired):
            raise BoxError("docker_unavailable", 503) from None
        if run.returncode and not (partly and run.stdout.lstrip().startswith(b"[")):
            raise BoxError("docker_unavailable", 503)
        # Decoded here: text=True would turn a progress bar's bare \r into a new line.
        return run.stdout.decode("utf-8", "replace"), run.stderr.decode("utf-8", "replace")

    def _containers(self) -> dict[str, list[dict]]:
        """Every container by its compose project, with what docker inspect says (the environment stays in here)."""
        ids = self._docker(["ps", "-aq", "--filter", "label=com.docker.compose.project"])[0].split()
        out: dict[str, list[dict]] = {}
        if not ids:
            return out
        for c in json.loads(self._docker(["inspect", *ids], partly=True)[0]):
            config, state = c.get("Config") or {}, c.get("State") or {}
            labels = config.get("Labels") or {}
            row = {"id": c["Id"], "name": str(c.get("Name") or "").lstrip("/"), "env": config.get("Env") or [],
                   "show": {"service": labels.get("com.docker.compose.service") or "", "image": config.get("Image") or "",
                            "state": state.get("Status") or "unknown", "health": (state.get("Health") or {}).get("Status") or "no check",
                            "restart_count": int(c.get("RestartCount") or 0), "exit_code": int(state.get("ExitCode") or 0),
                            "started_at": state.get("StartedAt") or None}}
            out.setdefault(labels.get("com.docker.compose.project") or "", []).append(row)
        return out

    def _installed(self) -> list[dict]:
        rows = read_json(self.home / "apps.json").get("apps")
        return [a for a in rows if isinstance(a, dict) and APP.fullmatch(str(a.get("id") or ""))] if isinstance(rows, list) else []

    @staticmethod
    def _who(app: dict) -> dict:
        """What the Agent Service needs to decide who may see this app (server/box-status.mjs): it keeps the rules."""
        agent = app["id"] not in CORE_APPS and (app["id"].startswith("agent-") or "agent" in (app.get("type"), app.get("category")))
        return {"agent": agent, "privacy": app.get("privacy"), "provides": app.get("provides") or [],
                "grantable": bool(app.get("view") or app.get("mcp"))}

    @staticmethod
    def _of(app: dict, containers: dict[str, list[dict]]) -> list[dict]:
        name, _, store = str(app.get("urn") or "").partition(":")
        return containers.get(f"{name or app['id']}_{store or 'wizardapps'}", [])

    def apps(self) -> dict:
        containers, out = self._containers(), []
        for app in self._installed():
            own = [c["show"] for c in self._of(app, containers)]
            out.append({"id": app["id"], "name": str(app.get("name") or app["id"]), "version": str(app.get("version") or ""),
                        "health": app_health(own, app.get("status") == "stopped"), "restart_count": sum(c["restart_count"] for c in own),
                        "containers": own, "who": self._who(app)})
        return {"apps": out}

    # ---- box_logs ----
    def _allowed(self) -> dict[str, dict]:
        """The fixed list: name -> {kind, app?}. An agent's own container is never in it: its log can hold its chats."""
        out = {name: {"kind": "update"} for name in UPDATE_LOGS}
        out[APP_MANAGER] = {"kind": "core"}
        for app in self._installed():
            if self._who(app)["agent"] or app["id"] in out:
                continue
            core = app["id"] in CORE_APPS or CORE_SLOTS & set(app.get("provides") or [])
            out[app["id"]] = {"kind": "core" if core else "app", "app": app}
        return out

    def _known_secrets(self) -> list[str]:
        """WizardOS's own keys on this box, so each is removed from a log as it is, whatever stands around it."""
        found: list[str] = []
        for path in (self.home / "api-token", self.home / "mcp-token", self.home / "agent-runtime" / "token"):
            try:
                found.append(path.read_text().strip())
            except (OSError, ValueError):
                pass
        folder = self.home / "secrets"
        for path in sorted(folder.glob("*.json")) if folder.is_dir() else []:
            found += secret_values(read_json(path), every=True)
        return [value for value in found if len(value) >= 8]

    def _file_lines(self, path: Path, lines: int) -> list[str]:
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            raise BoxError("log_empty", 404) from None
        except OSError:
            raise BoxError("log_unreadable") from None
        with os.fdopen(fd, "rb") as f:
            start = max(0, os.fstat(fd).st_size - MAX_FILE)
            f.seek(start)
            text = f.read(MAX_FILE).decode("utf-8", "replace")
        rows = text.splitlines()[1 if start else 0:]
        return redact("\n".join(clean(row) for row in rows), self._known_secrets()).split("\n")[-lines:] if rows else []

    def _container_lines(self, containers: list[dict], lines: int) -> tuple[list[str], list[str]]:
        """The last lines of an app's containers together, oldest first, and the containers docker gave no log of."""
        known, merged, unread = self._known_secrets(), [], []
        for c in containers:
            name, stamps, texts = c["show"]["service"] or c["name"], [], []
            try:
                streams = self._docker(["logs", "--timestamps", "--tail", str(lines), c["id"]], timeout=60)
            except BoxError:   # replaced while it looked, or its log driver can't be read: the others still count
                unread.append(name)
                continue
            for stream in streams:
                for raw in stream.split("\n"):
                    stamp, _, text = raw.partition(" ")
                    if re.match(r"\d{4}-\d\d-\d\dT", stamp):
                        stamps.append(stamp)
                        texts.append(clean(text.rstrip("\r").replace("\r", " ")))
            secrets = known + secret_values(dict(e.split("=", 1) for e in c["env"] if "=" in e))
            tag = f"{name}: " if len(containers) > 1 else ""
            # Redacted as one text, so a key printed over several lines goes as a whole; the line count stays the same.
            merged += [(stamp, f"{stamp[:19]}Z {tag}{text}") for stamp, text in zip(stamps, redact("\n".join(texts), secrets).split("\n"))]
        if len(unread) == len(containers):
            raise BoxError("docker_unavailable", 503)
        return [text for _, text in sorted(merged, key=lambda row: row[0])][-lines:], unread

    def logs(self, payload: dict) -> dict:
        allowed = self._allowed()
        if set(payload) - {"log", "lines"}:
            raise BoxError("invalid_payload", 400)
        if "log" not in payload:
            return {"logs": [{"name": name, "kind": row["kind"], **({"who": self._who(row["app"])} if "app" in row else {})} for name, row in allowed.items()]}
        name, lines = payload["log"], payload.get("lines", DEFAULT_LINES)
        if not isinstance(name, str) or type(lines) is not int or not 1 <= lines <= MAX_LINES:
            raise BoxError("invalid_payload", 400)
        found, unread = allowed.get(name), []
        if not found:
            raise BoxError("log_not_found", 404)
        if name in UPDATE_LOGS:
            rows = self._file_lines(self.home / UPDATE_LOGS[name], lines)
        else:
            containers = self._containers()
            own = self._of(found["app"], containers) if "app" in found else \
                [c for c in containers.get("runtipi", []) if c["name"] == APP_MANAGER_CONTAINER]
            if not own:
                raise BoxError("log_empty", 404)
            rows, unread = self._container_lines(own, lines)
        kept, size = [], 0
        for row in reversed([r if len(r) <= MAX_LINE else r[:MAX_LINE] + " [cut]" for r in rows]):   # the newest lines win
            size += len(row) + 1
            if size > MAX_TEXT:
                break
            kept.append(row)
        return {"log": name, "kind": found["kind"], "lines": kept[::-1], "left_out": len(rows) - len(kept), **({"not_read": unread} if unread else {})}
