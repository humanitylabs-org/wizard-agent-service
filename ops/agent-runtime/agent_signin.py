#!/usr/bin/env python3
"""Small helpers that run beside an access-level agent (agent_access.py), from the agent's own image (issue 1089).

An agent on its own Linux account can't read the box's sign-ins, and should not hold them. Each of these does one job
and runs as its own container, never inside the agent's:

    sync             once, before every start: the files the Agent Service manages into the agent's home, and the home
                     to the agent's account. No network.
    claude-login     keeps a copy of the Claude app's current access token (never the refresh token) where the agent
                     reads it. No network. The reading and checking is the vendored claude-init.py, given as argv[2].
    chatgpt-login    the same for the ChatGPT sign-in the main Hermes holds, for `chatgpt` below. No network.
    chatgpt          passes the agent's ChatGPT requests on with that token, to chatgpt.com only. The agent never sees
                     the token.

Sent to Python with -c, so an update of the helper's folder never takes a running container's script away.
"""
import base64
import http.client
import itertools
import json
import os
import re
import shutil
import socket
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

EVERY_S = 2
CHATGPT_HOST = "chatgpt.com"
RELAY_NAME = "chatgpt-relay"   # its alias on the agent's own network alone
CHATGPT_BASE = "/backend-api/codex"
CHATGPT_PATH = re.compile(r"/codex(/(?:responses(?:/compact)?|models))(\?[A-Za-z0-9_.=&-]{0,200})?")
CHATGPT_HEADERS = {"content-type", "accept", "user-agent", "originator", "openai-beta", "session_id", "session-id",
                   "x-client-request-id", "version"}
MAX_BODY = 64 * 1024 * 1024
LOGIN = Path("/run/login")


# ---------------------------------------------------------------- the agent's home

def sync(managed: Path, home: Path, uid: int, gid: int) -> None:
    """The agent is stopped and controlled this folder before, so nothing in it is trusted: every item is built in a
    fresh private folder, and whatever lies in its place (a link, a file where a folder goes) is moved out first."""
    first = home.lstat().st_uid != uid
    work = Path(tempfile.mkdtemp(prefix=".wizard-sync.", dir=home))
    number = itertools.count()
    aside = lambda path: path.rename(work / f"old-{next(number)}") if os.path.lexists(path) else None   # noqa: E731
    try:
        for item in sorted(managed.rglob("*")):
            rel = item.relative_to(managed)
            # A folder two levels down (skills/supervisor) is replaced whole; what is above it is shared with the agent.
            if item.is_symlink() or len(rel.parts) > 2 or (item.is_dir() and len(rel.parts) == 1):
                continue
            if len(rel.parts) == 2:
                parent = home / rel.parts[0]
                if parent.is_symlink() or not parent.is_dir():
                    aside(parent)
                parent.mkdir(mode=0o700, exist_ok=True)
                os.chown(parent, uid, gid, follow_symlinks=False)
            fresh, target = work / f"new-{next(number)}", home / rel
            if item.is_dir():
                shutil.copytree(item, fresh, symlinks=True)
            else:
                shutil.copyfile(item, fresh)
                fresh.chmod(0o600)
            own(fresh, uid, gid)
            aside(target)
            fresh.rename(target)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    if first:   # a home another account owned before (an agent from before the separate accounts)
        own(home, uid, gid)
    home.chmod(0o700)


def own(path: Path, uid: int, gid: int) -> None:
    """The top last: a run cut off half-way leaves the old owner there, and the next one starts over."""
    if path.is_dir() and not path.is_symlink():
        for folder, dirs, files in os.walk(path):
            for name in dirs + files:
                os.chown(os.path.join(folder, name), uid, gid, follow_symlinks=False)
    os.chown(path, uid, gid, follow_symlinks=False)


# ---------------------------------------------------------------- sign-ins

def publish(value, name: str, uid: int, gid: int, login: Path = LOGIN) -> None:
    """`value` as the file `name`, or no file at all when there is no usable sign-in."""
    target = login / name
    if value is None:
        target.unlink(missing_ok=True)
        return
    text = json.dumps(value)
    try:
        if target.read_text() == text:
            return
    except OSError:
        pass
    fd, fresh = tempfile.mkstemp(prefix=".login-", dir=login)
    with os.fdopen(fd, "w") as out:
        out.write(text)
        os.fchown(out.fileno(), uid, gid)
        os.fchmod(out.fileno(), 0o600)
    os.replace(fresh, target)


def claims(token: str) -> dict:
    part = token.split(".")[1]
    value = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
    return value if isinstance(value, dict) else {}


