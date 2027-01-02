#!/usr/bin/env python3
"""Access levels (issue 1089): what an agent can reach follows its level, never its model.

    app-access       the owner's assistant: its apps, through the Agent Service's gateway
    no-app-access    work that needs no app: its own home and the internet
    machine-access   repairs: its own home, and the fixed commands of `Repairs` once the owner approved each one

The Agent Service writes the level in agent.json (`access`). `LevelDriver` turns it into an account, a home, mounts and
a network; the model only decides which sign-in sits beside them. Nothing here mounts the Docker socket, an app's data
or the apps' networks. The agent's network is internal and the host has no address on it, so no port of this box (an
app, sshd, a Docker API) can be opened through the bridge; `egress` (agent_egress.py) is its way to the public web.

Accounts: a box with the separate Linux accounts has the root-written /etc/wizard-users/layout (App Manager,
scripts/four-users). There each level runs as its own account, and EVERY extra agent runs through this driver, also
one without a level (as app access), so none can run as the account that owns Docker and the app data. A missing or
unsafe account stops the agent from starting; it never falls back. Without that file a level agent runs as the image's
own user (10000), which is no account of this box, and `status` says so: kept apart by its container only.
"""
from __future__ import annotations

import base64
import hashlib
import ipaddress
import json
import os
import pwd
import re
import subprocess
import sys
import threading
from pathlib import Path

from agent_signin import RELAY_NAME
from log_redact import redact

LAYOUT = Path(os.environ.get("WIZARD_USERS_LAYOUT", "/etc/wizard-users/layout"))
ACCOUNT_KEYS = {"app-access": "APP_ACCESS_USER", "no-app-access": "NO_APP_ACCESS_USER", "machine-access": "MACHINE_ACCESS_USER"}
IMAGE_UID = 10000
NOBODY = 65534                      # runs the ChatGPT relay, which holds the access token the agent must not read
HERE = Path(__file__).resolve().parent
PYTHON = "/opt/hermes/.venv/bin/python"
STAND_IN = ".".join(base64.urlsafe_b64encode(json.dumps(part).encode()).decode().rstrip("=")
                    for part in ({"alg": "none"}, {"exp": 4102444800, "sub": "wizard-relay"}, {}))


def layout() -> dict:
    """The box's accounts by key, {} on a box without them."""
    try:
        text = LAYOUT.read_text()
    except OSError:
        if os.path.lexists(LAYOUT):   # there but unreadable: a box with accounts must never look like one without
            return {"unreadable": "1"}
        return {}
    found = (re.fullmatch(r"\s*([A-Z_]+)=([A-Za-z0-9_.-]+)\s*", line) for line in text.splitlines())
    return {m[1]: m[2] for m in found if m} or {"unreadable": "1"}


def own_addresses(failure) -> list[str]:
    """This box's own public addresses: public, and still the box. Unknown is no answer: then no agent starts."""
    try:
        run = subprocess.run(["ip", "-j", "addr"], capture_output=True, text=True, timeout=10, check=True)
        found = {row["local"] for link in json.loads(run.stdout) for row in link.get("addr_info", []) if row.get("local")}
    except (OSError, ValueError, subprocess.SubprocessError):
        raise failure("box_addresses_unknown", 503) from None
    return sorted(item for item in found if ipaddress.ip_address(item).is_global)


def separate_accounts() -> bool:
    return bool(layout())


def needs_level(agent: dict) -> bool:
    """Runs through `LevelDriver` or not at all: an agent with a level, and on a box with separate accounts every extra
    agent but the restricted runtime's, which has its own rules. Never asks the model."""
    isolation = (agent.get("runtime") or {}).get("isolation")
    return isolation == "level" or (isolation != "restricted" and separate_accounts())


def level_of(agent: dict) -> str:
    """Anything but a known level reads as app access: an agent from before the levels keeps the apps it has."""
    level = agent.get("access")
    return level if isinstance(level, str) and level in ACCOUNT_KEYS else "app-access"


