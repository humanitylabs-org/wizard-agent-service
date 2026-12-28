#!/usr/bin/env python3
"""The Android phone on this box's USB port, for the main agent (humanitylabs-org/wizard-os#1916).

A containerised agent has no adb, no USB device and no host shell. The Agent Service asks this helper instead, over the
socket it already has, and only while the owner's switch wizard/usb-phone is on (server/usb-phone.mjs checks it on every
call). It uses the box's own adb and adb server, so the phone keeps the pairing it has and host jobs that drive the same
phone keep working next to it.

There is no way to run a free command here, on the box or on the phone: only the fixed actions below. A named job is a
command the owner wrote on the box in ~/.config/wizard-usb-phone/jobs.json (docs/USB_PHONE.md); no container mounts that
folder, and a caller can only start a job by its name. Screen text and typed text are never logged.
"""
from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import socket
import stat
import subprocess
import sys
import threading
import time
import xml.etree.ElementTree as ET
from pathlib import Path

ACTIONS = ("state", "screen", "input", "open", "job")
KEYS = {"back": 4, "home": 3, "enter": 66, "delete": 67, "tab": 61, "recents": 187, "wake": 224, "sleep": 223,
        "up": 19, "down": 20, "left": 21, "right": 22, "page_up": 92, "page_down": 93, "escape": 111}
SERIAL = re.compile(r"[A-Za-z0-9._:-]{1,100}")
PACKAGE = re.compile(r"[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+")
JOB = re.compile(r"[a-z][a-z0-9-]{0,40}")
MAX_ELEMENTS, MAX_LABEL, MAX_TYPE, MAX_XY = 400, 500, 1000, 20000
LOG_TAIL = 4000
ADB_PLACES = (".local/bin/adb", "bin/adb", "platform-tools/adb", "Android/Sdk/platform-tools/adb")
SCREEN_FILE = "/data/local/tmp/wizard-ui.xml"
ADB_UNIT = "wizard-usb-phone-adb"


class PhoneError(Exception):
    def __init__(self, code: str, status: int = 409):
        super().__init__(code)
        self.code, self.status = code, status


def bad() -> PhoneError:
    return PhoneError("invalid_payload", 400)


def whole(value, low: int, high: int) -> int:
    if type(value) is not int or not low <= value <= high:
        raise bad()
    return value


def find_adb(home: Path) -> str:
    found = shutil.which("adb") or next((str(home / p) for p in ADB_PLACES if os.access(home / p, os.X_OK)), "")
    if not found:
        raise PhoneError("adb_missing", 503)
    return found


def parse_devices(text: str) -> list[dict]:
    """`adb devices -l` as rows. A phone adb may not open reads "no permissions (...)"."""
    out = []
    for line in text.splitlines():
        m = re.match(r"(\S+)\s+(no permissions|\S+)(.*)$", line)
        if not m or line.startswith(("List of", "*", "adb ")):
            continue
        model = re.search(r"\bmodel:(\S+)", m.group(3))
        out.append({"serial": m.group(1), "state": {"device": "ready", "no permissions": "no_permission"}.get(m.group(2), m.group(2)),
                    "model": model.group(1).replace("_", " ") if model else ""})
    return out


def parse_screen(xml: str) -> dict:
    """uiautomator's XML as a short list: what is written, what can be tapped, and where. Password text is left out."""
    try:
        root = ET.fromstring(xml[xml.index("<?xml"):xml.rindex(">") + 1])
    except (ValueError, ET.ParseError):
        raise PhoneError("screen_unreadable") from None
    elements, package = [], ""
    for node in root.iter("node"):
        a = node.attrib
        package = package or a.get("package", "")
        box = re.fullmatch(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]", a.get("bounds", ""))
        if not box:
            continue
        x1, y1, x2, y2 = map(int, box.groups())
        secret = a.get("password") == "true"
        row = {"text": "" if secret else a.get("text", "")[:MAX_LABEL], "label": a.get("content-desc", "")[:MAX_LABEL],
               "id": a.get("resource-id", "").rsplit("/", 1)[-1]}
        flags = [name for name, on in (("tap", a.get("clickable") == "true"), ("type", a.get("class", "").endswith("EditText")),
                                       ("scroll", a.get("scrollable") == "true"), ("checked", a.get("checked") == "true"),
                                       ("focused", a.get("focused") == "true"), ("password", secret)) if on]
        if x2 <= x1 or y2 <= y1 or not (row["text"] or row["label"] or flags):
            continue
        elements.append({**{k: v for k, v in row.items() if v}, "x": (x1 + x2) // 2, "y": (y1 + y2) // 2,
                         **({"can": flags} if flags else {})})
    return {"app": package, "elements": elements[:MAX_ELEMENTS], "more": max(0, len(elements) - MAX_ELEMENTS)}


