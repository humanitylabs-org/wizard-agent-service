#!/usr/bin/env python3
"""WizardOS agent runtime: the host half of spec/AGENTS.md section 2.

The Agent Service owns agents/<id>/agent.json, home/config.yaml and home/.env (no provider keys). This helper
is the only piece that touches the container runtime. It runs on the host (loopback, bearer token) because the
Agent Service never gets the Docker socket.

    POST /agents/<id>/apply    package + install (first time) or restart with the current config
    POST /agents/<id>/start    start the agent's container
    POST /agents/<id>/stop     stop it
    POST /agents/<id>/deliver  assistant-only message into the agent's own session store (app deliveries such as
                               recording recaps). `hermes` (the main agent) is found on its own (issue 666): the
                               container --main-container names, else the host Hermes of an alongside box
                               (alongside.json next to the agents folder, or --main-hermes-home), else the one
                               running `hermes-agent` engine container of a fresh box.
    GET  /healthz

Drivers:
    runtipi  the real box path: a local-candidate package installed through the Wizard App Manager (wam) into
             Runtipi, then Runtipi's lifecycle API for start/stop. `--home-mount alongside` adds a Runtipi
             user-config override so the container mounts <agents-dir>/<id>/home (alongside boxes keep agents in
             ~/.wizard-os/agents, outside Runtipi's app-data).
    level    an agent with an access level, and every extra agent of a box with separate Linux accounts (issue 1089,
             agent_access.py): its own account, network and home, whatever model it uses.
    compose  plain `docker compose -p agent-<id>` (test boxes without Runtipi).

Errors are short symbolic codes; secrets are never returned or logged.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import fcntl
from contextlib import contextmanager, nullcontext
import hmac
import io
import ipaddress
import json
import os
import re
import secrets
import shlex
import shutil
import signal
import stat
import subprocess
import tarfile
import tempfile
import traceback
import importlib.util
import sys
import threading
import time
from offline_index import snapshot as index_snapshot
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import errno
import socket
import socketserver
from pathlib import Path
import hermes_lock
from agent_access import AGENT_LOCKS, Access, LevelDriver, Repairs, claude_login, keep_image, needs_level
from box_status import BoxError, BoxStatus
from incognito_runtime import IncognitoManager
from usb_phone import PhoneError, UsbPhone

ID_RE = re.compile(r"^[a-z][a-z0-9-]{0,30}$")
STORE = "wizardapps"
DEFAULT_IMAGE = hermes_lock.load()['runtime_image']
# 0.2.3 can't read the websearch enclave's newer attestation ("cert_chain is not supported"), so the private search
# sidecar never started (issue 1019); 0.2.9 verifies it with the same flags.
PROXY_REPOSITORY = "ghcr.io/tinfoilsh/tinfoil-proxy"
DEFAULT_PROXY_IMAGE = f"{PROXY_REPOSITORY}:0.2.9"
# The restricted runtime (wizard-app-store runtimes/restricted-agent, vendored unchanged; see SOURCE.txt).
RESTRICTED_DIR = Path(__file__).resolve().parent / "restricted-agent"
RESTRICTED_SERVICE = "agent"
AGENT_UID = 10000                      # the restricted runtime's agent user (compose.yml, home-init.sh)
MANAGED_FILES = (".env", "config.yaml")
SIDECAR_IMAGE = "restricted-agent-sidecars:local"   # existing main image; never rebuilt for imports
UPLINK_POOL = ipaddress.ip_network("10.250.0.0/16")
SANDBOX_POOL = ipaddress.ip_network("10.251.0.0/16")
LOCK = threading.Lock()   # the Runtipi/compose drivers: one lifecycle action at a time (they patch shared module state)
_AGENT_LOCKS: dict = {}
_AGENT_LOCKS_GUARD = threading.Lock()
# Image pulls and their keeper containers (RuntipiDriver._ensure_images): a prepare ahead of the first agent (issue 809)
# and that agent's apply may run together; one at a time, so both never create the same keeper.
IMAGES_LOCK = threading.Lock()
PREPARE_PROVIDERS = ("tinfoil",)
# Issue 810: the App Manager's builder bundle (~/.wizard-os/builder, `current` -> releases/<rev>, relative) holds the
# box's system skills (wizard-guide, wizard-builder). The main agent mounts it read-only here and lists
# BUILDER_MOUNT/current/system-skills in skills.external_dirs (wam builder_bundle.fresh); every container agent gets the
# same mount, so the first-chat run note's `wizard-guide` loads for the private agent too. Mounting the folder, not
# current/, keeps a bundle update visible without a remount. Twin: SYSTEM_SKILLS_DIR in server/agents.mjs.
BUILDER_MOUNT = "/opt/wizard-builder"


def builder_source(path) -> Path | None:
    """The host builder folder to mount, or None when this box has no usable bundle (never let Docker create it)."""
    try:
        path = Path(path)
        if path.is_symlink() or not (path / "current" / "system-skills").is_dir():
            return None
        return path.resolve()
    except (OSError, TypeError, ValueError):
        return None


def has_builder_mount(volumes) -> bool:
    for v in volumes or []:
        target = v.get("target") if isinstance(v, dict) else (str(v).split(":")[1] if ":" in str(v) else "")
        if target == BUILDER_MOUNT:
            return True
    return False


def agent_lock(agent_id: str) -> threading.Lock:
    """One lifecycle lock per agent: a slow or stuck agent never holds up the others."""
    with _AGENT_LOCKS_GUARD:
        return _AGENT_LOCKS.setdefault(agent_id, threading.Lock())


class RuntimeFailure(Exception):
    def __init__(self, code: str, status: int = 502):
        super().__init__(code)
        self.code = code
        self.status = status


def failure_where(error: BaseException, depth: int = 3) -> str:
    """Issue 979: where an unexpected error was raised, as `file:line function` for the innermost frames, so the log
    names the failing step. Only code locations: never the message or any value (they may hold a key)."""
    every = traceback.extract_tb(error.__traceback__)
    frames = every[-depth:]
    own = [f for f in every if f.filename == __file__]
    if own and own[-1] not in frames:   # the failure is deep in wam or a library: also name this helper's step
        frames = [own[-1], *frames]
    return " < ".join(f"{Path(f.filename).name}:{f.lineno} {f.name}" for f in reversed(frames))


@contextmanager
def import_process_lock(agents, agent_id):
    """Same OS lock as the owner import/undo CLI, outside the sealed home."""
    folder = agents.root / agent_id
    fd = os.open(folder / '.lifecycle.lock', os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


# ---------------------------------------------------------------- docker

def docker_cmd(args: list[str]) -> list[str]:
    sock = Path("/var/run/docker.sock")
    # An explicit endpoint (including rootless Docker) uses this user's Docker CLI directly.
    if os.environ.get("DOCKER_HOST") or (sock.exists() and os.access(sock, os.W_OK)):
        cmd = ["docker", *args]
    else:   # the owner is in the docker group but this login session is not (e.g. a systemd user unit)
        cmd = ["sg", "docker", "-c", shlex.join(["docker", *args])]
    return cmd


def docker(args: list[str], *, input_text: str | None = None, timeout: int = 900, check: bool = True,
           env: dict | None = None) -> subprocess.CompletedProcess:
    cmd = docker_cmd(args)
    run = subprocess.run(cmd, input=input_text, capture_output=True, text=True, timeout=timeout,
                         env={**os.environ, **env} if env else None)
    if check and run.returncode:
        sys.stderr.write(f"[agent-runtime] docker {' '.join(args[:3])} failed\n")
        raise RuntimeFailure("docker_failed")
    return run


_ROOTLESS: list = []


def rootless_docker() -> bool:
    """Resolve the daemon's uid mapping; a failed probe must not choose an identity."""
    if not _ROOTLESS:
        try:
            r = docker(["info", "--format", "{{json .SecurityOptions}}"], timeout=15, check=False)
            options = json.loads(r.stdout) if r.returncode == 0 else None
        except (OSError, subprocess.TimeoutExpired, ValueError, TypeError):
            options = None
        if not isinstance(options, list) or not all(isinstance(option, str) for option in options):
            raise RuntimeFailure("docker_security_options_unavailable")
        _ROOTLESS.append("name=rootless" in options)
    return _ROOTLESS[0]


def container_for(project: str, service: str) -> str:
    run = docker(["ps", "-q", "--filter", f"label=com.docker.compose.project={project}",
                  "--filter", f"label=com.docker.compose.service={service}"], timeout=60)
    ids = run.stdout.split()
    if not ids:
        raise RuntimeFailure("agent_not_running", 409)
    return ids[0]


# ---------------------------------------------------------------- agent folder

TINFOIL_CONNECTION = "private/connection.json"   # where the Tinfoil app keeps the owner's saved key, in its data volume
# Runtipi turns the Tinfoil app's named volume into a bind at app-data/<store>/wizard-tinfoil/volumes/<this> (issue 979).
TINFOIL_VOLUME_KEY = "tinfoil-private-data"
TINFOIL_SERVICE = "wizard-tinfoil"


def tinfoil_bind_source(key_file: Path | None) -> str:
    """The host folder the Tinfoil app mounts on /data, when the key file is its private/connection.json in there."""
    if not key_file or not str(key_file).endswith("/" + TINFOIL_CONNECTION):
        return ""
    return str(key_file)[: -len("/" + TINFOIL_CONNECTION)]


def tinfoil_key_from_volume(volume: str, bind_source: str = "") -> str:
    """The API key the owner saved in the Tinfoil app, read from its data volume (issue 582).

    A standard install has no hand-written key file: the key lives only in the Tinfoil app's named volume (mode 0600,
    unreadable to the box owner on the host). Copy that one file out of the container that mounts the volume, read on
    every apply so a replaced key is picked up. Never logs or returns anything but the key.

    Issue 979: Runtipi installs the volume as a bind under app-data/.../volumes/ (root-only on a fresh box), so there
    is no Docker volume of that name. The container is then found by the bind's host folder (`bind_source`, from the
    key file path), or as the Tinfoil app's service with a bind ending in wizard-tinfoil/volumes/tinfoil-private-data."""
    def ours(m: dict) -> bool:
        if volume and m.get("Name") == volume:
            return True
        if m.get("Type") != "bind":
            return False
        source = str(m.get("Source") or "").rstrip("/")
        return bool(source) and (source == bind_source.rstrip("/") or source.endswith(f"/{TINFOIL_SERVICE}/volumes/{TINFOIL_VOLUME_KEY}"))
    try:
        filters = [f"volume={volume}"] if volume else []
        if bind_source:
            filters.append(f"volume={bind_source}")
        filters.append(f"label=com.docker.compose.service={TINFOIL_SERVICE}")
        ids: list[str] = []
        for flt in filters:
            found = docker(["ps", "-a", "--filter", flt, "--format", "{{.ID}}"], timeout=30, check=False)
            ids += [cid for cid in (found.stdout or "").split() if cid not in ids]
        for cid in ids:
            seen = docker(["inspect", "--format", "{{json .Mounts}}", cid], timeout=30, check=False)
            mounts = json.loads(seen.stdout or "[]") if seen.returncode == 0 else []
            dest = next((m.get("Destination") for m in mounts or [] if ours(m) and m.get("Destination")), "")
            if not dest:
                continue
            run = subprocess.run(docker_cmd(["cp", f"{cid}:{dest.rstrip('/')}/{TINFOIL_CONNECTION}", "-"]),
                                 capture_output=True, timeout=30)
            if run.returncode:
                continue
            with tarfile.open(fileobj=io.BytesIO(run.stdout)) as tar:
                member = next((m for m in tar.getmembers() if m.isfile()), None)
                data = tar.extractfile(member).read() if member else b""
            key = (json.loads(data or b"{}") or {}).get("key")
            if isinstance(key, str) and key.strip():
                return key.strip()
    except (OSError, ValueError, TypeError, AttributeError, tarfile.TarError, subprocess.TimeoutExpired, RuntimeFailure):
        pass
    sys.stderr.write(f"[agent-runtime] no saved Tinfoil key found in volume {volume}\n")
    return ""


class Agents:
    def __init__(self, root: Path, tinfoil_key_file: Path | None, tinfoil_key_volume: str = ""):
        self.root = root.resolve()
        self.tinfoil_key_file = tinfoil_key_file
        self.tinfoil_key_volume = tinfoil_key_volume

    def read(self, agent_id: str) -> dict:
        if not ID_RE.match(agent_id) or agent_id == "hermes":
            raise RuntimeFailure("agent_not_found", 404)
        try:
            agent = json.loads((self.root / agent_id / "agent.json").read_text())
        except (OSError, ValueError):
            raise RuntimeFailure("agent_not_found", 404) from None
        if agent.get("schema") != 1 or agent.get("id") != agent_id or (agent.get("runtime") or {}).get("kind") != "container":
            raise RuntimeFailure("agent_not_found", 404)
        port = (agent.get("runtime") or {}).get("port")
        if not isinstance(port, int) or not 1024 <= port <= 65535:
            raise RuntimeFailure("agent_invalid", 400)
        return agent

    def home(self, agent_id: str) -> Path:
        return self.root / agent_id / "home"

    def tinfoil_key(self) -> str:
        if self.tinfoil_key_file:
            try:
                text = self.tinfoil_key_file.read_text()
            except OSError:
                text = ""
            if text.lstrip().startswith("{"):   # the Tinfoil app's own connection.json (issue 582)
                try:
                    key = (json.loads(text) or {}).get("key")
                except (ValueError, AttributeError):
                    key = None
                if isinstance(key, str) and key.strip():
                    return key.strip()
                text = ""
            for line in text.splitlines():   # a bare key, or an env file with TINFOIL_API_KEY=
                line = line.strip()
                if line.startswith("TINFOIL_API_KEY="):
                    return line.split("=", 1)[1].strip().strip("'\"")
                if line and "=" not in line and not line.startswith("#"):
                    return line
        bind_source = tinfoil_bind_source(self.tinfoil_key_file)
        if self.tinfoil_key_volume or bind_source:   # a standard install: the key the owner saved in the Tinfoil app
            # Issue 979: on a fresh Runtipi box the key file sits under a root-only volumes/ folder, so it is read
            # out of the Tinfoil container that bind-mounts that folder.
            return tinfoil_key_from_volume(self.tinfoil_key_volume, bind_source)
        return ""

    def managed(self, agent_id: str) -> Path:
        """Where the Service writes a restricted agent's managed files (.env, config.yaml); synced into its home."""
        return self.root / agent_id / "managed"

    def add_provider_keys(self, agent: dict, folder: Path | None = None) -> None:
        """The Service writes .env without provider keys; add the ones this agent's provider needs."""
        env_path = (folder or (self.managed(agent["id"]) if restricted(agent) else self.home(agent["id"]))) / ".env"
        try:
            lines = env_path.read_text().splitlines()
        except PermissionError:
            raise RuntimeFailure("agent_home_not_writable", 409) from None
        except OSError:
            raise RuntimeFailure("agent_not_prepared", 409) from None
        lines = [line for line in lines if not line.startswith("TINFOIL_API_KEY=")]
        if (agent.get("model") or {}).get("provider") == "tinfoil":
            key = self.tinfoil_key()
            if not key:
                raise RuntimeFailure("provider_not_configured", 503)
            lines.append(f"TINFOIL_API_KEY={key}")
        tmp = env_path.with_name(f".env.tmp-{os.getpid()}")
        try:
            tmp.write_text("\n".join(lines) + "\n")
        except PermissionError:   # a restricted agent's home belongs to its container user after the first start
            raise RuntimeFailure("agent_home_not_writable", 409) from None
        os.chmod(tmp, 0o600)
        tmp.replace(env_path)


    def secret(self, agent_id: str, name: str) -> str:
        try:
            return (self.root / agent_id / name).read_text().strip()
        except (OSError, UnicodeError):
            return ""


def restricted(agent: dict) -> bool:
    return (agent.get("runtime") or {}).get("isolation") == "restricted"


def agent_networks(agent: dict) -> tuple[ipaddress.IPv4Network, ipaddress.IPv4Network]:
    """The agent's own /28 pair, as allocated by the Agent Service; anything else is refused."""
    network = (agent.get("runtime") or {}).get("network") or {}
    try:
        uplink = ipaddress.ip_network(str(network.get("uplink")), strict=True)
        sandbox = ipaddress.ip_network(str(network.get("sandbox")), strict=True)
    except ValueError:
        raise RuntimeFailure("agent_network_invalid", 400) from None
    if uplink.prefixlen != 28 or sandbox.prefixlen != 28 or not uplink.subnet_of(UPLINK_POOL) or not sandbox.subnet_of(SANDBOX_POOL):
        raise RuntimeFailure("agent_network_invalid", 400)
    return uplink, sandbox


# ---------------------------------------------------------------- package

def service_names(agent: dict) -> tuple[str, str]:
    """Unique per agent: Runtipi puts every app on one shared network, where service names are DNS aliases."""
    app_id = agent["runtime"]["app_id"]
    return app_id, f"{app_id}-tinfoil"


def uses_claude_login(agent: dict) -> bool:
    return agent.get("privacy") == "standard" and (agent.get("model") or {}).get("provider") == "anthropic"


CLAUDE_TARGET = "/claude"                # the app's whole login folder; agents had it read-write before issue 1092
CLAUDE_LOGIN = "/run/claude-login"       # the agent's own read-only copy of the current access token
CLAUDE_ENV = "CLAUDE_SUBSCRIPTION_DIRECTSDK_CONFIG_DIR"
CLAUDE_MARK = "x-wizard-agent-claude-login"   # names what this helper wrote in an override (wam/hand_overrides.py reads it)
WAM_CLAUDE_MARK = "x-wizard-claude-login"     # wam's own note of a /claude bind (wam/claude_login.py)


def claude_login_service(main: str) -> str:
    return f"{main}-claude-login"