class Access:
    """The account behind each level. `failure` is agent_runtime.RuntimeFailure."""

    def __init__(self, failure, rootless=lambda: False):
        self.failure, self.rootless = failure, rootless

    def account(self, level: str) -> tuple[str, int, int] | None:
        """(name, uid, gid) of the level's Linux account; None on a box without separate accounts."""
        names = layout()
        if not names:
            return None
        try:
            entry = pwd.getpwnam(names.get(ACCOUNT_KEYS[level], ""))
        except KeyError:
            raise self.failure("access_account_missing", 503) from None
        taken = {0, os.getuid()}
        for key, name in names.items():
            if key != ACCOUNT_KEYS[level]:
                try:
                    taken.add(pwd.getpwnam(name).pw_uid)
                except KeyError:
                    continue
        if entry.pw_uid in taken or entry.pw_gid == 0:   # the apps account, this helper's own, or another level's
            raise self.failure("access_account_unsafe", 503)
        return entry.pw_name, entry.pw_uid, entry.pw_gid

    def ids(self, level: str) -> tuple[int, int]:
        account = self.account(level)
        return account[1:] if account else (IMAGE_UID, IMAGE_UID)

    def status(self, main_uid, running) -> dict:
        """`main_uid()` and `running()` ([(agent, uid)]) are read from the containers, so this says what is, not what
        should be: an agent is on its account only while its container really runs as it."""
        levels = {}
        for level in ACCOUNT_KEYS:
            try:
                account = self.account(level)
                levels[level] = {"account": account[0] if account else None}
            except self.failure as error:
                levels[level] = {"account": None, "error": error.code}
        def real(level: str, uid) -> str | None:
            name = levels[level]["account"]
            return name if name and uid == pwd.getpwnam(name).pw_uid else None

        on = separate_accounts()
        seen = on and not self.rootless()   # rootless Docker: a container's uid is another one here, never the account
        return {"accounts": on, "levels": levels, "main": {"account": real("app-access", main_uid()) if seen else None},
                "agents": {agent["id"]: real(level_of(agent), uid) for agent, uid in (running() if seen else [])}}


# What every standard and level agent's container is held to (issue 1093; why each line: CONTAINER_LOCKS.md). Hermes itself
# runs without any of these powers: they are for the image's start-up, which begins as root, takes on HERMES_UID and leaves.
AGENT_LOCKS = {
    "cap_drop": ["ALL"],
    "cap_add": ["CHOWN", "DAC_OVERRIDE", "FOWNER", "KILL", "SETGID", "SETUID"],
    "security_opt": ["no-new-privileges:true"],
    "pids_limit": 2048,
}


def inline(script: str, *args: str) -> list[str]:
    """`python -c <script> <args>` for a compose file, where `$` starts a variable."""
    return [part.replace("$", "$$") for part in ("-c", script, *args)]


def keep_image(agents, agent_id: str, image: str) -> None:
    """The Hermes image an agent runs on, beside its home where only the helper writes."""
    path = agents.root / agent_id / "runtime" / "image"
    if image:
        path.parent.mkdir(mode=0o700, exist_ok=True)
        path.write_text(image)


def sidecar(image: str, user: str, command: list[str], **more) -> dict:
    return {"image": image, "entrypoint": [PYTHON], "command": command, "user": user, "restart": "unless-stopped",
            "read_only": True, "cap_drop": ["ALL"], "security_opt": ["no-new-privileges:true"], "pids_limit": 128,
            "mem_limit": "256m", **more}


def login_volume(uid: int, gid: int) -> dict:
    return {"driver": "local", "driver_opts": {"type": "tmpfs", "device": "tmpfs",
                                               "o": f"size=4m,uid={uid},gid={gid},mode=0700,nosuid,nodev,noexec"}}


def seeder(image: str, mode: str, args: list[str], volume: str, uid: int, gid: int, source: dict) -> dict:
    return sidecar(image, "0:0", inline((HERE / "agent_signin.py").read_text(), mode, *args), network_mode="none",
                   cap_add=["CHOWN", "FOWNER", "DAC_OVERRIDE"],
                   environment={"AGENT_UID": str(uid), "AGENT_GID": str(gid)}, volumes=[source, f"{volume}:/run/login"])