class UsbPhone:
    def __init__(self, home: Path | None = None):
        self.home = Path(home or Path.home())
        self.jobs_file = self.home / ".config/wizard-usb-phone/jobs.json"
        self.state_dir = self.home / ".local/state/wizard-usb-phone"
        self.lock = threading.Lock()   # one action at a time: two callers never tap over each other

    def handle(self, action: str, payload: dict) -> dict:
        if action not in ACTIONS or not isinstance(payload, dict):
            raise bad()
        if action == "job":
            return self.job(payload)
        if not self.lock.acquire(timeout=30):
            raise PhoneError("phone_busy")
        try:
            return getattr(self, action)(payload)
        finally:
            self.lock.release()

    # ---- adb ----
    def _run(self, argv: list[str], timeout: int = 30, script: str = "") -> subprocess.CompletedProcess:
        try:
            return subprocess.run(argv, input=script, capture_output=True, text=True, errors="replace", timeout=timeout)
        except subprocess.TimeoutExpired:
            raise PhoneError("phone_timeout", 504) from None
        except OSError:
            raise PhoneError("adb_failed", 502) from None

    def _ensure_server(self, adb: str) -> None:
        """Start adb's server in its own unit when none runs: as this helper's child it would die with every helper
        restart (each WizardOS update), under a host job that is using it."""
        if os.environ.get("ADB_SERVER_SOCKET"):
            return
        port = int(os.environ.get("ANDROID_ADB_SERVER_PORT") or 5037)

        def up() -> bool:
            with socket.socket() as s:
                s.settimeout(1)
                return s.connect_ex(("127.0.0.1", port)) == 0
        if up():
            return
        self._run(["systemd-run", "--user", "--quiet", "--collect", f"--unit={ADB_UNIT}", adb, "-P", str(port), "nodaemon", "server"])
        for _ in range(50):
            if up():
                time.sleep(1)   # the server lists USB phones a moment after it opens its port
                return
            time.sleep(0.1)
        raise PhoneError("adb_failed", 502)

    def devices(self) -> tuple[str, list[dict]]:
        adb = find_adb(self.home)
        self._ensure_server(adb)
        done = self._run([adb, "devices", "-l"])
        if done.returncode:
            raise PhoneError("adb_failed", 502)
        return adb, parse_devices(done.stdout)

    def _phone(self, payload: dict) -> list[str]:
        """The adb prefix for the one phone meant: the named one, or the only one attached."""
        wanted = payload.get("phone")
        if wanted is not None and not (isinstance(wanted, str) and SERIAL.fullmatch(wanted)):
            raise bad()
        adb, rows = self.devices()
        rows = [r for r in rows if wanted in (None, r["serial"])]
        if not rows:
            raise PhoneError("no_phone")
        ready = [r for r in rows if r["state"] == "ready"]
        if not ready:
            state = rows[0]["state"]
            raise PhoneError(f"phone_{state}" if state in ("unauthorized", "offline", "no_permission") else "phone_not_ready")
        if len(ready) > 1:
            raise PhoneError("several_phones")
        return [adb, "-s", ready[0]["serial"]]

    def _shell(self, phone: list[str], command: str, timeout: int = 30) -> str:
        """Run one of the fixed commands on the phone. It goes over stdin, so typed text is never in the process list."""
        done = self._run([*phone, "shell", "sh"], timeout, command + "\n")
        if done.returncode:
            raise PhoneError("phone_refused")
        return done.stdout

    # ---- actions ----
    def state(self, payload: dict) -> dict:
        adb, rows = self.devices()
        for row in rows:
            if row["state"] != "ready":
                continue
            phone = [adb, "-s", row["serial"]]
            power = self._shell(phone, "dumpsys power; dumpsys battery")
            window = self._shell(phone, "dumpsys window")
            level = re.search(r"^\s*level: (\d+)", power, re.M)
            focus = re.search(r"mCurrentFocus=Window\{\S+ \S+ ([A-Za-z][\w.]*)/", window)
            size = re.findall(r"(\d+)x(\d+)", self._shell(phone, "wm size"))
            row.update({"android": self._shell(phone, "getprop ro.build.version.release").strip()[:20],
                        "screen_on": bool(re.search(r"mWakefulness=Awake|Display Power: state=ON", power)),
                        "locked": bool(re.search(r"mDreamingLockscreen=true|isStatusBarKeyguard=true|mShowingLockscreen=true", window)),
                        "battery": int(level.group(1)) if level else None, "app": focus.group(1)[:200] if focus else ""})
            if size:
                row["width"], row["height"] = map(int, size[-1])   # an override size comes after the physical one
            if payload.get("apps") is True:
                listed = self._shell(phone, "pm list packages -3")
                row["apps"] = sorted(line[8:].strip() for line in listed.splitlines() if line.startswith("package:"))[:500]
        return {"phones": rows}

    def screen(self, payload: dict) -> dict:
        phone = self._phone(payload)
        for _ in range(3):   # uiautomator gives up on a screen that moves, often only for a moment
            xml = self._shell(phone, f"uiautomator dump {SCREEN_FILE} >/dev/null 2>&1; cat {SCREEN_FILE} 2>/dev/null; rm -f {SCREEN_FILE}", 60)
            if xml.strip():
                break
        else:
            raise PhoneError("screen_moving")
        return parse_screen(xml)

    def input(self, payload: dict) -> dict:
        action = payload.get("action")
        if action == "tap":
            commands = [f"input tap {whole(payload.get('x'), 0, MAX_XY)} {whole(payload.get('y'), 0, MAX_XY)}"]
        elif action == "swipe":
            points = " ".join(str(whole(payload.get(k), 0, MAX_XY)) for k in ("x", "y", "to_x", "to_y"))
            commands = [f"input swipe {points} {whole(payload.get('ms', 300), 50, 5000)}"]
        elif action == "key":
            if payload.get("key") not in KEYS:
                raise bad()
            commands = [f"input keyevent {KEYS[payload['key']]}"]
        elif action == "type":
            text = payload.get("text")
            if not isinstance(text, str) or not 0 < len(text) <= MAX_TYPE:
                raise bad()
            if not re.fullmatch(r"[ -~]+", text):
                raise PhoneError("text_not_typeable", 400)   # Android's `input text` drops or crashes on anything else
            # Android silently drops keys that wait over 10 s, so long text goes in short parts. `input text` reads %s as
            # a space, so a real "%s" is split too.
            parts = re.findall(r"(?:%(?!s)|[^%]){1,40}%?|%", text)
            commands = [f"input text {shlex.quote(part.replace(' ', '%s'))}" for part in parts]
        else:
            raise bad()
        self._shell(self._phone(payload), " && ".join(commands), 120)
        return {"ok": True}

    def open(self, payload: dict) -> dict:
        app = payload.get("app")
        if not isinstance(app, str) or len(app) > 200 or not PACKAGE.fullmatch(app):
            raise bad()
        phone = self._phone(payload)
        found = self._shell(phone, "cmd package resolve-activity --brief -a android.intent.action.MAIN "
                            f"-c android.intent.category.LAUNCHER {app} || true").split()
        activity = found[-1] if found else ""
        if not activity.startswith(f"{app}/") or not re.fullmatch(r"[A-Za-z0-9_./$]+", activity):
            raise PhoneError("app_not_found", 404)
        self._shell(phone, f"am start -n {shlex.quote(activity)}")
        return {"ok": True, "app": app}

    # ---- named jobs ----
    def jobs(self) -> dict:
        """The owner's jobs. A file someone else could have written is refused, never run."""
        try:
            for path in (self.jobs_file.parent, self.jobs_file):
                info = path.lstat()
                if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o022 or stat.S_ISLNK(info.st_mode):
                    raise PhoneError("jobs_file_unsafe")
            listed = json.loads(self.jobs_file.read_text())["jobs"]
            for name, job in listed.items():
                run, minutes = job["run"], job.get("timeout_minutes", 120)
                if not (JOB.fullmatch(name) and isinstance(run, list) and run and all(isinstance(a, str) and a for a in run)
                        and os.path.isabs(run[0]) and type(minutes) is int and 1 <= minutes <= 1440):
                    raise ValueError(name)
            return listed
        except FileNotFoundError:
            return {}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            raise PhoneError("jobs_file_invalid") from None

    def _job_row(self, name: str, job: dict) -> dict:
        row = {"job": name, "about": str(job.get("about", ""))[:300], "status": "never_run"}
        running = self._run(["systemctl", "--user", "is-active", f"wizard-phone-job-{name}.service"]).stdout.strip() in ("active", "activating")
        try:
            last = json.loads((self.state_dir / f"{name}.json").read_text())
        except (OSError, ValueError):
            last = {}
        if running:
            row["status"] = "running"
        elif last:
            code = last.get("exit")
            row["status"] = "stopped" if code is None else "done" if code == 0 else "failed"
        return {**row, **{k: last[k] for k in ("started_at", "finished_at", "exit") if k in last}}

    def job(self, payload: dict) -> dict:
        jobs, action, name = self.jobs(), payload.get("action"), payload.get("job")
        if action == "list":
            return {"jobs": [self._job_row(n, j) for n, j in sorted(jobs.items())]}
        if action not in ("start", "status") or not isinstance(name, str):
            raise bad()
        name = next((known for known in jobs if known == name), None)   # from here on the owner's own spelling
        if name is None:
            raise PhoneError("job_not_found", 404)
        if action == "start":
            with self.lock:
                if self._job_row(name, jobs[name])["status"] == "running":
                    raise PhoneError("job_running")
                # Its own unit: it outlives a helper restart, and systemd refuses a second copy.
                started = self._run(["systemd-run", "--user", "--quiet", "--collect", f"--unit=wizard-phone-job-{name}",
                                     "-p", f"RuntimeMaxSec={jobs[name].get('timeout_minutes', 120) * 60}", "-p", "UMask=0077",
                                     f"--working-directory={self.home}", sys.executable, str(Path(__file__).resolve()), "run-job", name])
            if started.returncode:
                raise PhoneError("job_not_started", 502)
            return {"job": name, "status": "running"}
        try:
            with open(self.state_dir / f"{name}.log", "rb") as kept:   # only its end: a job may write gigabytes
                kept.seek(max(0, os.fstat(kept.fileno()).st_size - LOG_TAIL))
                log = kept.read(LOG_TAIL).decode(errors="replace")
        except OSError:
            log = ""
        return {**self._job_row(name, jobs[name]), "output": log}

    def run_job(self, name: str) -> int:
        """Inside the job's own unit: run the owner's command, keep its output and how it ended."""
        run = self.jobs()[name]["run"]
        self.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        record = {"started_at": int(time.time())}

        def save() -> None:
            tmp = self.state_dir / f"{name}.json.tmp"
            tmp.write_text(json.dumps(record))
            tmp.replace(self.state_dir / f"{name}.json")
        with open(self.state_dir / f"{name}.log", "wb") as log:
            save()
            try:
                code = subprocess.run(run, stdin=subprocess.DEVNULL, stdout=log, stderr=log).returncode
            except OSError as error:
                log.write(f"could not start: {error.strerror}\n".encode())
                code = 127
        record.update(finished_at=int(time.time()), exit=code)
        save()
        return code


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] != "run-job":
        raise SystemExit("usage: usb_phone.py run-job <name>")
    raise SystemExit(UsbPhone().run_job(sys.argv[2]))