def load_claude_source(runtime_dir: Path):
    """The vendored Claude login source resolver (restricted-agent/claude_source.py, byte-identical upstream)."""
    spec = importlib.util.spec_from_file_location("runtime_claude_source", Path(runtime_dir) / "claude_source.py")
    if spec is None or spec.loader is None:
        raise RuntimeFailure("claude_source_resolver_missing", 500)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def engine_claude_source(module, any_folder: bool = False) -> dict | None:
    """The running Claude engine's exact /claude mount, resolved by the vendored claude_source.py (`module`): the
    app's own volume, or the folder it binds (alongside: the host's ~/.claude, wam claude_login.py). None when no
    single engine runs or Docker can't say. Only mount metadata is read, never the app's env or a token. `any_folder`:
    the owner's Claude folder may have a name of its own (CLAUDE_CONFIG_DIR), which the vendored resolver refuses."""
    try:
        ids = docker(["ps", "-q", "--filter", "label=com.docker.compose.service=" + module.ENGINE_SERVICE],
                     timeout=30).stdout.split()
        if not ids:
            return None
        # Request only source metadata: never retrieve the app's env/command.
        fmt = ('{"Config":{"Labels":{"com.docker.compose.service":'
               '{{json (index .Config.Labels "com.docker.compose.service")}}}},'
               '"State":{"Running":{{json .State.Running}}},"Mounts":{{json .Mounts}}}')
        records = docker(["inspect", "--format", fmt, *ids], timeout=30).stdout.splitlines()
        engines = [json.loads(line) for line in records]
        found = module.resolve(engines)
        if found or not any_folder or len(engines) != 1:
            return found
        binds = [m.get("Source") or "" for m in engines[0]["Mounts"] if m.get("Destination") == CLAUDE_TARGET and m.get("Type") == "bind"]
        return {"type": "bind", "source": binds[0]} if len(binds) == 1 and len(Path(binds[0]).parts) > 1 and Path(binds[0]).is_absolute() else None
    except (RuntimeFailure, subprocess.TimeoutExpired, ValueError, TypeError):
        return None


def running_claude_source() -> dict | None:
    try:
        return engine_claude_source(load_claude_source(RESTRICTED_DIR), any_folder=True)
    except (RuntimeFailure, OSError):
        return None


def volume_target(entry) -> str:
    if isinstance(entry, dict):
        return str(entry.get("target") or "")
    parts = str(entry).split(":")
    return parts[1] if len(parts) >= 2 else ""


def is_claude_volume(key: str) -> bool:
    return key in ("claude-login", "claude-app-login") or key.startswith("claude-login-")


def add_claude_login(doc: dict, main: str, image: str, found: dict, uid: int, gid: int) -> None:
    """Issue 1092: give `main` in this compose document its own copy of the Claude app's sign-in, kept by a second
    service, as restricted and level agents have it. Never the app's folder: that holds the renewal token."""
    login, service, volumes = claude_login(sys.modules[__name__], image, found, uid, gid)
    mount, name = f"{login}:{CLAUDE_LOGIN}:ro", claude_login_service(main)
    agent = doc["services"].setdefault(main, {})
    agent.setdefault("volumes", []).append(mount)
    agent.setdefault("environment", {})[CLAUDE_ENV] = CLAUDE_LOGIN
    waits = agent.setdefault("depends_on", [])
    if isinstance(waits, dict):
        waits[name] = {"condition": "service_started"}
    else:
        waits.append(name)
    # It has nothing to finish, so it never holds up a stop. The image declares /opt/data a volume: without a tmpfs there
    # every stop and start of the app would leave another unused volume on the box.
    doc["services"][name] = {**service, "stop_grace_period": "1s", "tmpfs": ["/opt/data"]}
    doc.setdefault("volumes", {}).update(volumes)
    doc[CLAUDE_MARK] = {"service": main, "environment": [CLAUDE_ENV], "volumes": [mount], "seeder": name,
                        "logins": sorted(volumes)}


def strip_claude_login(doc: dict, main: str) -> None:
    """Take out what add_claude_login put in, and the app's folder at /claude from before it."""
    services, name = doc.get("services") or {}, claude_login_service(main)
    agent = services.get(main)
    if isinstance(agent, dict):
        if isinstance(agent.get("volumes"), list):
            agent["volumes"] = [v for v in agent["volumes"] if volume_target(v) not in (CLAUDE_TARGET, CLAUDE_LOGIN)]
        if isinstance(agent.get("environment"), dict):
            agent["environment"].pop(CLAUDE_ENV, None)
        waits = agent.get("depends_on")
        if isinstance(waits, (list, dict)) and name in waits:
            agent["depends_on"] = {k: v for k, v in waits.items() if k != name} if isinstance(waits, dict) else [w for w in waits if w != name]
        for key in ("volumes", "environment", "depends_on"):
            if agent.get(key) in ([], {}):
                del agent[key]
    services.pop(name, None)
    if isinstance(doc.get("volumes"), dict):
        doc["volumes"] = {k: v for k, v in doc["volumes"].items() if not is_claude_volume(k)}
        if not doc["volumes"]:
            del doc["volumes"]
    doc.pop(CLAUDE_MARK, None)
    doc.pop(WAM_CLAUDE_MARK, None)


def claude_parts(doc: dict, main: str) -> dict:
    """The Claude sign-in in a compose document, to compare. Without the image: that moves with the agent's own."""
    services, name = doc.get("services") or {}, claude_login_service(main)
    agent, top = services.get(main) or {}, doc.get("volumes") or {}
    volumes, env = agent.get("volumes"), agent.get("environment")
    return {"mounts": [v for v in (volumes if isinstance(volumes, list) else []) if volume_target(v) in (CLAUDE_TARGET, CLAUDE_LOGIN)],
            "env": env.get(CLAUDE_ENV) if isinstance(env, dict) else None, "waits": name in (agent.get("depends_on") or []),
            "service": {k: v for k, v in (services.get(name) or {}).items() if k != "image"},
            "volumes": {k: v for k, v in top.items() if is_claude_volume(k)}}


def tinfoil_proxy_service(proxy_image: str, host: str) -> dict:
    """The official Tinfoil attestation proxy: verifies the enclave, then forwards only to it. `host` is the name the
    agent calls it by (the only Host header it accepts)."""
    return {
        "image": proxy_image,
        "command": ["--bind", "0.0.0.0", "--port", "3301", "--allowed-host", host, "--log-format", "json"],
        "restart": "unless-stopped",
        "read_only": True,
        "tmpfs": ["/tmp", "/root/.cache"],
        "security_opt": ["no-new-privileges:true"],
        "cap_drop": ["ALL"],
    }


def private_search_service(agent: dict, proxy_image: str, proxy: str = "", host: str = "") -> dict:
    """Official websearch attestation proxy; no second network/uplink or key copy.

    Share the existing per-agent inference namespace, not Runtipi's shared main
    network. MCP calls supply the same non-printing managed bearer as inference.
    `proxy` is the inference proxy's service, `host` the name the agent calls it by (both default to its service name).
    """
    proxy = proxy or service_names(agent)[1]
    return {
        "image": proxy_image,
        "network_mode": f"service:{proxy}",
        "depends_on": [proxy],
        "command": ["--bind", "0.0.0.0", "--port", "3302", "--allowed-host", host or proxy,
                    "--host", "websearch.tinfoil.sh", "--repo", "tinfoilsh/confidential-websearch",
                    "--log-format", "json"],
        "restart": "unless-stopped", "read_only": True,
        "tmpfs": ["/tmp", "/root/.cache"],
        "security_opt": ["no-new-privileges:true"], "cap_drop": ["ALL"],
    }


def wants_private_search(agent: dict) -> bool:
    return agent.get("privacy") == "private" and (agent.get("model") or {}).get("provider") == "tinfoil"


def is_proxy_image(image) -> bool:
    """A stock tinfoil-proxy image (any tag): one this helper wrote, safe to move to the pinned one."""
    return isinstance(image, str) and image.startswith(PROXY_REPOSITORY + ":")


def compose_doc(agent: dict, *, image: str, proxy_image: str, home_source: str, uid: int, gid: int, ports: bool,
                builder: Path | None = None, claude: dict | None = None) -> str:
    """Miguel's hermes-agent package shape (stock image, HERMES_HOME at /opt/data), API server instead of the
    dashboard, plus the Tinfoil attestation proxy as a sidecar the agent reaches by service name. `claude` is the
    Claude app's login folder (engine_claude_source), for a standard agent on Claude only; RuntipiDriver puts that in
    the owner override instead, because the folder can move after the install."""
    main, proxy = service_names(agent)
    hermes = {
        "image": image,
        "command": ["gateway", "run"],
        "stop_grace_period": "1m",
        "restart": "unless-stopped",   # a running agent comes back after a host reboot; `compose stop` keeps it stopped
        "volumes": [f"{home_source}:/opt/data"] + ([f"{builder}:{BUILDER_MOUNT}:ro"] if builder else []),
        "environment": {"HERMES_UID": str(uid), "HERMES_GID": str(gid)},
        **AGENT_LOCKS,
        "x-runtipi": {"is_main": True, "internal_port": 8642},
    }
    services = {main: hermes}
    if (agent.get("model") or {}).get("provider") == "tinfoil":
        hermes["depends_on"] = [proxy]
        services[proxy] = tinfoil_proxy_service(proxy_image, proxy)
    if wants_private_search(agent):
        services[f"{main}-search"] = private_search_service(agent, proxy_image)
        hermes["depends_on"].append(f"{main}-search")
    if ports:
        hermes["ports"] = [f"127.0.0.1:{agent['runtime']['port']}:8642"]
    doc = {"services": services, "x-runtipi": {"schema_version": 2, "overrides": []}}
    if claude and uses_claude_login(agent):   # a private agent never sees a public provider's login
        add_claude_login(doc, main, image, claude, uid, gid)
    return json.dumps(doc, indent=2) + "\n"   # JSON is valid YAML; no PyYAML dependency


def config_doc(agent: dict, *, version: str) -> str:
    now_ms = int(time.time() * 1000)
    return json.dumps({
        "name": f"{agent['label']} (agent)",
        "id": agent["runtime"]["app_id"],
        "available": True,
        "short_desc": f"Agent: {agent['label']} on Hermes.",
        "author": "WizardOS",
        "port": agent["runtime"]["port"],
        "categories": ["ai"],
        "description": "A WizardOS agent instance: stock Hermes in its own container with its own home, chats and memory. Managed from the Agents app.",
        "tipi_version": 1,
        "version": version,
        "source": "https://github.com/humanitylabs-org/wizard-agent-service",
        "exposable": False,
        "supported_architectures": ["amd64", "arm64"],
        "created_at": now_ms,
        "updated_at": now_ms,
        "dynamic_config": True,
        "min_tipi_version": "4.8.0",
        "uid": 1000,
        "gid": 1000,
        "form_fields": [],
    }, indent=2) + "\n"


def wizard_md(agent: dict) -> str:
    return (
        "---\n"
        "spec: 0.2\n"
        f"id: {agent['runtime']['app_id']}\n"
        f"name: {json.dumps(agent['label'] + ' (agent)')}\n"
        "type: agent\n"
        "category: agent\n"
        f"summary: {json.dumps('WizardOS agent instance ' + agent['id'] + ' (Agents app).')}\n"
        "runtime:\n"
        "  config: runtipi/config.json\n"
        "  compose: runtipi/docker-compose.yml\n"
        "---\n"
        f"# {agent['label']} (agent)\n\n"
        "Stock Hermes in its own container, managed by the WizardOS Agents app (spec/AGENTS.md). Its chats, memory "
        "and skills stay in its own folder. Not an app: it has no window and no launcher tile.\n"
    )


# ---------------------------------------------------------------- drivers

def refuse_level(agent: dict) -> None:
    """The last line of ComposeDriver and RuntipiDriver, which start an agent as the account that owns Docker (issue
    1089): `Runs` never sends them such an agent, and no later caller can."""
    if needs_level(agent):
        raise RuntimeFailure("access_level_required", 409)


class ComposeDriver:
    def __init__(self, agents: Agents, image: str, proxy_image: str, builder_dir: Path | None = None):
        self.agents, self.image, self.proxy_image = agents, image, proxy_image
        self.builder_dir = builder_dir

    def project(self, agent_id: str) -> str:
        return f"agent-{agent_id}"

    def _file(self, agent: dict) -> Path:
        home = self.agents.home(agent["id"])
        st = home.stat()
        path = self.agents.root / agent["id"] / "runtime" / "docker-compose.yml"
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        path.write_text(compose_doc(agent, image=self.image, proxy_image=self.proxy_image, home_source=str(home),
                                    uid=st.st_uid, gid=st.st_gid, ports=True,
                                    builder=builder_source(self.builder_dir) if getattr(self, "builder_dir", None) else None,
                                    claude=running_claude_source() if uses_claude_login(agent) else None))
        return path

    def apply(self, agent: dict) -> dict:
        refuse_level(agent)
        self.agents.add_provider_keys(agent)
        path = self._file(agent)
        project = self.project(agent["id"])
        running = docker(["ps", "-q", "--filter", f"label=com.docker.compose.project={project}"], timeout=60).stdout.split()
        docker(["compose", "-p", project, "-f", str(path), "up", "-d", "--remove-orphans"], timeout=1800)
        if running:
            docker(["compose", "-p", project, "-f", str(path), "restart", service_names(agent)[0]], timeout=300)
        return {"ok": True, "driver": "compose", "project": project}

    def start(self, agent: dict) -> dict:
        refuse_level(agent)
        self.agents.add_provider_keys(agent)
        docker(["compose", "-p", self.project(agent["id"]), "-f", str(self._file(agent)), "up", "-d"], timeout=1800)
        return {"ok": True}

    def stop(self, agent: dict) -> dict:
        docker(["compose", "-p", self.project(agent["id"]), "-f", str(self._file(agent)), "stop"], timeout=300)
        return {"ok": True}


def machines_override(agents: "Agents", agent: dict) -> Path | None:
    """Wizard Machines (ops/machines): mount this agent's own relay directory, read-only, at /run/wizard-machines.

    Only for a restricted standard agent whose Service-owned agent.json carries grants.machines = true. The directory
    holds the agent's relay socket and the `machine` client, never keys or addresses; which machines it reaches is the
    owner's Machines registry. Created here (owner uid) so Docker never auto-creates it as root."""
    if not (restricted(agent) and agent.get("privacy") == "standard" and (agent.get("grants") or {}).get("machines") is True):
        return None
    root = Path(os.environ.get("WIZARD_MACHINES_ROOT") or agents.root.parent / "machines")
    sockets = root / "sockets"
    for path, mode in ((root, 0o700), (sockets, 0o711), (sockets / agent["id"], 0o755)):
        path.mkdir(mode=mode, exist_ok=True)
        st = path.lstat()
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
            raise RuntimeFailure("machines_dir_unsafe", 500)
    doc = {"services": {RESTRICTED_SERVICE: {"volumes": [{"type": "bind", "source": str(sockets / agent["id"]),
                                                          "target": "/run/wizard-machines", "read_only": True}]}}}
    path = agents.root / agent["id"] / "runtime" / "machines.json"
    path.parent.mkdir(mode=0o700, exist_ok=True)
    path.write_text(json.dumps(doc))
    return path


RESTRICTED_TINFOIL = "tinfoil"


def tinfoil_override(agents: "Agents", agent: dict, proxy_image: str) -> Path | None:
    """The Tinfoil attestation proxy for a restricted agent on Tinfoil (wizard-os issue 1801), as container agents
    have it: the official proxy, reached on the agent's sandbox under the name its config.yaml already calls
    (`agent-<id>-tinfoil`, server/agents.mjs hermesConfigYaml), with the uplink as its own way out (like egress; it
    needs Sigstore and Tinfoil's hosts to verify the enclave and only ever forwards to that enclave). A private agent
    also gets the confidential web-search proxy in the same network namespace. The agent calls it directly, not
    through egress (which takes HTTPS CONNECT only). No key here: the agent sends its own from its .env."""
    if not restricted(agent) or (agent.get("model") or {}).get("provider") != "tinfoil":
        return None
    host = f"agent-{agent['id']}-tinfoil"
    limits = {"mem_limit": "256m", "cpus": 0.5, "pids_limit": 128, "ipc": "private"}
    proxy = {**tinfoil_proxy_service(proxy_image, host), **limits,
             "networks": {"sandbox": {"aliases": [host]}, "uplink": {}}}
    no_proxy = f"edge,localhost,127.0.0.1,{host}"
    services = {
        RESTRICTED_TINFOIL: proxy,
        RESTRICTED_SERVICE: {"depends_on": {RESTRICTED_TINFOIL: {"condition": "service_started"}},
                             "environment": {"NO_PROXY": no_proxy, "no_proxy": no_proxy}},
    }
    if wants_private_search(agent):
        services[f"{RESTRICTED_TINFOIL}-search"] = {**private_search_service(agent, proxy_image, RESTRICTED_TINFOIL, host),
                                                    **limits}
    path = agents.root / agent["id"] / "runtime" / "tinfoil.json"
    path.parent.mkdir(mode=0o700, exist_ok=True)
    path.write_text(json.dumps({"services": services}))   # images and names only; never a key
    return path