def chatgpt_login(store: dict, now: float) -> dict | None:
    """The main Hermes's current ChatGPT access token: its own sign-in first, then the accounts beside it."""
    own_row = ((store.get("providers") or {}).get("openai-codex") or {}).get("tokens") or {}
    pool = (store.get("credential_pool") or {}).get("openai-codex") or []
    rows = [own_row] + sorted((r for r in pool if isinstance(r, dict) and r.get("last_status") not in ("dead", "exhausted")),
                              key=lambda r: r.get("priority") if isinstance(r.get("priority"), int) else 0)
    for row in rows:
        token = row.get("access_token")
        try:
            facts = claims(token)
            if facts["exp"] > now + 30 and all(33 <= ord(c) <= 126 for c in token):
                account = (facts.get("https://api.openai.com/auth") or {}).get("chatgpt_account_id")
                return {"token": token, "account": account if isinstance(account, str) else ""}
        except (AttributeError, IndexError, KeyError, TypeError, ValueError):
            continue
    return None


def keep(read, name: str, uid: int, gid: int) -> None:
    os.chown(LOGIN, uid, gid)
    while True:
        try:
            value = read()
        except Exception:  # noqa: BLE001  (signed out, expired, half written: no sign-in, never an old one)
            value = None
        publish(value, name, uid, gid)
        time.sleep(EVERY_S)


# ---------------------------------------------------------------- ChatGPT requests

class ChatGPT(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    login = LOGIN / "chatgpt.json"
    connect = staticmethod(lambda: http.client.HTTPSConnection(CHATGPT_HOST, timeout=600))

    def log_message(self, *args):   # paths and bodies are the owner's
        pass

    def refuse(self, status: int, message: str) -> None:
        raw = json.dumps({"error": {"message": message, "type": "wizard_sign_in"}}).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)
        self.close_connection = True

    def relay(self) -> None:
        path = CHATGPT_PATH.fullmatch(self.path)
        length = self.headers.get("Content-Length") or "0"
        if not path:
            return self.refuse(404, "Not a ChatGPT model request")
        if self.headers.get("Transfer-Encoding") or not length.isdigit() or int(length) > MAX_BODY:
            return self.refuse(413, "The request is too large")
        body = self.rfile.read(int(length))
        try:
            sign_in = json.loads(self.login.read_text())
        except (OSError, ValueError):
            return self.refuse(401, "ChatGPT is signed out on this Wizard. Connect it again in the ChatGPT app.")
        headers = {k: v for k, v in self.headers.items() if k.lower() in CHATGPT_HEADERS}
        headers["Authorization"] = f"Bearer {sign_in['token']}"
        if sign_in.get("account"):
            headers["ChatGPT-Account-Id"] = sign_in["account"]
        upstream = self.connect()
        try:
            upstream.request(self.command, CHATGPT_BASE + path[1] + (path[2] or ""), body=body or None, headers=headers)
            answer = upstream.getresponse()
        except (OSError, http.client.HTTPException):
            upstream.close()
            return self.refuse(502, "ChatGPT did not answer")
        try:
            self.send_response(answer.status)
            for name, value in answer.getheaders():
                if name.lower() in ("content-type", "retry-after") or name.lower().startswith("x-codex-"):
                    self.send_header(name, value)
            self.send_header("Connection", "close")
            self.end_headers()
            while chunk := answer.read1(65536):
                self.wfile.write(chunk)
                self.wfile.flush()
        except (OSError, http.client.HTTPException):
            pass   # the agent stopped listening, or ChatGPT broke off
        finally:
            upstream.close()
            self.close_connection = True

    do_GET = do_POST = relay


def main(argv: list[str]) -> None:
    mode, uid, gid = argv[0], int(os.environ.get("AGENT_UID", "0")), int(os.environ.get("AGENT_GID", "0"))
    if mode == "sync":
        sync(Path("/managed"), Path("/opt/data"), uid, gid)
    elif mode == "claude-login":
        vendored: dict = {"__name__": "claude_init"}
        exec(compile(argv[1], "claude-init.py", "exec"), vendored)  # noqa: S102  (our own vendored file)
        keep(vendored["credential"], ".credentials.json", uid, gid)
    elif mode == "chatgpt-login":
        keep(lambda: chatgpt_login(json.loads(Path("/main-hermes/auth.json").read_text()), time.time()), "chatgpt.json", uid, gid)
    elif mode == "chatgpt":
        ThreadingHTTPServer((socket.gethostbyname(RELAY_NAME), 3310), ChatGPT).serve_forever()
    else:
        raise SystemExit("unknown mode")


if __name__ == "__main__":
    main(sys.argv[1:])