def claude_login(rt, image: str, found: dict, uid: int, gid: int) -> tuple[str, dict, dict]:
    """(volume, service, top-level volumes) that keep a copy of the Claude app's current access token in a tmpfs of the
    agent's own. `found` is the running Claude engine's login folder (rt.engine_claude_source), read-only here."""
    module = rt.load_claude_source(rt.RESTRICTED_DIR)
    source, volumes = module.mount_spec(found), {}
    if found["type"] == "volume":
        source["source"] = "claude-app-login"
        volumes["claude-app-login"] = {"external": True, "name": found["source"]}
    login = f"claude-login-{uid}"
    volumes[login] = login_volume(uid, gid)
    vendored = (rt.RESTRICTED_DIR / "sidecars" / "claude-init.py").read_text()
    return login, seeder(image, "claude-login", [vendored], login, uid, gid, source), volumes


class LevelDriver:
    """One compose project per agent on its own network. The Agent Service talks to it over a Unix socket in the
    agent's folder, through the restricted runtime's reviewed edge (restricted-agent/sidecars/edge.py), so neither
    side needs a network the apps are on. `rt` is the agent_runtime module."""

    def __init__(self, rt, agents, image: str, proxy_image: str, access: Access, main, builder_dir=None, before=None):
        self.rt, self.agents, self.image, self.proxy_image = rt, agents, image, proxy_image
        self.access, self.main, self.builder_dir, self.before = access, main, builder_dir, before

    def project(self, agent_id: str) -> str:
        return f"agent-{agent_id}"

    def reader(self, agent: dict) -> tuple[int, str]:
        """Who may read this agent's home, and the image that can (agent_runtime.read_index). One that was stopped when
        it moved to its level still has the home of its old account."""
        return self.agents.home(agent["id"]).stat().st_uid, self.image

    def hermes_image(self, agent: dict) -> str:
        """The image it ran on, here or as an app before, until a reviewed promotion (agent_runtime.guard_image_change
        refuses there): another Hermes never opens its home by itself, and it still starts."""
        try:
            kept = (self.agents.root / agent["id"] / "runtime" / "image").read_text()
        except OSError:
            return self.image
        if kept in (self.image, *self.rt.same_hermes_refs()):
            return self.image
        try:
            self.rt.hermes_lock.authorize()
            return self.image
        except (ValueError, OSError):
            return kept

    # ------------------------------------------------ the compose file

    def _sidecar(self, user: str, command: list[str], **more) -> dict:
        return sidecar(self.image, user, command, **more)

    def document(self, agent: dict) -> dict:
        """The level decides everything about the agent's own service except `/run/claude-login`, Claude's sign-in."""
        rt, folder, level = self.rt, self.agents.root / agent["id"], level_of(agent)
        uid, gid = self.access.ids(level)
        main, tinfoil = rt.service_names(agent)
        provider = (agent.get("model") or {}).get("provider")
        gateway = folder / "gateway"
        relay_user = "0:0" if rt.rootless_docker() else f"{os.getuid()}:{os.getgid()}"
        key = self.agents.secret(agent["id"], "gateway.key")
        if not key:
            raise rt.RuntimeFailure("agent_not_prepared", 409)
        if level == "no-app-access":   # no way to the gateway at all: the edge knows no key that opens it
            key = f"closed:{key}"
        builder = rt.builder_source(self._builder()) if level == "app-access" else None
        service = {
            "image": self.hermes_image(agent), "command": ["gateway", "run"], "stop_grace_period": "1m", "restart": "unless-stopped",
            "environment": {"HERMES_UID": str(uid), "HERMES_GID": str(gid), "HERMES_CODEX_BASE_URL": "http://chatgpt:3310/codex",
                            **{name: "http://egress:3128" for name in ("HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy")},
                            **{name: f"edge,chatgpt,{tinfoil},localhost,127.0.0.1" for name in ("NO_PROXY", "no_proxy")},
                            "NODE_USE_ENV_PROXY": "1"},
            "volumes": [f"{self.agents.home(agent['id'])}:/opt/data"] + ([f"{builder}:{rt.BUILDER_MOUNT}:ro"] if builder else []),
            **AGENT_LOCKS, "networks": {"own": {"aliases": ["agent"]}},
        }
        services = {main: service, "edge": self._sidecar(
            relay_user, inline((rt.RESTRICTED_DIR / "sidecars" / "edge.py").read_text()), networks=["own"],
            environment={"EDGE_TOKEN_SHA256": hashlib.sha256(key.encode()).hexdigest()},
            volumes=[f"{gateway}:/run/agent-gateway"]), "egress": self._egress()}
        volumes: dict = {}
        if rt.uses_claude_login(agent):
            self._claude(services, service, volumes, uid, gid)
        elif provider == "openai-codex" and agent.get("privacy") == "standard":
            self._chatgpt(services, volumes)
        elif provider == "tinfoil":
            services[tinfoil] = {**rt.tinfoil_proxy_service(self.proxy_image, tinfoil), "networks": ["own", "uplink"]}
            if rt.wants_private_search(agent):
                services[f"{main}-search"] = rt.private_search_service(agent, self.proxy_image)
        networks = {"own": {"name": f"wizard-agent-{agent['id']}", "internal": True, "enable_ipv6": False,
                            "driver_opts": {"com.docker.network.bridge.inhibit_ipv4": "true"}},   # as restricted-agent/compose.yml
                    "uplink": {"name": f"wizard-agent-{agent['id']}-uplink"}}
        return {"services": services, "networks": networks, **({"volumes": volumes} if volumes else {})}

    def _egress(self) -> dict:
        sidecars = self.rt.RESTRICTED_DIR / "sidecars"
        sources = [(sidecars / f"{name}.py").read_text() for name in ("hostname_policy", "upstream_dns", "egress")]
        # Hermes calls Claude past any proxy, so those two names lead to the same sidecar, as in the restricted runtime.
        direct = ["api.anthropic.com", "platform.claude.com"]
        return self._sidecar(f"{NOBODY}:{NOBODY}", inline((HERE / "agent_egress.py").read_text(), *sources),
                             networks={"own": {"aliases": direct}, "uplink": {}}, sysctls={"net.ipv4.ip_unprivileged_port_start": "0"},
                             environment={"EGRESS_ALLOWLIST_HOSTS": " ".join(direct), "EGRESS_DENY": " ".join(own_addresses(self.rt.RuntimeFailure))})

    def _claude(self, services: dict, service: dict, volumes: dict, uid: int, gid: int) -> None:
        found = self.rt.engine_claude_source(self.rt.load_claude_source(self.rt.RESTRICTED_DIR))
        if not found:
            return   # the Claude app is stopped or missing; apply() says so
        login, services["claude-login"], own = claude_login(self.rt, self.image, found, uid, gid)
        volumes.update(own)
        service["volumes"].append(f"{login}:{self.rt.CLAUDE_LOGIN}:ro")
        service["environment"][self.rt.CLAUDE_ENV] = self.rt.CLAUDE_LOGIN
        service["depends_on"] = ["claude-login"]

    def _chatgpt(self, services: dict, volumes: dict) -> None:
        # On the agent's own network only (RELAY_NAME leads there), never at an address a user of this box can open.
        services["chatgpt"] = self._sidecar(f"{NOBODY}:{NOBODY}", inline((HERE / "agent_signin.py").read_text(), "chatgpt"),
                                            networks={"own": {"aliases": [RELAY_NAME]}, "uplink": {}}, volumes=["chatgpt-login:/run/login:ro"])
        volumes["chatgpt-login"] = login_volume(NOBODY, NOBODY)
        home = self.main.data_folder()
        if not home:
            return   # no main Hermes to take the sign-in from: the relay answers that ChatGPT is signed out
        source = {"type": "bind", "source": home, "target": "/main-hermes", "read_only": True, "bind": {"create_host_path": False}}
        services["chatgpt-login"] = seeder(self.image, "chatgpt-login", [], "chatgpt-login", NOBODY, NOBODY, source)
        services["chatgpt"]["depends_on"] = ["chatgpt-login"]

    def _builder(self):
        return self.builder_dir() if callable(self.builder_dir) else self.builder_dir

    # ------------------------------------------------ lifecycle

    def _compose(self, agent: dict, *args: str, timeout: int):
        path = self.agents.root / agent["id"] / "runtime" / "level.json"
        path.parent.mkdir(mode=0o700, exist_ok=True)
        path.write_text(json.dumps(self.document(agent)))   # paths and names only, never a key
        return self.rt.docker(["compose", "-p", self.project(agent["id"]), "-f", str(path), *args], timeout=timeout)

    def _sync(self, agent: dict) -> None:
        """The Service can't write into another account's home, so it keeps its files in managed/; an agent made before
        it knew still has them in the home itself (then only the home's account changes)."""
        home, managed = self.agents.home(agent["id"]), self.agents.managed(agent["id"])
        home.mkdir(mode=0o700, exist_ok=True)
        uid, gid = self.access.ids(level_of(agent))
        name = f"{self.project(agent['id'])}-sync"
        self.rt.docker(["rm", "-f", name], timeout=60, check=False)
        self.rt.docker(["run", "--rm", "--name", name, "--network", "none", "--read-only", "--tmpfs", "/tmp", "--user", "0:0",
                        "--cap-drop", "ALL", "--cap-add", "CHOWN", "--cap-add", "FOWNER", "--cap-add", "DAC_OVERRIDE",
                        "--security-opt", "no-new-privileges:true", "-e", f"AGENT_UID={uid}", "-e", f"AGENT_GID={gid}",
                        "-v", f"{home}:/opt/data", "-v", f"{managed}:/managed:ro", "--entrypoint", PYTHON, self.image,
                        "-c", (HERE / "agent_signin.py").read_text(), "sync"], timeout=600)

    def apply(self, agent: dict) -> dict:
        if not (self.agents.root / agent["id"] / "gateway" / "gateway.sock").is_socket():
            raise self.rt.RuntimeFailure("agent_socket_not_ready", 409)   # the Agent Service makes it first
        if self.before:
            self.before(agent)   # no app of the App Manager is left that could run this agent as another account
        try:
            self.access.ids(level_of(agent))
        except self.rt.RuntimeFailure:
            self.stop(agent)   # no account, no start, and nothing of it keeps running as another one
            raise
        managed = self.agents.managed(agent["id"])
        managed.mkdir(mode=0o700, exist_ok=True)
        if (managed / ".env").is_file():
            self.agents.add_provider_keys(agent, managed)
        if (agent.get("model") or {}).get("provider") == "openai-codex":
            # Hermes asks for a ChatGPT sign-in of its own before it sends anything. This one opens nothing: the
            # relay puts the real token on each request (agent_signin.py).
            (managed / "auth.json").write_text(json.dumps({"version": 1, "active_provider": "openai-codex", "providers": {
                "openai-codex": {"auth_mode": "chatgpt", "tokens": {"access_token": STAND_IN, "refresh_token": "wizard-relay"}}}}))
        else:
            (managed / "auth.json").unlink(missing_ok=True)
        self.stop(agent)
        self._sync(agent)
        keep_image(self.agents, agent["id"], self.hermes_image(agent))
        self._compose(agent, "up", "-d", "--force-recreate", "--remove-orphans", timeout=1800)
        missing = self.sign_in_missing(agent)
        return {"ok": True, "driver": "level", "project": self.project(agent["id"]), **({"last_error": missing} if missing else {})}

    start = apply

    def stop(self, agent: dict) -> dict:
        """By project alone: an agent whose account is gone must still stop."""
        self.rt.docker(["compose", "-p", self.project(agent["id"]), "stop"], timeout=300)
        return {"ok": True}

    def running(self) -> list:
        """The level agents whose container runs now, each with the account Hermes really has in it."""
        found = []
        for folder in sorted(self.agents.root.iterdir()) if self.agents.root.is_dir() else []:   # made with the first agent
            try:
                agent = self.agents.read(folder.name)
                if needs_level(agent) and not agent.get("imported"):
                    found.append((agent, self.rt.hermes_uid(self.rt.container_for(self.project(agent["id"]), self.rt.service_names(agent)[0]))))
            except self.rt.RuntimeFailure:
                continue
        return found

    def outdated(self, agent: dict) -> bool:
        """Its containers were made from another compose file than it would get now. Not when something is only away for
        the moment (the Claude app or the main Hermes stopped, the skills folder being replaced), nor for a new address
        of this box, which IPv6 changes daily."""
        main = self.rt.service_names(agent)[0]
        self.rt.container_for(self.project(agent["id"]), main)   # agent_not_running
        try:
            was = json.loads((self.agents.root / agent["id"] / "runtime" / "level.json").read_text())
        except (OSError, ValueError):
            return True
        now = json.loads(json.dumps(self.document(agent)))
        for doc in (was, now):
            doc["services"]["egress"]["environment"].pop("EGRESS_DENY", None)
        skills = lambda doc: any(f":{self.rt.BUILDER_MOUNT}:" in volume for volume in doc["services"][main]["volumes"])   # noqa: E731
        return was != now and set(was["services"]) <= set(now["services"]) and skills(was) <= skills(now)

    def sign_in_missing(self, agent: dict) -> str:
        if self.rt.uses_claude_login(agent):
            return "" if self.rt.engine_claude_source(self.rt.load_claude_source(self.rt.RESTRICTED_DIR)) else "claude_login_missing"
        return ""