class RestrictedDriver:
    """Runs the pinned restricted runtime, optionally with its reviewed Claude grant override.
    Kept off Runtipi's shared network; the project holds the agent and its sidecars."""

    def __init__(self, agents: Agents, runtime_dir: Path, image: str, proxy_image: str = DEFAULT_PROXY_IMAGE):
        self.agents, self.image, self.proxy_image = agents, image, proxy_image or DEFAULT_PROXY_IMAGE
        self.runtime_dir = runtime_dir.resolve()
        self.compose_file = self.runtime_dir / "compose.yml"
        verify_vendored(self.runtime_dir)

    def project(self, agent_id: str) -> str:
        return f"agent-{agent_id}"

    def env(self, agent: dict) -> dict:
        uplink, sandbox = agent_networks(agent)
        api_key = self.agents.secret(agent["id"], "runtime.key")
        gateway_key = self.agents.secret(agent["id"], "gateway.key")
        if not api_key or not gateway_key:
            raise RuntimeFailure("agent_not_prepared", 409)
        rootless = rootless_docker()
        env = {
            "AGENT_PROJECT": self.project(agent["id"]),
            "AGENT_HOME_VOLUME": str(self.agents.home(agent["id"])),
            "AGENT_API_KEY": api_key,
            "EDGE_TOKEN_SHA256": hashlib.sha256(gateway_key.encode()).hexdigest(),
            "AGENT_UPLINK_SUBNET": str(uplink),
            "AGENT_SANDBOX_SUBNET": str(sandbox),
            "AGENT_GATEWAY_DIR": str(self.agents.root / agent["id"] / "gateway"),
            # The edge must own the Service's socket directory. Under rootless Docker this helper's uid is
            # container uid 0 (the daemon's own host user, not host root); any other container uid is a subuid.
            "AGENT_EDGE_UID": "0" if rootless else str(os.getuid()),
            "AGENT_EDGE_GID": "0" if rootless else str(os.getgid()),
            "SIDECAR_IMAGE": SIDECAR_IMAGE,   # the same image sync_home runs, whatever the compose default becomes
        }
        # Clear ambient helper credentials; only the independently authorized path
        # reaches Compose. A gateway token env persists in Hermes terminal snapshots.
        env["CLAUDE_CODE_OAUTH_TOKEN"] = ""
        env["CLAUDE_TOKEN_FILE"] = ""  # retired path; never trust an inherited override
        image = agent["runtime"].get("image") if agent.get("imported") else self.image
        env["AGENT_IMAGE"] = image or DEFAULT_IMAGE
        return env

    def _compose(self, agent: dict, *args: str, timeout: int) -> subprocess.CompletedProcess:
        env = self.env(agent)
        files = ["-f", str(self.compose_file)]
        hosts = os.environ.get("EGRESS_PASSTHROUGH_HOSTS")
        if hosts:
            spec = importlib.util.spec_from_file_location("runtime_passthrough", self.runtime_dir / "passthrough.py")
            if spec is None or spec.loader is None:
                raise RuntimeFailure("passthrough_renderer_missing", 500)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            path = self.agents.root / agent["id"] / "runtime" / "passthrough.yml"
            path.parent.mkdir(mode=0o700, exist_ok=True)
            path.write_text(module.compose_override(hosts))  # aliases only; never a secret
            files += ["-f", str(path)]
        source = self.claude_source(agent)
        if source:
            module = self._claude_source_module()
            path = self.agents.root / agent["id"] / "runtime" / "claude-source.json"
            path.parent.mkdir(mode=0o700, exist_ok=True)
            path.write_text(json.dumps(module.compose_override(source)))  # mount metadata only
            files += ["-f", str(self.runtime_dir / "compose.claude-login.yml"), "-f", str(path)]
        machines = machines_override(self.agents, agent)
        if machines:
            files += ["-f", str(machines)]
        tinfoil = tinfoil_override(self.agents, agent, self.proxy_image)
        if tinfoil:
            files += ["-f", str(tinfoil)]
        override = self.agents.root / agent["id"] / "import-runtime.json"
        if agent.get("imported") and override.is_file():
            files += ["-f", str(override)]
        return docker(["compose", "-p", self.project(agent["id"]), *files, *args],
                      timeout=timeout, env=env)

    def _claude_source_module(self):
        return load_claude_source(self.runtime_dir)

    def claude_source(self, agent: dict) -> dict | None:
        # Read authorization from the current owner record, not helper env/model
        # credentials. Private agents must not even inspect the connection app.
        if not restricted(agent) or not uses_claude_login(agent):
            return None
        return engine_claude_source(self._claude_source_module())

    def sync_home(self, agent: dict) -> None:
        """Copy the Service-managed files into the agent-owned home: a one-shot, no-network, read-only container with
        only the file capabilities, like the runtime's own home-init. The host never writes into the home itself."""
        managed = self.agents.managed(agent["id"])
        missing = [name for name in MANAGED_FILES if not (managed / name).is_file()]
        if missing:
            raise RuntimeFailure("agent_not_prepared", 409)
        home = self.agents.home(agent["id"])
        home.mkdir(mode=0o700, exist_ok=True)
        # Only ever called with the agent stopped (see _prepare), so nothing in the home changes underneath us. The
        # agent controlled it before, so nothing there is trusted: each file is written into a fresh directory made
        # by mktemp (exclusive, root-owned 0700, unpredictable name), then renamed over the target. rename(2)
        # replaces a planted symlink or FIFO instead of following or opening it; a planted directory makes the sync
        # fail, which only stops that agent.
        copy = "; ".join(f'cp /managed/{name} "$tmp/{name}"; chown {AGENT_UID}:{AGENT_UID} "$tmp/{name}"; chmod 600 "$tmp/{name}";'
                         f' mv -T -f "$tmp/{name}" /opt/data/{name}' for name in MANAGED_FILES)
        bundles = ('plugins/wizard-supervisor-tools', 'skills/reporter', 'skills/supervisor')
        asset_copy = ''
        for rel in bundles:
            if not (managed / rel).is_dir():
                continue  # Older Service releases have no Supervisor bundle.
            parent, leaf = rel.split('/')
            asset_copy += (f'; test ! -L /opt/data/{parent}; mkdir -p /opt/data/{parent};'
                           f' cp -R /managed/{rel} "$tmp/{leaf}"; chown -R {AGENT_UID}:{AGENT_UID} "$tmp/{leaf}";'
                           f' if [ -e /opt/data/{rel} ] || [ -L /opt/data/{rel} ]; then mv -T /opt/data/{rel} "$tmp/old-{leaf}"; fi;'
                           f' mv -T "$tmp/{leaf}" /opt/data/{rel}')
        script = (f'set -eu; umask 077; tmp=$(mktemp -d /opt/data/.wizard-sync.XXXXXXXX); trap \'rm -rf "$tmp"\' EXIT; {copy}{asset_copy};'
                  f' chown {AGENT_UID}:{AGENT_UID} /opt/data; chmod 700 /opt/data')
        name = f"{self.project(agent['id'])}-sync-{secrets.token_hex(4)}"
        try:
            docker(["run", "--rm", "--name", name, "--network", "none", "--read-only", "--user", "0:0", "--cap-drop", "ALL",
                    "--cap-add", "CHOWN", "--cap-add", "FOWNER", "--cap-add", "DAC_OVERRIDE", "--security-opt", "no-new-privileges:true",
                    "-v", f"{home}:/opt/data", "-v", f"{managed}:/managed:ro", "--entrypoint", "/bin/sh", SIDECAR_IMAGE,
                    "-c", script], timeout=120)
        except subprocess.TimeoutExpired:
            # Killing the docker client leaves the container running: remove it, then fail this agent only.
            docker(["rm", "-f", name], timeout=60, check=False)
            raise RuntimeFailure("agent_sync_timeout", 504)

    def _remove_claude_seeder(self, agent: dict) -> None:
        # Rebind the installed app source on every apply/start (share migration
        # can change it), and remove obsolete seeder state on grant revocation.
        # Select independently of the current grant so revocation/private changes
        # also remove an old seeder (including on stop).
        ids = docker(["ps", "-a", "-q", "--filter", f"label=com.docker.compose.project={self.project(agent['id'])}",
                      "--filter", "label=com.docker.compose.service=claude-init"], timeout=60,
                     env={"CLAUDE_CODE_OAUTH_TOKEN": "", "CLAUDE_TOKEN_FILE": ""}).stdout.split()
        if ids:
            docker(["rm", "-f", *ids], timeout=60,
                   env={"CLAUDE_CODE_OAUTH_TOKEN": "", "CLAUDE_TOKEN_FILE": ""})

    def _prepare(self, agent: dict) -> None:
        if agent["runtime"].get("admission") == "importing":
            raise RuntimeFailure("agent_import_in_progress", 409)
        # The Service must create the socket before Docker; never let bind-mount auto-create a directory.
        gateway = self.agents.root / agent["id"] / "gateway"
        try:
            st = gateway.lstat()
            sock = (gateway / "gateway.sock").lstat()
            safe = (stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid() and stat.S_IMODE(st.st_mode) == 0o700
                    and stat.S_ISSOCK(sock.st_mode) and sock.st_uid == os.getuid() and stat.S_IMODE(sock.st_mode) == 0o600)
        except OSError:
            safe = False
        if not safe:
            raise RuntimeFailure("agent_socket_not_ready", 409)
        if agent.get('imported'):
            docker(["image", "inspect", SIDECAR_IMAGE], timeout=30)
            docker(["image", "inspect", agent["runtime"].get("image") or self.image], timeout=30)
            refresh = self.agents.root / agent["id"] / "import-update.json"
            if refresh.is_file():
                command = ["uv", "run", "--offline", "--no-project", "--with", "PyYAML>=6.0.2,<7", "--with", "python-dotenv>=1,<2", "python"]
                result = subprocess.run([*command, str(Path(__file__).with_name('hermes_import.py')), 'refresh-managed',
                                         str(self.agents.root / agent["id"])], capture_output=True, text=True, timeout=60)
                if result.returncode:
                    raise RuntimeFailure("import_harness_update_failed")
        else:
            self.agents.add_provider_keys(agent)
            labels = sidecar_source_labels(self.runtime_dir)
            docker(["build", "--label", "org.opencontainers.image.source=" + labels["source"],
                    "--label", "org.opencontainers.image.revision=" + labels["revision"],
                    "-t", SIDECAR_IMAGE, str(self.runtime_dir / "sidecars")], timeout=1800)
        # A running agent could swap paths in its home while the root helper works there, so stop it first; `up`
        # starts it again with the new files.
        self._compose(agent, "stop", RESTRICTED_SERVICE, timeout=300)
        self._remove_claude_seeder(agent)
        self.sync_home(agent)

    def apply(self, agent: dict) -> dict:
        self._prepare(agent)
        project = self.project(agent["id"])
        # Reconcile actual endpoints/mounts, not only Compose's saved config hash. Legacy
        # projects can retain an endpoint without the `agent` alias after network migration,
        # leaving a healthy agent unreachable through the new socket relay.
        self._compose(agent, "up", "-d", "--force-recreate", "--remove-orphans", timeout=1800)
        return {"ok": True, "driver": "restricted", "project": project, **self.claude_status(agent)}

    def claude_status(self, agent: dict) -> dict:
        detail = ""
        if restricted(agent) and uses_claude_login(agent):
            detail = "claude_login_missing"
            if self.claude_source(agent):
                try:
                    ids = docker(["ps", "-q", "--filter", f"label=com.docker.compose.project={self.project(agent['id'])}",
                                  "--filter", "label=com.docker.compose.service=claude-init"], timeout=30).stdout.split()
                    if len(ids) == 1 and docker(["exec", ids[0], "python3", "/srv/claude-init.py", "--check"],
                                               timeout=30, check=False).returncode == 0:
                        detail = ""
                except (RuntimeFailure, subprocess.TimeoutExpired):
                    pass
        return {"status_detail": detail, "last_error": detail}

    def start(self, agent: dict) -> dict:
        result = self.apply(agent)
        return {"ok": True, "status_detail": result["status_detail"], "last_error": result["last_error"]}

    def stop(self, agent: dict) -> dict:
        # Preserve the original stop boundary (including SQLite's last close)
        # before removing the seeder. A failed stop must not revoke the config
        # underneath an agent that is still running.
        self._compose(agent, "stop", timeout=300)
        self._remove_claude_seeder(agent)
        return {"ok": True}


def sidecar_source_labels(runtime_dir: Path) -> dict[str, str]:
    """Label the reviewed upstream runtime, not the Service's unrelated HEAD."""
    text = (runtime_dir / "SOURCE.txt").read_text()
    source = re.search(r"^Source: (https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$", text, re.M)
    revision = re.search(r"^Commit: ([0-9a-f]{40})$", text, re.M)
    if source is None or revision is None:
        raise RuntimeFailure("sidecar_source_receipt_invalid")
    return {"source": source.group(1), "revision": revision.group(1)}


def verify_vendored(runtime_dir: Path) -> None:
    """The runtime is used exactly as reviewed: every file listed in SOURCE.txt must match its digest."""
    try:
        lines = (runtime_dir / "SOURCE.txt").read_text().splitlines()
    except OSError:
        raise SystemExit("restricted runtime: SOURCE.txt missing") from None
    listed = [line.split("  ", 1) for line in lines if re.fullmatch(r"[0-9a-f]{64}  \./\S+", line)]
    for required in ("./compose.yml", "./compose.claude-login.yml", "./claude_source.py", "./passthrough.py", "./sidecars/egress.py",
                     "./sidecars/upstream_dns.py", "./sidecars/hostname_policy.py", "./sidecars/claude-init.py",
                     "./sidecars/Dockerfile", "./sidecars/edge.py", "./conformance/inspect_check.py",
                     "./conformance/ingress_probe.py", "./conformance/in_agent.py", "./conformance/docker_credentials.py"):
        if not any(name == required for _, name in listed):
            raise SystemExit(f"restricted runtime: {required[2:]} is not listed in SOURCE.txt")
    for digest, name in listed:
        try:
            actual = hashlib.sha256((runtime_dir / name).read_bytes()).hexdigest()
        except OSError:
            raise SystemExit(f"restricted runtime: {name} missing") from None
        if actual != digest:
            raise SystemExit(f"restricted runtime: {name} differs from the reviewed revision")


def _override_codec(text: str):
    """How to read and write an app's Runtipi override: JSON as this helper writes it, or wam's tag-preserving YAML
    (issue 582: wam writes `networks: !override` there before a fresh agent's first install)."""
    def jloads(t):
        return json.loads(t)
    def jdumps(d):
        return json.dumps(d, indent=2) + "\n"
    stripped = text.strip()
    if not stripped or stripped.startswith("{"):
        try:
            if stripped:
                json.loads(stripped)
            return jloads, jdumps
        except ValueError:
            pass
    try:
        from wam.network import load_yaml, dump_yaml   # noqa: PLC0415  (on sys.path via --wam; never edited here)
    except ImportError:
        def refuse(t):
            raise ValueError("override is not JSON and wam's YAML reader is not available")
        return refuse, jdumps

    def yloads(t):
        doc = load_yaml(t)
        if doc is None:
            return {"services": {}}
        return doc
    return yloads, dump_yaml


class RuntipiDriver:
    """Local candidate through the real App Manager path (wizard-os-platform-contracts: host-dogfood-operations,
    'installing an unpublished local candidate'): same safety check, store layout, Runtipi install, apps.json."""

    def __init__(self, agents: Agents, image: str, proxy_image: str, wam_path: Path, home_mount: str):
        self.agents, self.image, self.proxy_image = agents, image, proxy_image
        self.home_mount, self.wam_path = home_mount, wam_path
        self.builder_dir = None   # None: wam's own home/builder (issue 810)
        sys.path.insert(0, str(wam_path))
        from wam import cli, private  # noqa: PLC0415  (wam is Miguel's; imported, never edited)
        self.cli, self.private = cli, private

    def project(self, agent_id: str) -> str:
        return f"agent-{agent_id}_{STORE}"

    def urn(self, agent: dict) -> str:
        return f"{agent['runtime']['app_id']}:{STORE}"

    def _package(self, agent: dict) -> Path:
        pkg = self.agents.root / agent["id"] / "package"
        (pkg / "runtipi").mkdir(parents=True, exist_ok=True)
        stock_home = f"${{ROOT_FOLDER_HOST}}/app-data/wizard-os/agents/{agent['id']}/home"
        (pkg / "wizard.md").write_text(wizard_md(agent))
        (pkg / "runtipi" / "config.json").write_text(config_doc(agent, version=agent.get("runtime", {}).get("version") or "0.1.0"))
        (pkg / "runtipi" / "docker-compose.yml").write_text(
            compose_doc(agent, image=self.image, proxy_image=self.proxy_image, home_source=stock_home, uid=1000, gid=1000, ports=False))
        git = ["git", "-C", str(pkg), "-c", "user.name=WizardOS", "-c", "user.email=agents@wizard.local"]
        if not (pkg / ".git").exists():
            subprocess.run(["git", "init", "-q", str(pkg)], check=True)
        subprocess.run([*git, "add", "-A"], check=True)
        subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", f"agent {agent['id']} package"], check=True, capture_output=True)
        return pkg

    def _recipe_service(self, agent: dict, service: str) -> dict | None:
        """`service` as the installed recipe (Runtipi's apps/<store>/<app>/docker-compose.yml) defines it, or None."""
        try:
            root = Path(self.cli.Config().runtipi_root)
            text = self._recipe_text(root / "apps" / STORE / agent["runtime"]["app_id"] / "docker-compose.yml")
            loads, _ = _override_codec(text)
            services = (loads(text) or {}).get("services") or {}
            found = services.get(service) if isinstance(services, dict) else None
            return found if isinstance(found, dict) else ({} if isinstance(services, dict) and service in services else None)
        except Exception:  # noqa: BLE001  (no readable recipe: treat it as a legacy one, as before)
            return None

    def _search_image_stale(self, agent: dict, override_services: dict) -> bool:
        """Issue 1019: this private agent's search sidecar runs an older tinfoil-proxy than the pinned one (an
        installed recipe or an earlier override still carries it), so it can't verify the websearch enclave."""
        if not wants_private_search(agent):
            return False
        main, _ = service_names(agent)
        name = f"{main}-search"
        written = override_services.get(name) if isinstance(override_services, dict) else None
        image = written.get("image") if isinstance(written, dict) else None
        if image is None:
            image = (self._recipe_service(agent, name) or {}).get("image")
        return is_proxy_image(image) and image != self.proxy_image

    def _builder_source(self) -> Path | None:
        """This box's builder bundle folder (wam's home/builder), or None (issue 810)."""
        given = getattr(self, "builder_dir", None)
        if given is None:
            cli = getattr(self, "cli", None)
            if cli is None:
                return None
            try:
                given = Path(cli.Config().home) / "builder"
            except Exception:  # noqa: BLE001  (no wam config: no system skills to share)
                return None
        return builder_source(given)

    def _claude_engine_source(self) -> dict | None:
        return running_claude_source()

    def claude_source(self, agent: dict, source=False) -> dict | None:
        """The login folder this agent's copy of the Claude sign-in comes from: whatever the running Claude engine
        mounts at /claude (the app's volume, or the host's Claude folder after `wam alongside`, issue 969). {} for an
        agent that must not have one. None: the engine can't be read (Claude app stopped or missing), so what the agent
        has stays as it is."""
        if restricted(agent) or not uses_claude_login(agent):
            return {}
        return (self._claude_engine_source() if source is False else source) or None

    def _add_claude_login(self, doc: dict, agent: dict, found: dict) -> None:
        main, _ = service_names(agent)
        uid, gid = 1000, 1000   # the user _package gives the agent
        if self.home_mount == "alongside":
            st = self.agents.home(agent["id"]).stat()
            uid, gid = st.st_uid, st.st_gid
        # The image the agent itself runs, which is on this box already.
        image = ((doc["services"].get(main) or {}).get("image") or (self._recipe_service(agent, main) or {}).get("image") or self.image)
        add_claude_login(doc, main, image, found, uid, gid)

    def _old_recipes(self, agent: dict, login: bool = True) -> list[tuple[Path, str]]:
        """The recipes of this agent that still mount the Claude app's folder (issue 1092; only looked at with `login`)
        or lack the container's locks (issue 1093), each with its corrected text. An agent keeps the recipe it was
        installed with. An override can't take a mount away, and the locks in both files would be refused as doubled."""
        main, _ = service_names(agent)
        app_id, found = agent["runtime"]["app_id"], []
        try:
            root = Path(self.cli.Config().runtipi_root)
        except Exception:  # noqa: BLE001  (no wam config: no installed recipe either, as in _builder_source)
            return found
        for path in (root / "apps" / STORE / app_id / "docker-compose.yml", root / "repos" / STORE / "apps" / app_id / "docker-compose.yml"):
            try:
                text = self._recipe_text(path)
            except FileNotFoundError:
                continue
            loads, dumps = _override_codec(text)
            try:
                doc = loads(text)
                before = copy.deepcopy(doc)
                if login:
                    strip_claude_login(doc, main)
                doc["services"][main].update(copy.deepcopy(AGENT_LOCKS))
            except Exception:  # noqa: BLE001  (never restart an agent for a recipe we can't correct)
                raise RuntimeFailure("recipe_unreadable") from None
            if doc != before:
                found.append((path, dumps(doc)))
        return found

    def _clean_recipes(self, agent: dict, login: bool = True) -> None:
        for path, text in self._old_recipes(agent, login):
            fresh = path.with_name(path.name + ".wizard-tmp")
            try:
                fresh.write_text(text)
                fresh.chmod(path.stat().st_mode & 0o777)
                fresh.replace(path)
            except OSError:
                self._in_runtipi('cat > "$1.wizard-tmp" && mv "$1.wizard-tmp" "$1"', path, text)

    def _recipe_text(self, path: Path) -> str:
        try:
            return path.read_text()
        except PermissionError:
            return self._in_runtipi('cat "$1"', path)

    def _in_runtipi(self, script: str, path: Path, text: str = "") -> str:
        """`script` on one of Runtipi's own files ($1), as root in its container, like _stock_recipe."""
        inside = Path("/data") / path.relative_to(Path(self.cli.Config().runtipi_root))
        run = subprocess.run(docker_cmd(["exec", "-i", "runtipi", "sh", "-c", script, "_", str(inside)]),
                             input=text, capture_output=True, text=True, timeout=60)
        if run.returncode:
            sys.stderr.write(f"[agent-runtime] could not reach {path}: {(run.stderr or '').strip()[:200]}\n")
            raise RuntimeFailure("recipe_unreachable")
        return run.stdout

    def _override(self, agent: dict, rt, claude_source=False) -> None:
        doc = {"services": {}}
        main, _ = service_names(agent)
        claude = self.claude_source(agent, claude_source)
        self._clean_recipes(agent, login=claude is not None)
        if self.home_mount == "alongside":
            home = self.agents.home(agent["id"])
            st = home.stat()
            service = doc["services"].setdefault(main, {})
            service["volumes"] = [f"{home}:/opt/data"] + service.get("volumes", [])
            service["environment"] = {"HERMES_UID": str(st.st_uid), "HERMES_GID": str(st.st_gid)}
        builder = None if restricted(agent) else self._builder_source()
        if builder:
            # Issue 810: the box's system skills, read-only, at the main agent's path (config.yaml lists them).
            doc["services"].setdefault(main, {}).setdefault("volumes", []).append(f"{builder}:{BUILDER_MOUNT}:ro")
        recipe_search = self._recipe_service(agent, f"{main}-search") if wants_private_search(agent) else None
        if wants_private_search(agent) and recipe_search is None:
            # Installed legacy recipes are not regenerated by start/apply. Add
            # the same reviewed service through Runtipi's final owner override.
            # A recipe from a current package already has it: adding it again
            # doubles its list fields and Runtipi refuses the app (issue 582,
            # "security_opt items at 0 and 1 are equal").
            doc["services"][f"{main}-search"] = private_search_service(agent, self.proxy_image)
            doc["services"].setdefault(main, {})["depends_on"] = [f"{main}-search"]
        elif wants_private_search(agent) and is_proxy_image(recipe_search.get("image")) \
                and recipe_search.get("image") != self.proxy_image:
            # Issue 1019: an installed recipe keeps the tinfoil-proxy it was packaged with; move only its image.
            doc["services"][f"{main}-search"] = {"image": self.proxy_image}
        if doc["services"] or claude is not None:
            # Merge into the app's override, never replace it: wam keeps its own blocks there (e.g. the app
            # network's `networks: !override`, YAML with compose tags), and the owner may have lines of his own.
            before = rt.req("GET", f"/user-config/{self.urn(agent)}") or {}
            text = before.get("dockerCompose") or ""
            loads, dumps = _override_codec(text)
            try:
                merged = loads(text) if text.strip() else {"services": {}}
                if not isinstance(merged, dict) or not isinstance(merged.get("services") or {}, dict):
                    raise ValueError()
                services = merged.get("services")
                if services is None:
                    services = merged["services"] = {}
                old = copy.deepcopy(merged)
                if claude is not None:
                    strip_claude_login(merged, main)
                if claude:
                    self._add_claude_login(merged, agent, claude)
                if not doc["services"] and merged == old:
                    return
                search_name = f"{main}-search"
                if search_name in services and search_name in doc["services"] and services[search_name] != doc["services"][search_name]:
                    # Issue 1019: the same service written earlier with an older tinfoil-proxy image is ours to
                    # move to the pinned image; any other difference is the owner's and refused as before.
                    old, new = services[search_name], doc["services"][search_name]
                    if not (isinstance(old, dict) and is_proxy_image(old.get("image"))
                            and {k: v for k, v in old.items() if k != "image"} == {k: v for k, v in new.items() if k != "image"}):
                        raise ValueError()
                for name, changes in doc["services"].items():
                    target = services.setdefault(name, {})
                    if target is None:
                        target = services[name] = {}
                    if not isinstance(target, dict):
                        raise ValueError()
                    for field, value in changes.items():
                        if field == "depends_on":
                            old = target.get(field, [])
                            if isinstance(old, dict):
                                target[field] = {**old, **{item: {"condition": "service_started"} for item in value}}
                            elif isinstance(old, list):
                                target[field] = list(dict.fromkeys(old + value))
                            else:
                                raise ValueError()
                        elif field == "environment":
                            old = target.get(field) or {}
                            if not isinstance(old, dict):
                                raise ValueError()
                            target[field] = {**old, **value}
                        elif field == "volumes":
                            old = target.get(field) or []
                            if not isinstance(old, list):
                                raise ValueError()
                            # our home mount replaces any earlier mount on the same target (/opt/data)
                            dests = {str(v).split(":")[1] for v in value if ":" in str(v)}
                            kept = [v for v in old if not (isinstance(v, str) and ":" in v and v.split(":")[1] in dests)]
                            target[field] = kept + [v for v in value if v not in kept]
                        else:
                            target[field] = value
            except (ValueError, TypeError, AttributeError, IndexError):
                raise RuntimeFailure("search_override_conflict") from None
            env = (before.get("appEnv") or "").rstrip("\n")
            payload = {"dockerCompose": dumps(merged), "appEnv": env + "\n" if env else ""}
            rt.req("PUT", f"/user-config/{self.urn(agent)}", payload)
            if wants_private_search(agent):
                # Runtipi stores each field with an extra trailing newline, so
                # verify the parsed override and the env text, not raw bytes.
                after = rt.req("GET", f"/user-config/{self.urn(agent)}")
                try:
                    same = (loads(after.get("dockerCompose") or "") == merged
                            and (after.get("appEnv") or "").rstrip("\n") == payload["appEnv"].rstrip("\n"))
                except ValueError:
                    same = False
                if not same:
                    raise RuntimeFailure("search_override_unverified")

    def _images(self, agent: dict) -> list[str]:
        return [self.image] + ([self.proxy_image] if (agent.get("model") or {}).get("provider") == "tinfoil" else [])

    def _ensure_images(self, agent: dict) -> None:
        """Runtipi's install runs `compose down --rmi all` before `up`, which deletes the agent images (4 GB for
        Hermes) and then fails `up` on a box that can't pull them in time. Pull them here once and pin each with a
        stopped keeper container, so the install can never remove them (an image in use by a container is kept)."""
        with IMAGES_LOCK:
            for image in self._images(agent):
                if docker(["image", "inspect", image], timeout=60, check=False).returncode:
                    docker(["pull", "-q", image], timeout=1800)
                keeper = "wizard-agent-image-" + re.sub(r"[^a-z0-9]+", "-", image.rsplit("/", 1)[-1].lower()).strip("-")
                found = docker(["ps", "-aq", "--filter", f"name=^{keeper}$"], timeout=60, check=False).stdout.split()
                if not found:
                    docker(["create", "--name", keeper, "--label", "wizard-os.agent-image-keeper=1", "--entrypoint", "true", image],
                           timeout=120)

    def prepare(self, provider: str) -> dict:
        """Issue 809: everything an agent on `provider` needs that doesn't need its key, fetched before the owner
        connects it (the Hermes image and, for Tinfoil, the proxy image, each kept by its keeper container), so the
        first apply no longer downloads anything."""
        stand_in = {"model": {"provider": provider}}
        self._ensure_images(stand_in)
        return {"ok": True, "images": self._images(stand_in)}

    def _install(self, agent: dict) -> dict:
        self._ensure_images(agent)
        pkg = self._package(agent)
        head = subprocess.run(["git", "-C", str(pkg), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
        p = self.private
        saved = (p.token, p.head_commit, p.fetch, p.pull)
        p.token = lambda: "local-candidate"
        p.head_commit = lambda repo, tok: head
        p.fetch = lambda repo, commit, dest, tok: (Path(dest).mkdir(parents=True, exist_ok=True), subprocess.run(
            f"git -C {shlex.quote(str(pkg))} archive {commit} | tar -x -C {shlex.quote(str(dest))}", shell=True, check=True))
        p.pull = lambda image, tok: None
        c = self.cli.Config()
        app_id = agent["runtime"]["app_id"]
        try:
            # wait=False: wam's own wait only ends on running/stopped, so a failed install (Runtipi drops the app
            # row) would hold the runtime lock for 15 minutes. Wait here and treat `missing` as the failure.
            if self._stock(c):
                # Issue 979: a stock-Runtipi box installs only apps in its git store (wam refuses the agent's local
                # package with "no app from wizard-os-agents/<id> in the Wizard store"). Put the checked recipe in
                # that store's folder ourselves, as stock Runtipi wants it, and install that record.
                rec = self._stock_recipe(c, app_id)
                result = self.cli.install(c, app_id, {}, wait=False, _record=rec)
            else:
                result = self.cli.install(c, f"wizard-os-agents/{app_id}", {}, wait=False)
        finally:
            p.token, p.head_commit, p.fetch, p.pull = saved
        status = self._settle(c.runtipi(), agent, {"running", "stopped"}, timeout=900)
        self.cli.write_registry(c, c.runtipi())
        if status not in {"running", "stopped"}:
            raise RuntimeFailure(f"install_{status}"[:60])
        return {**result, "status": status}

    def _stock(self, c) -> bool:
        """The box runs stock Runtipi (wizard-os#822: fresh installs since the release turned it on), not the fork."""
        try:
            from wam import stock_runtipi  # noqa: PLC0415  (on sys.path via --wam; older wam has no stock mode)
        except ImportError:
            return False
        return bool(stock_runtipi.on(Path(c.home)))

    def _stock_recipe(self, c, app_id: str) -> dict:
        """Issue 979: wam's own check and recipe for the local agent package (private.prepare, with the package
        stand-ins `_install` set), written to a scratch root and then into stock Runtipi's store folder
        (repos/<store>/apps/<id>, root's) through the Runtipi container, the way the stock store generator writes it:
        stock Runtipi only accepts its own categories, so the agent type is category `ai` with `wizard_type: agent`.
        Returns the record for cli.install."""
        with tempfile.TemporaryDirectory(prefix="wizard-agent-recipe-") as tmp:
            try:
                rec = self.private.prepare(Path(tmp), STORE, f"wizard-os-agents/{app_id}")
            except self.private.PrivateError as error:
                raise SystemExit(f"{app_id}: {error}") from None
            recipe = Path(tmp) / "repos" / STORE / "apps" / app_id
            cfg_path = recipe / "config.json"
            cfg = json.loads(cfg_path.read_text())
            cfg["categories"], cfg["wizard_type"] = ["ai"], "agent"
            cfg_path.write_text(json.dumps(cfg, indent=2) + "\n")
            packed = io.BytesIO()
            with tarfile.open(fileobj=packed, mode="w") as tar:
                tar.add(recipe, arcname=".")
        dst = f"/data/repos/{STORE}/apps/{app_id}"
        run = subprocess.run(docker_cmd(["exec", "-i", "runtipi", "sh", "-c",
                                         't="$1.tmp-$$"; rm -rf "$t"; mkdir -p "$t" && tar -x -C "$t" -f - '
                                         '&& rm -rf "$1" && mv "$t" "$1" || { rm -rf "$t"; exit 1; }', "_", dst]),
                             input=packed.getvalue(), capture_output=True, timeout=120)
        if run.returncode:
            sys.stderr.write(f"[agent-runtime] could not write the agent recipe into the store: "
                             f"{(run.stderr or b'').decode(errors='replace').strip()[:200]}\n")
            raise RuntimeFailure("store_recipe_failed")
        return rec

    def _settle(self, rt, agent: dict, want: set[str], timeout: int) -> str:
        """Wait for one of `want`; `missing` after the app was seen (or after a short grace) means Runtipi gave up."""
        deadline, grace, seen, status = time.time() + timeout, time.time() + 20, False, "unknown"
        while time.time() < deadline:
            try:
                status = ((rt.app(self.urn(agent)) or {}).get("app") or {}).get("status") or "missing"
            except Exception:  # noqa: BLE001  (RuntipiError: transient API errors keep waiting)
                status = "unknown"
            if status in want:
                return status
            if status == "missing" and (seen or time.time() > grace):
                return status
            seen = seen or status not in {"missing", "unknown"}
            time.sleep(3)
        return status

    def _installed(self, rt, agent: dict) -> bool:
        return agent["runtime"]["app_id"] in self.cli.installed_ids(rt)

    def apply(self, agent: dict) -> dict:
        refuse_level(agent)
        self.agents.add_provider_keys(agent)
        rt = self.cli.Config().runtipi()
        if not self._installed(rt, agent):
            # Runtipi keeps an owner override only for an app it knows: PUT /user-config before the first install
            # answers 404 APP_ERROR_APP_NOT_FOUND (issue 582, a fresh box's first private agent). Install first, then
            # write the override and restart once so the agent runs with it.
            try:
                try:
                    result = self._install(agent)
                except RuntimeFailure as failure:
                    # A fresh box's first agent install can end with Runtipi dropping the app ("network ... not
                    # found" while wam's app network is still being made, issue 582); the second attempt installs.
                    if failure.code != "install_missing" or self._installed(rt, agent):
                        raise
                    sys.stderr.write("[agent-runtime] first install of the agent app ended missing; trying once more\n")
                    result = self._install(agent)
            except SystemExit as error:
                sys.stderr.write(f"[agent-runtime] wam install refused: {str(error)[:300]}\n")
                raise RuntimeFailure("install_refused") from None
            try:
                self._override(agent, rt)
            except Exception:
                # Never leave the fresh app running on the package's stock home while the apply reads as failed.
                if result.get("status") == "running":
                    try:
                        self.stop(agent)
                    except Exception as error:  # noqa: BLE001  (best effort; the override failure is the answer)
                        sys.stderr.write(f"[agent-runtime] stop after a failed override failed: {str(error)[:200]}\n")
                raise
            if result.get("status") == "running":
                self._stopped(agent)
            started = self.start(agent)
            return {**started, "driver": "runtipi", "install": {k: result.get(k) for k in ("id", "urn", "status")}}
        self._override(agent, rt)
        self._stopped(agent)
        return self.start(agent)

    def _stopped(self, agent: dict) -> None:
        """Stop before a restart, and fail when it did not stop: Runtipi refuses a lifecycle job it can't validate
        (issue 582, a bad override) and the old container keeps running, so a start right after would report the
        stale agent as running and the new override would never take effect."""
        stopped = self.stop(agent)
        if stopped.get("status") != "stopped":
            raise RuntimeFailure(f"stop_{stopped.get('status') or 'unknown'}"[:60])

    def _restart_note(self, agent: dict) -> Path:
        return self.agents.root / agent["id"] / "runtime" / "restarting"

    def _note_restart(self, agent: dict) -> None:
        note = self._restart_note(agent)
        note.parent.mkdir(mode=0o700, exist_ok=True)
        note.touch()

    def _restart(self, agent: dict) -> None:
        """Our own restart of a running agent. Until it is up again a note in its folder says so, and
        reconcile_claude_logins tries again: a start that failed, or this helper ending in between, would leave it
        stopped for good (issue 1093). A start that works or a stop the owner asked for ends that."""
        self._note_restart(agent)
        try:
            self._stopped(agent)
        finally:
            self._note_restart(agent)   # stop() took it away
        self.start(agent)

    def start(self, agent: dict) -> dict:
        refuse_level(agent)
        self.agents.add_provider_keys(agent)
        rt = self.cli.Config().runtipi()
        rt.req("POST", f"/app-lifecycle/{self.urn(agent)}/start", {}, timeout=300)
        status = rt.wait_status(self.urn(agent), {"running"}, timeout=600)
        if status != "running":
            raise RuntimeFailure(f"start_{status}"[:60])
        self._restart_note(agent).unlink(missing_ok=True)
        return {"ok": True, "status": status}

    def stop(self, agent: dict) -> dict:
        rt = self.cli.Config().runtipi()
        rt.req("POST", f"/app-lifecycle/{self.urn(agent)}/stop", {}, timeout=300)
        status = rt.wait_status(self.urn(agent), {"stopped"}, timeout=300)
        self._restart_note(agent).unlink(missing_ok=True)
        return {"ok": status == "stopped", "status": status}

    def remove(self, agent: dict) -> bool:
        """Takes the agent's app out of Runtipi, so nothing (Runtipi after a reboot, `wam`, a repair) can start this
        agent there again. The agent's home is no part of the app and stays. False when there was no app."""
        c = self.cli.Config()
        rt = c.runtipi()
        if not self._installed(rt, agent):
            return False
        if ((rt.app(self.urn(agent)) or {}).get("app") or {}).get("status") != "stopped":
            self._stopped(agent)   # first: an app that can't be removed must not keep running either
        keep_image(self.agents, agent["id"], str((self._recipe_service(agent, service_names(agent)[0]) or {}).get("image") or ""))
        try:
            self.cli.uninstall(c, agent["runtime"]["app_id"], force=True)
        except SystemExit as error:
            sys.stderr.write(f"[agent-runtime] wam uninstall refused: {str(error)[:300]}\n")
        if self._installed(rt, agent):
            raise RuntimeFailure("old_app_not_removed", 503)
        return True

    def reconcile_builder_mounts(self, runs: Runs | None = None) -> dict:
        """Issue 810: agents installed before this helper had the system-skills mount get it once, when the helper
        starts (an update brings a new helper). The Agent Service may have updated first, so its config change alone
        can't be relied on to apply it. A running agent is restarted once; a stopped one only gets the override.
        Returns {agent id: outcome}; 'retry' means Runtipi did not answer yet."""
        done: dict = {}
        runs = runs or Runs(self.agents, self)
        builder = self._builder_source()
        for agent_id in runs.run_by(self):
            try:
                with runs.held(agent_id, "start") as (agent, chosen):
                    if chosen is not self:   # moved to an access level meanwhile
                        continue
                    rt = self.cli.Config().runtipi()
                    if not self._installed(rt, agent):
                        continue
                    text = (rt.req("GET", f"/user-config/{self.urn(agent)}") or {}).get("dockerCompose") or ""
                    loads, _ = _override_codec(text)
                    services = ((loads(text) if text.strip() else {}) or {}).get("services") or {}
                    main, _ = service_names(agent)
                    # Issue 1019: a private agent's search sidecar on an older tinfoil-proxy is moved to the pinned
                    # one the same way, also on a box without the system skills bundle.
                    stale = self._search_image_stale(agent, services)
                    if not builder and not stale:
                        continue
                    if not stale and has_builder_mount((services.get(main) or {}).get("volumes")):
                        done[agent_id] = "kept"
                        continue
                    status = ((rt.app(self.urn(agent)) or {}).get("app") or {}).get("status")
                    self._override(agent, rt)
                    if status == "running":
                        self._restart(agent)
                    done[agent_id] = "restarted" if status == "running" else "added"
            except RuntimeFailure as failure:
                done[agent_id] = f"failed:{failure.code}"
            except Exception as error:  # noqa: BLE001  (Runtipi not up yet after a reboot: try again later)
                sys.stderr.write(f"[agent-runtime] system skills mount for {agent_id}: {str(error)[:200]}\n")
                done[agent_id] = "retry"
        if done:
            sys.stderr.write(f"[agent-runtime] system skills mount: {json.dumps(done, sort_keys=True)}\n")
        return done

    def reconcile_in_background(self, runs: Runs, tries: int = 10, wait_s: float = 60.0) -> threading.Thread:
        def run():
            for attempt in range(tries):
                if "retry" not in {*runs.retire_apps().values(), *self.reconcile_builder_mounts(runs).values()}:
                    return
                time.sleep(wait_s)
        thread = threading.Thread(target=run, name="builder-mounts", daemon=True)
        thread.start()
        return thread

    def reconcile_claude_logins(self, runs: Runs | None = None) -> dict:
        """Every standard Claude agent has its own copy of the sign-in the running Claude engine uses, and no agent has
        the app's folder (issue 1092). Checked when the helper starts and every few minutes: that carries over agents
        installed before, and follows `wam alongside` (or `--off`) when it moves the engine's sign-in (issue 969). Every
        agent, on Claude or not, also gets the container's locks here (issue 1093). An agent that disagrees is set right,
        and a running one restarted once to pick it up.
        Returns {agent id: outcome} for the agents it changed; 'retry' means Runtipi did not answer yet."""
        done: dict = {}
        runs = runs or Runs(self.agents, self)
        source = self._claude_engine_source()
        for agent_id in runs.run_by(self):
            try:
                with runs.held(agent_id, "start") as (agent, chosen):
                    if chosen is not self:   # moved to an access level meanwhile
                        continue
                    want = self.claude_source(agent, source)
                    rt = self.cli.Config().runtipi()
                    if not self._installed(rt, agent):
                        continue
                    text = (rt.req("GET", f"/user-config/{self.urn(agent)}") or {}).get("dockerCompose") or ""
                    loads, _ = _override_codec(text)
                    have = (loads(text) if text.strip() else {}) or {}
                    main, _ = service_names(agent)
                    wanted: dict = {"services": {}}
                    if want:
                        self._add_claude_login(wanted, agent, want)
                    # The files can be right while a restart that failed after they were saved leaves the running agent
                    # on the old mounts: compare what the containers really mount too. No single running engine (None):
                    # no sign-in to follow, so that part stays as it is.
                    interrupted = self._restart_note(agent).exists()
                    signed_in = want is None or (claude_parts(have, main) == claude_parts(wanted, main)
                                                 and not self._runs_on_old_login(agent, want))
                    if signed_in and not self._old_recipes(agent, login=want is not None) and not interrupted:
                        continue
                    status = ((rt.app(self.urn(agent)) or {}).get("app") or {}).get("status")
                    runs_now = status == "running" or interrupted
                    if runs_now:
                        self._note_restart(agent)
                    self._override(agent, rt, source)
                    if runs_now:
                        self._restart(agent)
                    done[agent_id] = "restarted" if runs_now else "changed"
            except Exception as error:  # noqa: BLE001  (Runtipi not up yet, or one odd agent: never stop the others)
                sys.stderr.write(f"[agent-runtime] bringing {agent_id} up to date: {str(error)[:200]}\n")
                done[agent_id] = "retry"
        if done:
            sys.stderr.write(f"[agent-runtime] agents brought up to date: {json.dumps(done, sort_keys=True)}\n")
        return done

    def _mounts(self, agent: dict, service: str) -> dict | None:
        """{target: volume name or host folder} of a running container of this agent's app, None when there isn't
        exactly one or Docker can't say."""
        try:
            ids = docker(["ps", "-q", "--filter", f"label=com.docker.compose.project={self.project(agent['id'])}",
                          "--filter", f"label=com.docker.compose.service={service}"], timeout=30).stdout.split()
            if len(ids) != 1:
                return None
            mounts = json.loads(docker(["inspect", "--format", "{{json .Mounts}}", ids[0]], timeout=30).stdout or "[]")
            return {m["Destination"]: m.get("Name") if m.get("Type") == "volume" else m.get("Source") for m in mounts}
        except (RuntimeFailure, subprocess.TimeoutExpired, ValueError, TypeError, KeyError):
            return None

    def _runs_on_old_login(self, agent: dict, want: dict) -> bool:
        main, _ = service_names(agent)
        mounts = self._mounts(agent, main)
        if mounts is None:
            return False
        if CLAUDE_TARGET in mounts or (CLAUDE_LOGIN in mounts) != bool(want):
            return True
        source = (self._mounts(agent, claude_login_service(main)) or {}).get("/claude-app") if want else None
        return source is not None and source != want["source"]

    def watch_claude_logins(self, runs: Runs, every_s: float = 300.0) -> threading.Thread:
        def run():
            while True:
                try:
                    self.reconcile_claude_logins(runs)
                    runs.refresh_levels()
                except Exception as error:  # noqa: BLE001  (keep watching)
                    sys.stderr.write(f"[agent-runtime] claude login check failed: {str(error)[:200]}\n")
                time.sleep(every_s)
        thread = threading.Thread(target=run, name="claude-logins", daemon=True)
        thread.start()
        return thread


# ---------------------------------------------------------------- stopped runtime history authority

def runtime_home(driver, agent: dict) -> Path:
    """Configured home only: never derive authority paths from agent-controlled mounts."""
    home = driver.agents.home(agent['id'])
    # Stock Runtipi uses the same configured agent root, which must be the
    # app-data/wizard-os/agents root. Alongside mode explicitly overrides the bind.
    # Reject escaped/symlinked agent home directories before any host/sidecar read.
    try:
        root = driver.agents.root.resolve(strict=True)
        if home.is_symlink() or not home.resolve(strict=True).is_relative_to(root):
            raise ValueError()
    except (OSError, ValueError):
        raise RuntimeFailure("offline_census_unavailable", 503) from None
    return home


def read_index(driver, agent: dict, *, ids: bool = False) -> dict:
    home = runtime_home(driver, agent)
    try:
        uid, image = driver.reader(agent) if isinstance(driver, LevelDriver) else (AGENT_UID, SIDECAR_IMAGE)
        if not restricted(agent) and not isinstance(driver, LevelDriver):
            return index_snapshot(home, ids)
        # Restricted homes belong to 10000:10000 and are 0700. Never chmod them
        # or read as the helper owner/root. Reuse the home-sync sidecar image,
        # but no privileges, network, writable mount, or agent code/config.
        name = f"{driver.project(agent['id'])}-census-{secrets.token_hex(4)}"
        script = Path(__file__).with_name('offline_index.py').read_text()
        try:
            run = docker(["run", "--rm", "--name", name, "--network", "none", "--read-only",
                          "--user", f"{uid}:{uid}", "--cap-drop", "ALL",
                          "--security-opt", "no-new-privileges:true", "--pids-limit", "32", "--memory", "128m",
                          "--mount", f"type=bind,src={home},dst=/opt/data,readonly",
                          "--entrypoint", "python3", image, "-c", script,
                          "/opt/data", "ids" if ids else "stat"], timeout=30)
        except subprocess.TimeoutExpired:
            docker(["rm", "-f", name], timeout=10, check=False)
            raise RuntimeFailure("offline_census_timeout", 504) from None
        value = json.loads(run.stdout)
        if not isinstance(value, dict) or not isinstance(value.get('files'), dict):
            raise ValueError()
        for key in ('state.db', 'state.db-wal', 'state.db-shm', 'state.db-journal'):
            item = value['files'][key]
            if item != 'absent' and (not isinstance(item, list) or len(item) != 5
                                    or any(type(n) is not int or n < 0 for n in item)):
                raise ValueError()
        if ids and (not isinstance(value.get('ids'), list) or len(value['ids']) > 100000
                    or any(not isinstance(s, str) or not s or len(s) > 200 for s in value['ids'])):
            raise ValueError()
        return value
    except RuntimeFailure:
        raise
    except Exception:
        raise RuntimeFailure("offline_census_unavailable", 503) from None


def runtime_down_state(driver, agent: dict) -> dict:
    """Only driver-owned status/lifecycle metadata; no container env or content."""
    service = RESTRICTED_SERVICE if restricted(agent) else service_names(agent)[0]
    app_status = None
    if isinstance(driver, RuntipiDriver):
        try:
            rt = driver.cli.Config().runtipi()
            app_status = ((rt.app(driver.urn(agent)) or {}).get('app') or {}).get('status')
        except Exception:
            raise RuntimeFailure("runtime_generation_unavailable", 503) from None
        if app_status != 'stopped':
            raise RuntimeFailure("runtime_not_stopped", 503)
    found = docker(["ps", "-aq", "--filter", f"label=com.docker.compose.project={driver.project(agent['id'])}",
                    "--filter", f"label=com.docker.compose.service={service}"], timeout=10).stdout.split()
    if not found:
        return {'app': app_status, 'container': 'absent'}
    if len(found) != 1:
        raise RuntimeFailure("runtime_generation_unavailable", 503)
    run = docker(["inspect", "--format", '{{json .Id}}\n{{json .State}}\n{{json .RestartCount}}', found[0]], timeout=10)
    try:
        cid, state, restarts = [json.loads(line) for line in run.stdout.splitlines()]
        started, finished = state['StartedAt'], state['FinishedAt']
        if (not isinstance(cid, str) or not cid or state['Status'] != 'exited' or state['Running']
                or state.get('Restarting') or type(restarts) is not int or restarts < 0
                or any(not isinstance(t, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}T.+Z', t)
                       or t.startswith('0001-') for t in (started, finished))):
            raise ValueError()
        # Runtipi stop is compose down, not stop. A surviving container is not
        # its stable down state, even if exited (could be an out-of-band start).
        if isinstance(driver, RuntipiDriver):
            raise ValueError()
        return {'app': app_status, 'container': [cid, started, finished, restarts]}
    except (ValueError, KeyError, TypeError):
        raise RuntimeFailure("runtime_generation_unavailable", 503) from None


def inspect_runtime(driver, agent: dict) -> tuple[dict, dict]:
    """Stopped identity survives compose down and binds DB/WAL/SHM stat identity."""
    down = runtime_down_state(driver, agent)
    index = read_index(driver, agent)
    if runtime_down_state(driver, agent) != down:
        raise RuntimeFailure("runtime_generation_changed", 503)
    generation = hashlib.sha256(json.dumps([down, index['files']], sort_keys=True).encode()).hexdigest()
    return {"status": "stopped", "generation": generation}, {}


def offline_census(driver, agent: dict) -> dict:
    """Ids-only stopped census. Caller holds the same lock as stop/start/apply."""
    before, _ = inspect_runtime(driver, agent)
    index = read_index(driver, agent, ids=True)
    after, _ = inspect_runtime(driver, agent)
    if before != after:
        raise RuntimeFailure("runtime_generation_changed", 503)
    return {**after, "ids": index['ids']}


def same_hermes_refs() -> list[str]:
    """The approved lock's replaced engine images that carry the locked Hermes itself.

    Such a lock move changed only the image's add-ons (wizard-app-store#115: the Claude plugin), so an agent on
    one keeps its start and config changes. Any other Hermes stays behind the promotion gate.
    """
    lock = hermes_lock.load()
    if lock['state'] != 'approved':
        return []
    rows = lock.get('previous') or []
    return [row['runtime_image'] for row in (rows if isinstance(rows, list) else [rows])
            if all(row['hermes'].get(k) == lock['hermes'][k] for k in ('tag', 'commit', 'image'))]


def same_hermes_images() -> set[str]:
    """Their local image IDs."""
    ids = (docker(['image', 'inspect', '--format', '{{.Id}}', ref], timeout=60, check=False).stdout.strip() for ref in same_hermes_refs())
    return {i for i in ids if re.fullmatch(r'sha256:[0-9a-f]{64}', i)}


def guard_image_change(driver, agent):
    """Never converge an existing agent to a different Hermes during config/start.

    Compare immutable local image IDs, not mutable tag spellings. Stop/delivery
    stay available. Imports have their separately journalled lifecycle.
    """
    service = RESTRICTED_SERVICE if restricted(agent) else service_names(agent)[0]
    ids = docker(['ps', '-aq', '--filter', f'label=com.docker.compose.project={driver.project(agent["id"])}',
                  '--filter', f'label=com.docker.compose.service={service}'], timeout=60).stdout.split()
    if not ids:
        return  # first install consumes the exact frozen default
    if len(ids) != 1:
        raise RuntimeFailure('hermes_image_identity_ambiguous', 409)
    current = docker(['inspect', '--format', '{{.Image}}', ids[0]], timeout=60).stdout.strip()
    target = docker(['image', 'inspect', '--format', '{{.Id}}', DEFAULT_IMAGE], timeout=60, check=False).stdout.strip()
    if re.fullmatch(r'sha256:[0-9a-f]{64}', current) and (current == target or current in same_hermes_images()):
        return
    try:
        hermes_lock.authorize()
    except (ValueError, OSError):
        raise RuntimeFailure('hermes_updates_paused', 409) from None


def lifecycle_action(driver, agent: dict, action: str) -> dict:
    """Called only by Runs.act, under the agent's locks; a stop returns its seal atomically."""
    if isinstance(driver, ImportDriver):
        # Imports have no compose generation. Absence in a compose label lookup
        # MUST NOT mint a false stopped seal for an actually running import.
        if action in {'inspect', 'census'}:
            raise RuntimeFailure('import_offline_census_unavailable', 503)
        result = getattr(driver, action)(agent)
        if action == 'stop':
            return {**result, 'census': None, 'census_error': 'import_offline_census_unavailable'}
        return result
    if action == 'inspect':
        return inspect_runtime(driver, agent)[0]
    if action == 'census':
        return offline_census(driver, agent)
    if action in ('apply', 'start') and not agent.get('imported') and isinstance(driver, (ComposeDriver, RuntipiDriver, RestrictedDriver)):   # a LevelDriver keeps an agent's image itself
        guard_image_change(driver, agent)
    result = getattr(driver, action)(agent)
    if action == 'stop' and result.get('ok') is not False:
        try:
            result = {**result, 'census': offline_census(driver, agent)}
        except RuntimeFailure as error:
            # Stopping succeeded even if no authority can be sealed. Explicitly
            # report that fact; neither helper nor service may trust an empty set.
            result = {**result, 'census': None, 'census_error': error.code}
    return result


# ---------------------------------------------------------------- delivery (runs inside the agent container)

DELIVER_SCRIPT = r'''
import hashlib, json, re, sqlite3, sys
p = json.load(sys.stdin)
sys.path.insert(0, "/opt/hermes")
if p.get("hermes_src"):   # a host Hermes (issue 666): its checkout, when its venv does not carry it
    sys.path.insert(0, p["hermes_src"])
from hermes_state import SessionDB
sid, key, body, title, meta = p["session_id"], p["delivery_key"], p["body"], p["title"], p.get("display_metadata") or {}
def recap(text):
    m = re.search(r"\n\n\[WIZARD_STATUS_V1\][^\n]*?\[/WIZARD_STATUS_V1\]\s*$", text)
    return text[:m.start()] if m else text
db = SessionDB()
path = str(db.db_path)
try:
    if not db.get_session(sid):
        db.create_session(sid, "api_server", model=p.get("model"))
        try:
            db.set_session_title(sid, title)
        except ValueError:
            db.set_session_title(sid, title[:24].rstrip() + " · " + hashlib.sha256(sid.encode()).hexdigest()[:6])
    tip = db.get_compression_tip(sid) or sid
    with sqlite3.connect(path) as conn:
        rows = conn.execute("SELECT id,role,content,display_metadata FROM messages WHERE platform_message_id=?", (key,)).fetchall()
    if len(rows) > 1:
        raise SystemExit("duplicate_delivery_key")
    if rows:
        mid, role, saved, saved_meta = rows[0]
        saved_meta = json.loads(saved_meta or "{}")
        if role != "assistant" or recap(saved) != recap(body) or any(saved_meta.get(k) != v for k, v in meta.items() if k in ("report_id", "source_sha256", "provider", "model")):
            raise SystemExit("delivery_conflict")
        body = saved
    else:
        mid = db.append_message(tip, "assistant", body, platform_message_id=key, display_metadata=meta)
        db.set_session_hidden(tip, False); db.set_session_archived(tip, False); db.set_session_read(tip, False); db.touch_session_activity(tip)
    with sqlite3.connect(path) as conn:
        saved = conn.execute("SELECT role,content FROM messages WHERE id=?", (mid,)).fetchone()
    if tuple(saved) != ("assistant", body):
        raise SystemExit("readback_mismatch")
    print(json.dumps({"verified": True, "already_delivered": bool(rows), "session_id": tip, "message_id": mid, "title": db.get_session(tip).get("title")}))
finally:
    db.close()
'''


def delivery_payload(agent: dict, payload: dict) -> dict:
    need = {"session_id": str, "delivery_key": str, "body": str, "title": str}
    if not isinstance(payload, dict):
        raise RuntimeFailure("invalid_payload", 400)
    for name, kind in need.items():
        if not isinstance(payload.get(name), kind) or not payload[name]:
            raise RuntimeFailure(f"invalid_{name}", 400)
    if not re.fullmatch(r"[A-Za-z0-9._:-]{1,120}", payload["session_id"]) or len(payload["body"]) > 400_000:
        raise RuntimeFailure("invalid_payload", 400)
    meta = payload.get("display_metadata") if isinstance(payload.get("display_metadata"), dict) else {}
    return {"session_id": payload["session_id"], "delivery_key": payload["delivery_key"][:200], "body": payload["body"],
            "title": payload["title"][:60], "display_metadata": meta, "model": (agent.get("model") or {}).get("model")}


def delivery_receipt(run: subprocess.CompletedProcess) -> dict:
    if run.returncode:
        code = (run.stderr.strip().splitlines() or ["delivery_failed"])[-1]
        raise RuntimeFailure(code if re.fullmatch(r"[a-z_]{3,40}", code) else "delivery_failed")
    return json.loads(run.stdout.strip().splitlines()[-1])


def deliver(driver, agent: dict, payload: dict, *, container: str = "", user: str = "") -> dict:
    clean = delivery_payload(agent, payload)
    # A named container (the main agent's) needs no agent folder: before issue 666 it raised KeyError here.
    cid = container or (('agent-' + agent['id']) if isinstance(driver, ImportDriver) else container_for(
        driver.project(agent['id']), RESTRICTED_SERVICE if restricted(agent) else service_names(agent)[0]))
    user = user or (f'{os.getuid()}:{os.getgid()}' if isinstance(driver, ImportDriver) else f"{AGENT_UID}:{AGENT_UID}" if restricted(agent) else "hermes")
    if isinstance(driver, ImportDriver):
        label = docker(['inspect', '--format', '{{index .Config.Labels "wizard.import.id"}}', cid], timeout=10).stdout.strip()
        if label != agent['id']:
            raise RuntimeFailure('import_container_not_owned', 409)
    run = docker(["exec", "-i", "-u", user, cid, "/opt/hermes/.venv/bin/python", "-c", DELIVER_SCRIPT],
                 input_text=json.dumps(clean), timeout=120, check=False)
    return delivery_receipt(run)


# ---------------------------------------------------------------- the main agent (issue 666)

MAIN_ENGINE_SERVICES = ("hermes-agent-engine", "hermes-agent")   # a fresh box's hermes-agent app (Runtipi)
HERMES_LAUNCHERS = (".local/bin/hermes", ".local/share/pipx/venvs/hermes-agent/bin/hermes",
                    ".local/pipx/venvs/hermes-agent/bin/hermes", ".local/share/uv/tools/hermes-agent/bin/hermes")


def hermes_uid(cid: str) -> int | None:
    """The account Hermes runs as in this container, asked of the container itself."""
    run = docker(["exec", cid, "id", "-u", "hermes"], timeout=30, check=False) if cid else None
    return int(run.stdout) if run and not run.returncode and run.stdout.strip().isdigit() else None


SET_MODEL_SCRIPT = r'''
import asyncio, json, sys
p = json.load(sys.stdin)
sys.path.insert(0, p.get("hermes_src") or "/opt/hermes")
from hermes_cli.web_models import ModelAssignment
from hermes_cli.web_routers.models import set_model_assignment
done = asyncio.run(set_model_assignment(ModelAssignment(scope="main", provider=p["provider"], model=p["model"], confirm_expensive_model=True)))
if not isinstance(done, dict) or done.get("ok", True) is False:
    raise SystemExit("refused")
print("model_set")
'''


class MainAgent:
    """Where deliveries to `hermes` (the box's main agent) go. Nothing on a box names it (WAM's unit never passed
    --main-container and an alongside box's main Hermes is not a container at all), so it is found per delivery:
      1. --main-container, when given (as before);
      2. the host Hermes of an alongside box: --main-hermes-home, else alongside.json (mode alongside) in the
         WizardOS home next to the agents folder. The delivery script runs on the host with that Hermes's own
         Python and HERMES_HOME, as this (the owner's) user: same write, same read-back receipt as in a container;
      3. the one running hermes-agent engine container of a fresh box.
    Otherwise main_delivery_unavailable, as before."""

    def __init__(self, agents_root: Path | None, container: str = "", hermes_home: Path | None = None,
                 python: str = ""):
        self.root = Path(agents_root) if isinstance(agents_root, (str, Path)) and agents_root else None
        self.container = container
        self.hermes_home = Path(hermes_home).expanduser() if hermes_home else None
        self.python = python
        self._found: dict = {}

    def host_home(self) -> Path | None:
        if self.hermes_home:
            return self.hermes_home
        if not self.root:
            return None
        try:
            state = json.loads((self.root.parent / "alongside.json").read_text())
        except (OSError, ValueError):
            return None
        agent = state.get("agent") if isinstance(state, dict) and state.get("mode") == "alongside" else None
        home = agent.get("hermes_home") if isinstance(agent, dict) else None
        return Path(home) if isinstance(home, str) and Path(home).is_absolute() else None

    @staticmethod
    def _launcher_python(path: Path, depth: int = 0) -> list[str]:
        """The interpreter a `hermes` launcher runs: a console script's shebang, or the target of a one-line
        `exec <path>` shell wrapper (followed once)."""
        try:
            real = path.resolve()
            sibling = real.parent / "python"
            out = [str(sibling)] if sibling.is_file() else []
            with open(real, "rb") as f:
                head = f.read(4096).decode("utf-8", "replace").splitlines()
        except OSError:
            return []
        first = head[0] if head else ""
        if first.startswith("#!") and "python" in first.rsplit("/", 1)[-1]:
            exe = first[2:].strip().split()[0]
            if exe.startswith("/") and not exe.endswith("/env"):
                out.append(exe)
        elif first.startswith("#!") and depth == 0:
            for line in head[1:8]:
                m = re.match(r"\s*exec\s+(\S+)\s", line + " ")
                if m and m.group(1).startswith("/"):
                    out += MainAgent._launcher_python(Path(m.group(1).strip("'\"")), 1)
                    break
        return out

    def launchers(self, home: Path) -> list[Path]:
        names = [os.environ.get("WIZARD_HERMES_BIN", ""), str(home / "hermes-agent/.hermes/bin/hermes"),
                 shutil.which("hermes") or "", *(str(Path.home() / rel) for rel in HERMES_LAUNCHERS)]
        return [Path(n) for n in dict.fromkeys(filter(None, names)) if Path(n).is_file() and os.access(n, os.X_OK)]

    def runners(self, home: Path):
        """Ways to run a Python script inside this Hermes's environment, best first (lazily). Each is an argv whose
        last item is code that runs the script; see command(). A plain interpreter: [python, "-c", ""]."""
        if self.python:
            yield [self.python, "-c", ""]
            return
        repo = home / "hermes-agent"
        found = [str(repo / "venv/bin/python"), str(repo / ".venv/bin/python")]
        launchers = self.launchers(home)
        for launcher in launchers:
            found += self._launcher_python(launcher)
        for python in dict.fromkeys(found):
            if Path(python).is_file() and os.access(python, os.X_OK):
                yield [python, "-c", ""]
        # The official installer's launcher has no plain venv: it prints the command it runs Hermes with
        # (`--print-runtime-command`); its setup code, without the final hermes_cli start, runs our script instead.
        # Only asked of a launcher that has that flag: any other `hermes` never gets an argument it doesn't know.
        for launcher in launchers:
            runtime = self._runtime_command(launcher, home)
            if runtime:
                yield runtime

    @staticmethod
    def _knows_runtime_flag(launcher: Path) -> bool:
        try:
            text = launcher.resolve().read_bytes()[:262144]
        except OSError:
            return False
        if b"--print-runtime-command" in text:
            return True
        m = re.search(rb"^\s*exec\s+'?\"?(/[^\s'\"]+)", text, re.M)   # a one-line sh wrapper (~/.local/bin/hermes)
        try:
            return bool(m) and b"--print-runtime-command" in Path(m.group(1).decode()).resolve().read_bytes()[:262144]
        except (OSError, UnicodeDecodeError):
            return False

    @staticmethod
    def _runtime_command(launcher: Path, home: Path) -> list[str] | None:
        if not MainAgent._knows_runtime_flag(launcher):
            return None
        try:
            run = subprocess.run([str(launcher), "--print-runtime-command"], capture_output=True, text=True, timeout=30,
                                 env={**os.environ, "HERMES_HOME": str(home)}, stdin=subprocess.DEVNULL)
            argv = json.loads(run.stdout.strip().splitlines()[-1]) if run.returncode == 0 and run.stdout.strip() else None
        except (OSError, subprocess.SubprocessError, ValueError, IndexError):
            return None
        if not (isinstance(argv, list) and len(argv) >= 3 and all(isinstance(a, str) for a in argv) and argv[-2] == "-c"):
            return None
        code = argv[-1]
        at = code.rfind("runpy.run_module('hermes_cli.main'")
        if at < 0 or not argv[0].startswith("/"):
            return None
        return [*argv[:-1], code[:at]]

    @staticmethod
    def command(runner: list[str], script: str) -> list[str]:
        prefix = runner[-1]
        return [*runner[:-1], prefix + f"exec(compile({script!r}, '<wizard-delivery>', 'exec'))" if prefix else script]

    def host_runner(self, home: Path) -> list[str]:
        """The first runner that can open this Hermes's session store; remembered once found."""
        key = str(home)
        if self._found.get(key):
            return self._found[key]
        env = {**os.environ, "HERMES_HOME": key}
        probe = f"import sys; sys.path.insert(0, {str(home / 'hermes-agent')!r}); import hermes_state; hermes_state.SessionDB"
        for runner in self.runners(home):
            try:
                run = subprocess.run(self.command(runner, probe), capture_output=True, text=True, timeout=60, env=env,
                                     cwd=key, stdin=subprocess.DEVNULL)
            except (OSError, subprocess.SubprocessError):
                continue
            if run.returncode == 0:
                self._found[key] = runner
                return runner
        raise RuntimeFailure("main_hermes_python_not_found", 503)

    def deliver_host(self, home: Path, payload: dict) -> dict:
        clean = delivery_payload({"id": "hermes", "model": {}}, payload)
        if not (home / "config.yaml").is_file() and not (home / "state.db").is_file():
            raise RuntimeFailure("main_hermes_home_missing", 503)
        db = home / "state.db"
        # The delivery writes as this user: never into another user's Hermes (its files would end up unreadable).
        if (db if db.exists() else home).stat().st_uid != os.getuid():
            raise RuntimeFailure("main_hermes_other_user", 409)
        runner = self.host_runner(home)
        clean["hermes_src"] = str(home / "hermes-agent")
        try:
            run = subprocess.run(self.command(runner, DELIVER_SCRIPT), input=json.dumps(clean), capture_output=True,
                                 text=True, timeout=120, env={**os.environ, "HERMES_HOME": str(home)}, cwd=str(home))
        except subprocess.TimeoutExpired:
            raise RuntimeFailure("delivery_timeout", 504)
        except OSError:
            raise RuntimeFailure("main_hermes_python_not_found", 503)
        return delivery_receipt(run)

    def engine_container(self) -> str:
        try:
            run = docker(["ps", "--format", '{{.ID}} {{.Label "com.docker.compose.service"}}'], timeout=30, check=False)
        except (OSError, subprocess.SubprocessError):
            return ""
        if run.returncode:
            return ""
        rows = [line.split(None, 1) for line in run.stdout.splitlines() if len(line.split(None, 1)) == 2]
        for service in MAIN_ENGINE_SERVICES:
            hits = [cid for cid, name in rows if name.strip() == service]
            if len(hits) == 1:
                return hits[0]
            if hits:
                raise RuntimeFailure("main_container_ambiguous", 409)
        return ""

    def deliver(self, driver, payload: dict) -> dict:
        main = {"id": "hermes", "model": {}}
        if self.container:
            return deliver(driver, main, payload, container=self.container)
        home = self.host_home()
        if home:
            return self.deliver_host(home, payload)
        delivery_payload(main, payload)   # refuse a bad body before looking for a container
        cid = self.engine_container()
        if not cid:
            raise RuntimeFailure("main_delivery_unavailable", 503)
        return deliver(driver, main, payload, container=cid, user=self.store_owner(cid))

    def data_folder(self) -> str:
        """The host folder that is this box's main Hermes home, '' when it can't be told (issue 1089)."""
        home = self.host_home()
        if home:
            return str(home)
        cid = self.container or self.engine_container()
        run = docker(["inspect", "--format", '{{range .Mounts}}{{if eq .Destination "/opt/data"}}{{.Source}}{{end}}{{end}}', cid],
                     timeout=30, check=False) if cid else None
        return run.stdout.strip() if run and not run.returncode else ""

    def engine_uid(self) -> int | None:
        """The account the main Hermes container runs as (HERMES_UID); None for a host Hermes or none at all."""
        return hermes_uid("" if self.host_home() else self.container or self.engine_container())

    def set_model(self, payload) -> dict:
        """The main agent's model for new chats, through stock Hermes's own writer (issue 1089)."""
        if not isinstance(payload, dict) or set(payload) != {"provider", "model"} \
                or not all(isinstance(v, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,119}", v) for v in payload.values()):
            raise RuntimeFailure("invalid_payload", 400)
        home = self.host_home()
        if home and not self.container:
            if home.stat().st_uid != os.getuid():
                raise RuntimeFailure("main_hermes_other_user", 409)
            run = subprocess.run(self.command(self.host_runner(home), SET_MODEL_SCRIPT), capture_output=True, text=True, timeout=120,
                                 input=json.dumps({**payload, "hermes_src": str(home / "hermes-agent")}),
                                 env={**os.environ, "HERMES_HOME": str(home)}, cwd=str(home))
        else:
            cid = self.container or self.engine_container()
            if not cid:
                raise RuntimeFailure("main_agent_unavailable", 503)
            run = docker(["exec", "-i", "-u", self.store_owner(cid), cid, "/opt/hermes/.venv/bin/python", "-c", SET_MODEL_SCRIPT],
                         input_text=json.dumps(payload), timeout=120, check=False)
        if run.returncode or not run.stdout.strip().endswith("model_set"):
            raise RuntimeFailure("main_model_not_set", 502)
        return {"ok": True}

    @staticmethod
    def store_owner(cid: str) -> str:
        """Write as whoever owns the engine's session store (a fresh box runs its Hermes as the owner's uid)."""
        run = docker(["exec", cid, "stat", "-c", "%u:%g", "/opt/data/state.db"], timeout=30, check=False)
        owner = run.stdout.strip() if not run.returncode else ""
        return owner if re.fullmatch(r"[0-9]{1,10}:[0-9]{1,10}", owner) else "hermes"


# ---------------------------------------------------------------- file placement (only the agent's inbox, as its uid)

PLACE_LIMIT = 25 * 1024 * 1024
PLACE_SCRIPT = r'''
import base64, datetime, hashlib, json, os, re, sys
p = json.load(sys.stdin)
data = base64.b64decode(p["data_base64"], validate=True)
if not 0 < len(data) <= 25 * 1024 * 1024 or hashlib.sha256(data).hexdigest() != p["sha256"]:
    raise SystemExit("invalid_file")
name = p["filename"]
if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,199}", name):
    raise SystemExit("invalid_filename")
day = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
fd = os.open("/opt/data", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    for part in ("inbox", day):
        try:
            os.mkdir(part, 0o700, dir_fd=fd)
        except FileExistsError:
            pass
        next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        os.close(fd)
        fd = next_fd
    # A content-qualified name is idempotent without overwriting existing agent files.
    try:
        out = os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        created = True
    except FileExistsError:
        out = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        created = False
    with os.fdopen(out, "r+b" if created else "rb") as f:
        if created:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
            f.seek(0)
        if hashlib.sha256(f.read(25 * 1024 * 1024 + 1)).hexdigest() != p["sha256"]:
            raise SystemExit("file_conflict")
finally:
    os.close(fd)
print(json.dumps({"verified": True, "path": "/opt/data/inbox/" + day + "/" + name, "bytes": len(data), "sha256": p["sha256"]}))
'''


def place(driver, agent: dict, payload: dict) -> dict:
    import base64
    if (agent.get("permissions") or {}).get("files") == "none":
        raise RuntimeFailure("agent_files_disabled", 409)
    raw = payload.get("data_base64")
    if not isinstance(raw, str) or len(raw) > 4 * ((PLACE_LIMIT + 2) // 3):
        raise RuntimeFailure("file_too_large", 413)
    try:
        data = base64.b64decode(raw, validate=True)
    except ValueError:
        raise RuntimeFailure("invalid_file", 400)
    if not 0 < len(data) <= PLACE_LIMIT:
        raise RuntimeFailure("file_too_large", 413)
    digest = hashlib.sha256(data).hexdigest()
    if payload.get("sha256") != digest:
        raise RuntimeFailure("file_hash_mismatch", 400)
    name = payload.get("filename")
    if not isinstance(name, str) or not name:
        raise RuntimeFailure("invalid_filename", 400)
    name = re.sub(r"[^A-Za-z0-9._-]", "_", name.replace("\\", "/").split("/")[-1]).lstrip("._-") or "attachment"
    name = digest[:16] + "-" + name[:180]
    clean = {"filename": name, "data_base64": raw, "sha256": digest}
    service = RESTRICTED_SERVICE if restricted(agent) else service_names(agent)[0]
    cid = container_for(driver.project(agent["id"]), service)
    user = f"{AGENT_UID}:{AGENT_UID}" if restricted(agent) else "hermes"
    result = docker(["exec", "-i", "-u", user, cid, "/opt/hermes/.venv/bin/python", "-c", PLACE_SCRIPT],
                    input_text=json.dumps(clean), timeout=60, check=False)
    if result.returncode:
        raise RuntimeFailure("file_placement_failed", 502)
    return json.loads(result.stdout.strip().splitlines()[-1])


# Large owner attachments (long recordings): raw bytes streamed through `docker exec -i`, never base64 JSON.
# Keep equal to AGENT_FILE_PLACE_LIMIT in server/agent-files.mjs.
PLACE_STREAM_LIMIT = 2 * 1024 * 1024 * 1024
PLACE_STREAM_RESERVE = 256 * 1024 * 1024   # free space left in the agent's home after the copy
PLACE_STREAM_ERRORS = {"insufficient_space": 507, "file_hash_mismatch": 400, "invalid_file": 400,
                       "invalid_filename": 400, "file_conflict": 409}
PLACE_STREAM_SCRIPT = r"""
import datetime, errno, hashlib, json, os, re, sys
src = sys.stdin.buffer
p = json.loads(src.readline())
name, size, want = p["filename"], p["bytes"], p["sha256"]
if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,199}", name):
    raise SystemExit("invalid_filename")
if not isinstance(size, int) or not 0 < size <= %(limit)d:
    raise SystemExit("invalid_file")
def digest(f):
    h = hashlib.sha256()
    for block in iter(lambda: f.read(1 << 20), b""):
        h.update(block)
    return h.hexdigest()
def verified():
    print(json.dumps({"verified": True, "path": "/opt/data/inbox/" + day + "/" + name, "bytes": size, "sha256": want}))
def existing():
    try:
        out = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    except FileNotFoundError:
        return False
    except OSError:
        raise SystemExit("file_conflict")
    with os.fdopen(out, "rb") as f:
        if digest(f) != want:
            raise SystemExit("file_conflict")
    return True
day = datetime.datetime.now(datetime.timezone.utc).strftime("%%Y-%%m-%%d")
fd = os.open("/opt/data", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    for part in ("inbox", day):
        try:
            os.mkdir(part, 0o700, dir_fd=fd)
        except FileExistsError:
            pass
        next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        os.close(fd)
        fd = next_fd
    # A content-qualified name is idempotent without overwriting existing agent files.
    if existing():
        verified()
        raise SystemExit(0)
    room = os.statvfs(fd)
    if room.f_bavail * room.f_frsize < size + %(reserve)d:
        raise SystemExit("insufficient_space")
    partial = ".partial-" + os.urandom(8).hex()
    out = os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
    try:
        h, left = hashlib.sha256(), size
        with os.fdopen(out, "wb") as f:
            while left:
                block = src.read(min(1 << 20, left))
                if not block:
                    raise SystemExit("invalid_file")
                h.update(block)
                f.write(block)
                left -= len(block)
            if src.read(1):
                raise SystemExit("invalid_file")
            f.flush()
            os.fsync(f.fileno())
        if h.hexdigest() != want:
            raise SystemExit("file_hash_mismatch")
        try:
            os.link(partial, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
        except FileExistsError:
            if not existing():
                raise SystemExit("file_conflict")
    except OSError as error:
        if error.errno in (errno.ENOSPC, errno.EDQUOT):
            raise SystemExit("insufficient_space")
        raise
    finally:
        try:
            os.unlink(partial, dir_fd=fd)
        except FileNotFoundError:
            pass
finally:
    os.close(fd)
verified()
""" % {"limit": PLACE_STREAM_LIMIT, "reserve": PLACE_STREAM_RESERVE}


def docker_stream(args: list[str], header: bytes, source, length: int, timeout: int) -> tuple[int, str, str]:
    """Run docker with `header` + exactly `length` bytes of `source` on stdin; always drain `source`.

    A watchdog kills the process once `timeout` passes, also while stdin writes are blocked.
    stdout/stderr are read by their own threads from the start and the process is reaped with
    wait(), never communicate(): communicate() after closing stdin raises "flush of closed file"
    on Python 3.12.3 (the box's interpreter, issue 507), and a chatty child can no longer fill a
    pipe and stall the upload."""
    proc = subprocess.Popen(docker_cmd(args), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    expired = threading.Event()
    output = {"out": b"", "err": b""}

    def drain(key, pipe):
        try:
            output[key] = pipe.read()
        except (OSError, ValueError):
            pass
    readers = [threading.Thread(target=drain, args=(key, pipe), daemon=True)
               for key, pipe in (("out", proc.stdout), ("err", proc.stderr))]
    for reader in readers:
        reader.start()

    def kill():
        expired.set()
        proc.kill()
    watchdog = threading.Timer(timeout, kill)
    watchdog.daemon = True
    watchdog.start()
    left, open_pipe = length, True
    try:
        try:
            proc.stdin.write(header)
        except (BrokenPipeError, OSError):
            open_pipe = False
        while left > 0:
            try:
                block = source.read(min(1 << 20, left))
            except OSError:
                break
            if not block:
                break
            left -= len(block)
            if open_pipe:
                try:
                    proc.stdin.write(block)
                except (BrokenPipeError, OSError):
                    open_pipe = False   # refused early or killed; keep reading so the client gets an answer
        try:
            proc.stdin.close()
        except (BrokenPipeError, OSError):
            pass
        proc.wait()
    finally:
        watchdog.cancel()
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        for reader in readers:
            reader.join(5)
        for pipe in (proc.stdout, proc.stderr):
            try:
                pipe.close()
            except OSError:
                pass
    if expired.is_set():
        raise RuntimeFailure("file_placement_timeout", 504)
    if left:
        raise RuntimeFailure("invalid_file", 400)
    return proc.returncode, output["out"].decode("utf-8", "replace"), output["err"].decode("utf-8", "replace")


class BoundedReader:
    """Reads at most `length` bytes of a request body and can discard the rest."""

    def __init__(self, raw, length: int):
        self.raw, self.left = raw, length

    def read(self, size: int) -> bytes:
        block = self.raw.read(min(size, self.left)) if self.left > 0 else b""
        self.left -= len(block)
        return block

    def drain(self) -> None:
        while self.left > 0 and self.read(1 << 20):
            pass


def place_stream(driver, agent: dict, meta: dict, source, length: int) -> dict:
    from urllib.parse import unquote
    if (agent.get("permissions") or {}).get("files") == "none":
        raise RuntimeFailure("agent_files_disabled", 409)
    if not 0 < length <= PLACE_STREAM_LIMIT:
        raise RuntimeFailure("file_too_large", 413)
    digest = meta.get("sha256")
    if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise RuntimeFailure("file_hash_mismatch", 400)
    name = unquote(meta.get("filename") or "")
    if not name:
        raise RuntimeFailure("invalid_filename", 400)
    name = re.sub(r"[^A-Za-z0-9._-]", "_", name.replace("\\", "/").split("/")[-1]).lstrip("._-") or "attachment"
    name = digest[:16] + "-" + name[:180]
    service = RESTRICTED_SERVICE if restricted(agent) else service_names(agent)[0]
    cid = container_for(driver.project(agent["id"]), service)
    user = f"{AGENT_UID}:{AGENT_UID}" if restricted(agent) else "hermes"
    header = (json.dumps({"filename": name, "bytes": length, "sha256": digest}) + "\n").encode()
    code, out, err = docker_stream(["exec", "-i", "-u", user, cid, "/opt/hermes/.venv/bin/python", "-c", PLACE_STREAM_SCRIPT],
                                   header, source, length, timeout=120 + length // (1024 * 1024))
    if code:
        reason = (err.strip().splitlines() or [""])[-1]
        if reason in PLACE_STREAM_ERRORS:
            raise RuntimeFailure(reason, PLACE_STREAM_ERRORS[reason])
        raise RuntimeFailure("file_placement_failed", 502)
    return json.loads(out.strip().splitlines()[-1])


# ---------------------------------------------------------------- file fetch (agent -> owner: MEDIA lines, read as its uid)

FETCH_LIMIT = 25 * 1024 * 1024
FETCH_SCRIPT = r'''
import base64, hashlib, json, os, stat, sys
p = json.load(sys.stdin)
parts = p["path"].split("/")[3:]   # /opt/data/<parts>
fd = os.open("/opt/data", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    for part in parts[:-1]:
        next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        os.close(fd)
        fd = next_fd
    try:
        out = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    except OSError:
        raise SystemExit("file_missing")
    with os.fdopen(out, "rb") as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= 25 * 1024 * 1024:
            raise SystemExit("file_unavailable")
        data = f.read(25 * 1024 * 1024 + 1)
finally:
    os.close(fd)
if not 0 < len(data) <= 25 * 1024 * 1024:
    raise SystemExit("file_unavailable")
print(json.dumps({"verified": True, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(), "data_base64": base64.b64encode(data).decode()}))
'''
FETCH_PATH = re.compile(r"/opt/data(?:/(?!\.\.?(?:/|$))[A-Za-z0-9._ ()+,@=-]{1,200}){1,16}")


def fetch(driver, agent: dict, payload: dict) -> dict:
    """Read one regular file from the agent's own /opt/data as the agent's uid (no symlinks, bounded)."""
    if (agent.get("permissions") or {}).get("files") == "none":
        raise RuntimeFailure("agent_files_disabled", 409)
    path = payload.get("path")
    if not isinstance(path, str) or not FETCH_PATH.fullmatch(path):
        raise RuntimeFailure("invalid_path", 400)
    service = RESTRICTED_SERVICE if restricted(agent) else service_names(agent)[0]
    cid = container_for(driver.project(agent["id"]), service)
    user = f"{AGENT_UID}:{AGENT_UID}" if restricted(agent) else "hermes"
    result = docker(["exec", "-i", "-u", user, cid, "/opt/hermes/.venv/bin/python", "-c", FETCH_SCRIPT],
                    input_text=json.dumps({"path": path}), timeout=60, check=False)
    if result.returncode:
        raise RuntimeFailure("file_unavailable", 404)
    return json.loads(result.stdout.strip().splitlines()[-1])


# Issue 1089: a level agent's home is another account's, so the Agent Service reads the pages its owner or a grant opens
# (memory, skills, notes) through here, as the agent. Names come back as they are; the Service applies its own path
# rules to them (server/agent-bridge.mjs safeStateParts) before it asks and before it answers.
STATE_SCRIPT = r'''
import json, os, stat, sys
CAP, FILES, TOTAL = 64 * 1024, 200, 4 * 1024 * 1024
p = json.load(sys.stdin)
home = os.open("/opt/data", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
def opened(parts, flags):
    fd = os.dup(home)
    for n, part in enumerate(parts):
        nxt = os.open(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | (flags if n == len(parts) - 1 else os.O_DIRECTORY), dir_fd=fd)
        os.close(fd)
        fd = nxt
    return fd
def text(parts):
    with os.fdopen(opened(parts, 0), "rb") as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise SystemExit("path_refused")
        data = f.read(CAP + 1)
    if len(data) > CAP:
        raise SystemExit("too_large")
    if b"\0" in data:
        raise SystemExit("path_refused")
    return data.decode("utf-8", "replace")
parts = p["path"].split("/")
if not p.get("list"):
    try:
        print(json.dumps({"text": text(parts)}))
    except OSError as error:
        raise SystemExit("missing" if isinstance(error, FileNotFoundError) else "path_refused")
    raise SystemExit
entries, texts, seen, total, cut = [], {}, 0, 0, False
def walk(at, depth):
    global seen, total, cut
    if depth > 10 or seen >= FILES:
        cut = True
        return
    try:
        fd = opened(at, os.O_DIRECTORY)
    except OSError:
        return
    with os.scandir(fd) as rows:
        rows = sorted(((r.name, r.is_dir(follow_symlinks=False), r.is_file(follow_symlinks=False)) for _, r in zip(range(FILES + 1), rows)))
    os.close(fd)
    for name, folder, file in rows:
        seen += 1
        if seen > FILES:
            cut = True
            return
        if folder:
            walk(at + [name], depth + 1)
        elif file:
            entries.append("/".join(at + [name]))
            if p.get("texts") and total < TOTAL and name.lower().endswith((".md", ".txt")):
                try:
                    texts[entries[-1]] = text(at + [name])
                    total += len(texts[entries[-1]])
                except (OSError, SystemExit):
                    pass
walk(parts, 0)
print(json.dumps({"entries": entries, "truncated": cut, "texts": texts}))
'''
STATE_PATH = re.compile(r"[A-Za-z0-9][A-Za-z0-9 _.-]{0,199}(?:/[A-Za-z0-9][A-Za-z0-9 _.-]{0,199}){0,12}")


def read_state(driver, agent: dict, payload: dict) -> dict:
    path = payload.get("path")
    if not isinstance(path, str) or len(path) > 300 or not STATE_PATH.fullmatch(path):
        raise RuntimeFailure("invalid_path", 400)
    if not isinstance(driver, LevelDriver):   # every other home is read where it is, or not at all
        raise RuntimeFailure("state_unavailable", 409)
    cid = container_for(driver.project(agent["id"]), service_names(agent)[0])
    result = docker(["exec", "-i", "-u", "hermes", cid, "/opt/hermes/.venv/bin/python", "-c", STATE_SCRIPT],
                    input_text=json.dumps({"path": path, "list": payload.get("list") is True, "texts": payload.get("texts") is True}), timeout=30, check=False)
    if result.returncode:
        reason = (result.stderr.strip().splitlines() or [""])[-1]
        raise RuntimeFailure(reason if reason in ("missing", "too_large", "path_refused") else "state_unavailable", 404 if reason == "missing" else 409)
    return json.loads(result.stdout.strip().splitlines()[-1])


# ---------------------------------------------------------------- HTTP

class ImportDriver:
    """Existing host helper, own-home only; never route an import through Runtipi install."""
    def __init__(self, agents):
        self.agents = agents

    def _action(self, agent, action):
        path = self.agents.root / agent['id'] / 'import-journal.json'
        interpreter = os.environ.get('WIZARD_IMPORT_PYTHON')
        command = ([interpreter] if interpreter else ['uv', 'run', '--no-project', '--with', 'PyYAML>=6.0.2,<7', 'python'])
        result = subprocess.run([*command, str(Path(__file__).with_name('hermes_import.py')), 'lifecycle', str(path), action],
                                capture_output=True, text=True, timeout=180)
        if result.returncode:
            raise RuntimeFailure('import_lifecycle_failed', 502)
        return json.loads(result.stdout)

    def start(self, agent):
        return self._action(agent, 'start')

    def stop(self, agent):
        return self._action(agent, 'stop')

    def apply(self, agent):
        return self._action(agent, 'apply')


def driver_for(agent: dict, driver, restricted_driver, level_driver=None, action: str = ""):
    """A restricted agent runs only in the restricted runtime; it never falls back to the default driver. Nor does an
    agent with an access level, or any extra agent of a box with separate accounts (issue 1089)."""
    if needs_level(agent):
        if agent.get("imported"):   # it runs as this helper's own account, which there owns Docker and the app data
            if action in ("apply", "start"):
                raise RuntimeFailure("access_import_unsupported", 409)
        elif level_driver is None:
            raise RuntimeFailure("level_runtime_unavailable", 503)
        else:
            return level_driver
    if restricted(agent):
        if restricted_driver is None:
            raise RuntimeFailure("restricted_runtime_unavailable", 503)
        return restricted_driver
    if agent.get('imported') == {'schema': 1, 'format': 'hermes'}:
        return ImportDriver(driver.agents)
    return driver


class Runs:
    """The one place that starts, stops or re-applies an extra agent (issue 1089): the HTTP API and the helper's own
    restarts (system skills, Claude's sign-in) all come through `held`. It reads the record under the agent's lock and
    picks the driver from it, so an agent that moved to an access level is never started the old way, whoever asks."""

    def __init__(self, agents: Agents, driver, restricted_driver=None, level_driver=None):
        self.agents, self.driver, self.restricted_driver, self.level_driver = agents, driver, restricted_driver, level_driver

    def driver_for(self, agent: dict, action: str = ""):
        return driver_for(agent, self.driver, self.restricted_driver, self.level_driver, action)

    @contextmanager
    def held(self, agent_id: str, action: str):
        """(record, driver) under the agent's lock. Restricted and level agents share no state between agents; every
        other driver also takes the global lock (RuntipiDriver._install patches process-wide wam.private functions)."""
        with agent_lock(agent_id), import_process_lock(self.agents, agent_id):
            agent = self.agents.read(agent_id)
            chosen = self.driver_for(agent, action)
            own = chosen is self.level_driver or (self.restricted_driver is not None and chosen is self.restricted_driver)
            with nullcontext() if own else LOCK:
                yield agent, chosen

    def act(self, agent_id: str, action: str) -> dict:
        with self.held(agent_id, action) as (agent, chosen):
            return lifecycle_action(chosen, agent, action)

    def records(self) -> list[dict]:
        found = []
        try:
            ids = sorted(p.name for p in self.agents.root.iterdir() if p.is_dir() and ID_RE.match(p.name))
        except OSError:
            return found
        for agent_id in ids:
            try:
                found.append(self.agents.read(agent_id))
            except RuntimeFailure:
                continue
        return found

    def run_by(self, driver) -> list[str]:
        """The installed agents whose record names `driver` now. `held` decides again under the lock."""
        found = []
        for agent in self.records():
            if restricted(agent) or agent.get("imported") or agent["runtime"].get("admission") == "importing":
                continue
            try:
                if self.driver_for(agent) is driver:
                    found.append(agent["id"])
            except RuntimeFailure:
                continue
        return found

    def app_ids(self) -> set[str]:
        """The Runtipi app ids that are agents: only this class starts those."""
        return {agent["runtime"].get("app_id") for agent in self.records()}

    def retire(self, agent: dict) -> bool:
        """A level agent's app from before it had a level leaves Runtipi. Called with the agent's lock held."""
        if not isinstance(self.driver, RuntipiDriver):
            return False
        with LOCK:
            return self.driver.remove(agent)

    def retire_apps(self) -> dict:
        """The same for every level agent at once, also a stopped one that nothing will apply, and an imported agent,
        which can't run here (driver_for), is stopped. {agent id: outcome}."""
        done: dict = {}
        if self.level_driver is None:
            return done
        for agent in self.records():
            if agent.get("imported") and needs_level(agent):
                found = docker(["ps", "-q", "--filter", f"label=wizard.import.id={agent['id']}"], timeout=30, check=False).stdout.split()
                if found:
                    docker(["stop", *found], timeout=120, check=False)
                    done[agent["id"]] = "stopped"
        for agent_id in self.run_by(self.level_driver):
            try:
                with self.held(agent_id, "stop") as (agent, chosen):
                    if chosen is self.level_driver and self.retire(agent):
                        done[agent_id] = "removed"
            except Exception as error:  # noqa: BLE001  (Runtipi not up yet after a reboot: try again later)
                sys.stderr.write(f"[agent-runtime] old app of {agent_id}: {str(error)[:200]}\n")
                done[agent_id] = "retry"
        if done:
            sys.stderr.write(f"[agent-runtime] old apps of agents with an access level: {json.dumps(done, sort_keys=True)}\n")
        return done

    def refresh_levels(self) -> dict:
        """RuntipiDriver's two reconciles for the level agents: a running one whose compose file would differ now (a
        sign-in that moved, a newer sidecar or proxy, the system skills) is applied again, once."""
        done: dict = {}
        for agent_id in self.run_by(self.level_driver) if self.level_driver else []:
            try:
                with self.held(agent_id, "start") as (agent, chosen):
                    if chosen is self.level_driver and chosen.outdated(agent):
                        lifecycle_action(chosen, agent, "apply")
                        done[agent_id] = "restarted"
            except RuntimeFailure as failure:
                if failure.code != "agent_not_running":
                    done[agent_id] = f"failed:{failure.code}"
            except Exception as error:  # noqa: BLE001  (one odd agent never stops the others; asked again in a few minutes)
                sys.stderr.write(f"[agent-runtime] level agent {agent_id}: {str(error)[:200]}\n")
                done[agent_id] = "retry"
        if done:
            sys.stderr.write(f"[agent-runtime] level agents brought up to date: {json.dumps(done, sort_keys=True)}\n")
        return done


def make_handler(token: str, agents: Agents, driver, main_container: str = "", restricted_driver=None, incognito_manager=None,
                 main_agent: MainAgent | None = None, runs: Runs | None = None):
    # Production constructs/reaps the manager before serving. Non-Incognito helper clients and
    # lightweight handler fixtures must not gain a Docker dependency or background reaper.
    manager_lock = threading.Lock()
    runs = runs or Runs(agents, driver, restricted_driver)
    level_driver = runs.level_driver
    phone = UsbPhone()
    try:
        wam = driver.cli.Config()
        box = BoxStatus(docker_cmd, home=wam.home, disk=wam.runtipi_root, port=wam.port)
    except (Exception, SystemExit):  # noqa: BLE001  (no App Manager, or its settings can't be read: the usual places)
        box = BoxStatus(docker_cmd)
    access = Access(RuntimeFailure, rootless_docker)
    repairs = Repairs(getattr(driver, "wam_path", None), lambda: driver.cli.installed_ids(driver.cli.Config().runtipi()), RuntimeFailure,
                      agents=runs.app_ids, retire=runs.retire_apps)

    def access_action(action, payload):   # issue 1089, agent_access.py
        main = main_agent or MainAgent(getattr(agents, "root", None), main_container)
        if action == "status" and payload == {}:
            return access.status(main.engine_uid, lambda: level_driver.running() if level_driver else [])
        if action == "main-model":
            return main.set_model(payload)
        raise RuntimeFailure("not_found", 404)

    class Handler(BaseHTTPRequestHandler):
        server_version = "wizard-agent-runtime"
        incognito_manager = None

        def _incognito(self):
            with manager_lock:
                if Handler.incognito_manager is None:
                    Handler.incognito_manager = IncognitoManager(driver, docker=docker, failure=RuntimeFailure,
                        image=DEFAULT_IMAGE, proxy_image=DEFAULT_PROXY_IMAGE, container_for=container_for)
                return Handler.incognito_manager

        def log_message(self, fmt, *args):  # no request logging (paths only, never bodies)
            sys.stderr.write("[agent-runtime] " + (fmt % args)[:200] + "\n")

        def _json(self, code: int, obj: dict) -> None:
            raw = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _place_stream(self, agent_id: str, action: str, length: int) -> None:
            """Raw-body placement for large owner attachments (auth already checked)."""
            if self.headers.get("Transfer-Encoding") or not 0 < length <= PLACE_STREAM_LIMIT:
                self.close_connection = True   # never read an unbounded or oversized body
                self._json(413, {"error": "file_too_large"})
                return
            body = BoundedReader(self.rfile, length)
            try:
                agent = agents.read(agent_id)
                chosen = runs.driver_for(agent)
                meta = {"filename": self.headers.get("X-Wizard-Filename", ""), "sha256": self.headers.get("X-Wizard-Sha256", "")}
                result, code = place_stream(chosen, agent, meta, body, length), 200
            except RuntimeFailure as error:
                result, code = {"error": error.code}, error.status
            except Exception as error:  # noqa: BLE001
                sys.stderr.write(f"[agent-runtime] {action} {agent_id} failed: {type(error).__name__} at {failure_where(error)}\n")
                result, code = {"error": "runtime_failed"}, 502
            # Read what the sender still sends, so it gets this answer instead of a broken pipe.
            body.drain()
            self.close_connection = True
            self._json(code, result)

        def _prepare(self):
            """POST /prepare {"provider": "tinfoil"} (issue 809): pull what a first agent on that provider needs before
            it exists. Not a lifecycle action: it takes no agent lock, so it never holds up another agent's apply."""
            try:
                length = int(self.headers.get("Content-Length") or 0)
                payload = json.loads(self.rfile.read(length) or b"{}") if 0 <= length <= 4096 else None
            except ValueError:
                payload = None
            provider = payload.get("provider") if isinstance(payload, dict) else None
            if provider not in PREPARE_PROVIDERS:
                self._json(400, {"error": "invalid_payload"})
                return
            prepare = getattr(driver, "prepare", None)
            if prepare is None:
                self._json(200, {"ok": True, "images": []})
                return
            try:
                self._json(200, prepare(provider))
            except RuntimeFailure as error:
                self._json(error.status, {"error": error.code})
            except Exception as error:  # noqa: BLE001
                sys.stderr.write(f"[agent-runtime] prepare {provider} failed: {type(error).__name__} at {failure_where(error)}\n")
                self._json(502, {"error": "prepare_failed"})

        def _action(self, name: str, handle, refused, action: str) -> None:
            """A small JSON action of `handle(action, payload)`; `refused` is the exception with its symbolic code."""
            try:
                length = int(self.headers.get("Content-Length") or 0)
                payload = json.loads(self.rfile.read(length) or b"{}") if 0 <= length <= 16384 else None
            except ValueError:
                payload = None
            try:
                self._json(200, handle(action, payload))
            except refused as error:
                self._json(error.status, {"error": error.code})
            except Exception as error:  # noqa: BLE001
                sys.stderr.write(f"[agent-runtime] {name} {action} failed: {type(error).__name__} at {failure_where(error)}\n")
                self._json(502, {"error": f"{name}_failed"})

        def do_GET(self):  # noqa: N802
            if self.path == "/healthz":
                self._json(200, {"ok": True})
            else:
                self._json(404, {"error": "not_found"})

        def do_POST(self):  # noqa: N802
            auth = self.headers.get("Authorization", "")
            if not hmac.compare_digest(auth.encode(), f"Bearer {token}".encode()):
                self._json(401, {"error": "unauthorized"})
                return
            if self.path == "/prepare":
                self._prepare()
                return
            if self.path.startswith("/usb-phone/"):   # wizard-os#1916: the phone on the box's USB port, usb_phone.py
                self._action("phone", phone.handle, PhoneError, self.path.removeprefix("/usb-phone/"))
                return
            if self.path.startswith("/box/"):   # issue 1063: what this box runs, read-only, box_status.py
                self._action("box", box.handle, BoxError, self.path.removeprefix("/box/"))
                return
            if self.path.startswith("/access/"):   # issue 1089: the accounts behind the access levels
                self._action("access", access_action, RuntimeFailure, self.path.removeprefix("/access/"))
                return
            if self.path.startswith("/repair/"):   # issue 1089: one fixed repair command the owner approved
                self._action("repair", repairs.handle, RuntimeFailure, self.path.removeprefix("/repair/"))
                return
            m = re.fullmatch(r"/agents/([a-z][a-z0-9-]{0,30})/(apply|start|stop|deliver|place|place-stream|fetch|state|inspect|census|incognito/start|incognito/stop|incognito/lease)", self.path)
            if not m:
                self._json(404, {"error": "not_found"})
                return
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                self._json(400, {"error": "invalid_length"})
                return
            if m.group(2) == "place-stream":
                self._place_stream(*m.groups(), length)
                return
            limit = 4 * ((PLACE_LIMIT + 2) // 3) + 4096 if m.group(2) == "place" else 512 * 1024
            if length < 0 or length > limit:
                self._json(413, {"error": "too_large"})
                return
            try:
                payload = json.loads(self.rfile.read(length) or b"{}")
            except ValueError:
                self._json(400, {"error": "invalid_json"})
                return
            agent_id, action = m.groups()
            try:
                if agent_id == "hermes" and action == "deliver":
                    # The main agent is not an agent folder: its container or host Hermes is found per delivery.
                    main = main_agent or MainAgent(getattr(agents, "root", None), main_container)
                    self._json(200, main.deliver(driver, payload))
                    return
                if action.startswith("incognito/"):
                    if not isinstance(payload, dict):
                        raise RuntimeFailure("invalid_payload", 400)
                    sid = payload.get("session_id")
                    incognito = self._incognito()
                    if action == "incognito/start":
                        agent = agents.read(agent_id)
                        # The manager needs the real restricted driver's project lookup
                        # for a read-only seed exec, never a normal-runtime fallback.
                        chosen = runs.driver_for(agent)
                        if chosen is not driver:
                            raise RuntimeFailure("incognito_unsupported_runtime", 409)
                        result = incognito.start(agent, sid)
                    elif action == "incognito/stop":
                        result = incognito.stop(agent_id, sid)
                    else:
                        result = incognito.lease(agent_id, sid)
                    self._json(200, result)
                    return
                agent = agents.read(agent_id)
                chosen = runs.driver_for(agent)
                if action == "place":
                    if not isinstance(payload, dict):
                        raise RuntimeFailure("invalid_payload", 400)
                    self._json(200, place(chosen, agent, payload))
                    return
                if action == "fetch":
                    if not isinstance(payload, dict):
                        raise RuntimeFailure("invalid_payload", 400)
                    self._json(200, fetch(chosen, agent, payload))
                    return
                if action == "state":
                    if not isinstance(payload, dict):
                        raise RuntimeFailure("invalid_payload", 400)
                    self._json(200, read_state(chosen, agent, payload))
                    return
                if action == "deliver":
                    self._json(200, deliver(chosen, agent, payload))
                    return
                self._json(200, runs.act(agent_id, action))
            except RuntimeFailure as error:
                self._json(error.status, {"error": error.code})
            except Exception as error:  # noqa: BLE001
                sys.stderr.write(f"[agent-runtime] {action} {agent_id} failed: {type(error).__name__} at {failure_where(error)}\n")
                self._json(502, {"error": "runtime_failed"})

    Handler.incognito_manager = incognito_manager
    return Handler


def runs_for(driver, restricted_driver, main_agent: MainAgent) -> Runs:
    """Every way this box runs an extra agent, the access levels (issue 1089) included."""
    runs = Runs(driver.agents, driver, restricted_driver)
    runs.level_driver = LevelDriver(sys.modules[__name__], driver.agents, driver.image, driver.proxy_image, Access(RuntimeFailure, rootless_docker),
                                    main_agent, before=runs.retire,
                                    builder_dir=driver._builder_source if isinstance(driver, RuntipiDriver) else driver.builder_dir)
    return runs


class UnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    """The same HTTP API on a Unix socket (issue 582): a standard install's Agent Service runs in Runtipi's network and
    can't reach the host's loopback, so the App Manager mounts this socket's folder into it instead of opening a TCP
    port. The bearer token is still required; the socket is 0666 so the Service's container user can connect."""
    daemon_threads = True
    allow_reuse_address = False

    def __init__(self, path: Path, handler):
        path = Path(path)
        try:
            if stat.S_ISSOCK(path.lstat().st_mode):
                if socket_answers(path):
                    # another helper still listens here (an overlapping restart): never take its socket away
                    raise OSError(errno.EADDRINUSE, f"a runtime helper already listens on {path}")
                path.unlink()   # a stale socket from an earlier run; never remove anything else
        except FileNotFoundError:
            pass
        self.path = path
        super().__init__(str(path), handler)
        os.chmod(path, 0o666)
        st = path.lstat()
        self.ident = (st.st_dev, st.st_ino)

    def get_request(self):
        request, _ = super().get_request()
        return request, ("unix", 0)   # BaseHTTPRequestHandler expects a (host, port) pair

    def server_close(self):
        super().server_close()
        try:
            st = self.path.lstat()
            # only our own socket: a newer helper may have bound this path since
            if stat.S_ISSOCK(st.st_mode) and (st.st_dev, st.st_ino) == self.ident:
                self.path.unlink()
        except OSError:
            pass


def socket_answers(path: Path) -> bool:
    """True when something accepts connections on the Unix socket at path (a live listener, not a stale file)."""
    probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    probe.settimeout(1)
    try:
        probe.connect(str(path))
        return True
    except OSError:
        return False
    finally:
        probe.close()


def serve(port: int, socket_path: Path | None, handler):
    """The listener: a Unix socket when given (and then no TCP port at all), else 127.0.0.1:<port>."""
    if socket_path:
        return UnixHTTPServer(socket_path, handler), f"unix:{socket_path}"
    return ThreadingHTTPServer(("127.0.0.1", port), handler), f"127.0.0.1:{port}"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--agents-dir", required=True, type=Path)
    ap.add_argument("--token-file", type=Path)
    ap.add_argument("--port", type=int, default=7795)
    ap.add_argument("--socket", type=Path, help="listen on this Unix socket instead of 127.0.0.1:<port> (issue 582)")
    ap.add_argument("--incognito-owner", help="scope orphan cleanup to this helper instance label")
    ap.add_argument("--driver", choices=["runtipi", "compose"], default="runtipi")
    ap.add_argument("--wam", type=Path, help="wizard-app-manager checkout (runtipi driver)")
    ap.add_argument("--home-mount", choices=["alongside", "stock"], default="alongside")
    ap.add_argument("--tinfoil-key-file", type=Path)
    ap.add_argument("--tinfoil-key-volume", default="",
                    help="read the Tinfoil key the owner saved in the Tinfoil app from this Docker volume (issue 582)")
    ap.add_argument("--builder-dir", type=Path, help="the App Manager's builder bundle folder whose system skills every "
                    "container agent mounts read-only (default: the runtipi driver's wam home/builder; none for compose)")
    ap.add_argument("--image", default=DEFAULT_IMAGE)
    ap.add_argument("--proxy-image", default=DEFAULT_PROXY_IMAGE)
    ap.add_argument("--main-container", default="", help="main Hermes container name (default: found on its own)")
    ap.add_argument("--main-hermes-home", type=Path, help="the host main Hermes's home (default: alongside.json next to "
                    "the agents folder); deliveries to the main agent are written there")
    ap.add_argument("--main-hermes-python", default="", help="the host main Hermes's Python (default: found from its "
                    "install)")
    ap.add_argument("--restricted-runtime-dir", type=Path, default=RESTRICTED_DIR,
                    help="restricted runtime (compose.yml + SOURCE.txt); agents with runtime.isolation=restricted run here")
    args = ap.parse_args(argv)
    if args.image != DEFAULT_IMAGE or os.environ.get('WIZARD_RESTRICTED_AGENT_IMAGE', DEFAULT_IMAGE) not in ('', DEFAULT_IMAGE):
        ap.error('Hermes image differs from the shared exact lock; use a reviewed coordinated promotion')
    if not args.token_file:
        ap.error("--token-file is required for the HTTP helper")
    token = args.token_file.read_text().strip()
    if len(token) < 24:
        raise SystemExit("token file must hold a random token of at least 24 characters")
    agents = Agents(args.agents_dir, args.tinfoil_key_file, args.tinfoil_key_volume)
    if args.driver == "runtipi":
        if not args.wam:
            raise SystemExit("--wam is required for the runtipi driver")
        driver = RuntipiDriver(agents, args.image, args.proxy_image, args.wam, args.home_mount)
        driver.builder_dir = args.builder_dir
    else:
        driver = ComposeDriver(agents, args.image, args.proxy_image, args.builder_dir)
    restricted_driver = None
    if (args.restricted_runtime_dir / "compose.yml").exists():
        restricted_driver = RestrictedDriver(agents, args.restricted_runtime_dir, os.environ.get("WIZARD_RESTRICTED_AGENT_IMAGE", ""),
                                             args.proxy_image)
    incognito = IncognitoManager(driver, docker=docker, failure=RuntimeFailure, image=DEFAULT_IMAGE,
        proxy_image=DEFAULT_PROXY_IMAGE, container_for=container_for, owner=args.incognito_owner)
    main_agent = MainAgent(agents.root, args.main_container, args.main_hermes_home, args.main_hermes_python)
    runs = runs_for(driver, restricted_driver, main_agent)
    handler = make_handler(token, agents, driver, args.main_container, restricted_driver, incognito, main_agent, runs)
    server = None
    def terminate(signum, frame):
        raise SystemExit(0)
    previous = signal.signal(signal.SIGTERM, terminate)
    try:
        server, where = serve(args.port, args.socket, handler)
        sys.stderr.write(f"[agent-runtime] {args.driver} driver on {where}, agents in {agents.root}\n")
        if isinstance(driver, RuntipiDriver):
            driver.reconcile_in_background(runs)   # issues 810, 1089: the system-skills mount once; no app left of a level agent
            driver.watch_claude_logins(runs)       # issue 969: agents follow the Claude app's sign-in after `wam alongside`
        server.serve_forever()
    finally:
        incognito.close()
        if server:
            server.server_close()
        signal.signal(signal.SIGTERM, previous)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