# ---------------------------------------------------------------- the fixed repair commands

# The verbs of the App Manager's wizard-machine-access-ctl (scripts/four-users-root.sh), without `install`: a new app
# repairs nothing. `{app}` is the one thing a caller can name, and only an app that is installed here.
REPAIRS = {
    "doctor": [["doctor"]], "apps": [["apps"]], "slots": [["slots"]],
    "start": [["app", "start", "{app}"]], "stop": [["app", "stop", "{app}"]],
    "restart": [["app", "stop", "{app}"], ["app", "start", "{app}"]],
    "update": [["app", "update", "{app}"]], "start-all": [["app", "start-all"]], "runtipi-restart": [["restart"]],
}
OUTPUT_CHARS = 6000
REPAIR_SECONDS = 560   # all steps together: the Agent Service's client waits 600 (server/agents.mjs)


class Repairs:
    """POST /repair/run {command, app}. The owner's yes is the Agent Service's part (server/repairs.mjs). An agent is no
    app to repair, though it may be one in Runtipi: `agents()` are their app ids, and `retire()` takes the apps of agents
    with an access level away before everything is started ({agent: "retry"} when one could not go)."""

    def __init__(self, wam_path, installed, failure, agents=set, retire=dict):
        self.wam_path, self.installed, self.failure, self.busy = wam_path, installed, failure, threading.Lock()
        self.agents, self.retire = agents, retire

    def handle(self, action: str, payload) -> dict:
        if action != "run" or not isinstance(payload, dict) or set(payload) - {"command", "app"}:
            raise self.failure("invalid_payload", 400)
        steps = REPAIRS.get(str(payload.get("command")))
        if not steps:
            raise self.failure("repair_unknown", 400)
        if not self.wam_path:
            raise self.failure("repair_unavailable", 503)
        app = ""
        if any("{app}" in step for step in steps):
            app = next((known for known in self.installed() - self.agents() if known == payload.get("app")), "")
            if not app:
                raise self.failure("app_not_installed", 404)
        elif payload.get("app"):
            raise self.failure("invalid_payload", 400)
        if not self.busy.acquire(blocking=False):
            raise self.failure("repair_busy", 409)
        try:
            if payload["command"] == "start-all" and "retry" in self.retire().values():
                raise self.failure("old_app_not_removed", 503)
            output, ok = "", True
            for step in steps:   # all of them: a restart whose stop failed must still start the app
                command = [app if part == "{app}" else part for part in step]
                try:
                    run = subprocess.run([sys.executable, "-m", "wam", *command], cwd=self.wam_path, capture_output=True, text=True,
                                         timeout=REPAIR_SECONDS / len(steps), stdin=subprocess.DEVNULL)
                    output, ok = output + run.stdout + run.stderr, ok and run.returncode == 0
                except subprocess.TimeoutExpired:
                    output, ok = output + f"{' '.join(command)} did not finish in time.\n", False
        finally:
            self.busy.release()
        return {"ok": ok, "output": redact(output)[-OUTPUT_CHARS:]}
