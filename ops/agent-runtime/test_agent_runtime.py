"""Restricted runtime driver: env contract, no fallback, vendored files checked. Run: python3 -m unittest ops/agent-runtime/test_agent_runtime.py"""
import hashlib
import io
import tarfile
import json
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import agent_runtime as ar  # noqa: E402


def agent_folder(root: Path, agent_id: str, network: dict | None, isolation: str = "restricted") -> dict:
    folder = root / agent_id
    (folder / "home").mkdir(parents=True)
    managed = folder / ("managed" if isolation else "home")
    managed.mkdir(exist_ok=True)
    (managed / ".env").write_text("API_SERVER_KEY=x\n")
    (managed / "config.yaml").write_text("model: {}\n")
    (folder / "runtime.key").write_text("api-key-0123456789\n")
    (folder / "gateway.key").write_text("gateway-key-abcdef\n")
    gateway = folder / "gateway"
    gateway.mkdir(mode=0o700)
    sock = socket.socket(socket.AF_UNIX)
    sock.bind(str(gateway / "gateway.sock"))
    (gateway / "gateway.sock").chmod(0o600)
    sock.close()
    runtime = {"kind": "container", "app_id": f"agent-{agent_id}", "port": 18650}
    if isolation:
        runtime["isolation"] = isolation
    if network is not None:
        runtime["network"] = network
    agent = {"schema": 1, "id": agent_id, "label": "Daily", "runtime": runtime, "model": {"provider": "anthropic"}}
    (folder / "agent.json").write_text(json.dumps(agent))
    return agent


class AgentLocksTest(unittest.TestCase):
    """Issue 1093: what a standard or level agent's container may do (CONTAINER_LOCKS.md)."""

    def test_every_recipe_has_exactly_the_reviewed_locks(self):
        locks = {"cap_drop": ["ALL"], "cap_add": ["CHOWN", "DAC_OVERRIDE", "FOWNER", "KILL", "SETGID", "SETUID"],
                 "security_opt": ["no-new-privileges:true"], "pids_limit": 2048}
        for privacy, provider in (("standard", "anthropic"), ("standard", "openai-codex"), ("standard", "tinfoil"), ("private", "tinfoil")):
            agent = {"id": "a", "label": "A", "privacy": privacy, "model": {"provider": provider}, "runtime": {"app_id": "agent-a", "port": 1}}
            for ports in (False, True):
                doc = json.loads(ar.compose_doc(agent, image="i", proxy_image="p", home_source="/h", uid=1, gid=1, ports=ports))
                service = doc["services"]["agent-a"]
                self.assertEqual({key: service.get(key) for key in locks}, locks)
                self.assertFalse({"privileged", "devices", "network_mode", "pid", "ipc", "userns_mode"} & set(service))


class ClaudeLoginMountTest(unittest.TestCase):
    """Issue 1092: an agent never gets the Claude app's own folder (the renewal token, everybody's transcripts)."""

    VOLUME = {"type": "volume", "source": "wizard-ai-accounts-claude"}

    def doc(self, privacy, provider, claude=VOLUME):
        agent = {"id": "phil", "privacy": privacy, "model": {"provider": provider},
                 "runtime": {"app_id": "agent-phil", "port": 18651}}
        return json.loads(ar.compose_doc(agent, image="img", proxy_image="proxy", home_source="/h", uid=1001, gid=1002,
                                         ports=False, claude=claude))

    def test_standard_claude_agent_gets_its_own_read_only_copy(self):
        doc = self.doc("standard", "anthropic")
        svc, seeder = doc["services"]["agent-phil"], doc["services"]["agent-phil-claude-login"]
        self.assertEqual(svc["volumes"], ["/h:/opt/data", "claude-login-1001:/run/claude-login:ro"])
        self.assertEqual(svc["environment"]["CLAUDE_SUBSCRIPTION_DIRECTSDK_CONFIG_DIR"], "/run/claude-login")
        self.assertEqual(doc["volumes"]["claude-login-1001"]["driver_opts"]["type"], "tmpfs")
        self.assertIn("uid=1001,gid=1002,mode=0700", doc["volumes"]["claude-login-1001"]["driver_opts"]["o"])
        source, copy = seeder["volumes"]
        self.assertEqual((source["target"], source["read_only"], copy), ("/claude-app", True, "claude-login-1001:/run/login"))
        self.assertEqual(doc["volumes"][source["source"]], {"external": True, "name": "wizard-ai-accounts-claude"})
        self.assertEqual((seeder["network_mode"], seeder["cap_drop"], seeder["image"]), ("none", ["ALL"], "img"))
        self.assertEqual((seeder["stop_grace_period"], seeder["tmpfs"]), ("1s", ["/opt/data"]))   # a quick stop, no volume left behind

    def test_no_claude_app_no_login(self):
        self.assertNotIn("volumes", self.doc("standard", "anthropic", None))

    def test_private_or_other_provider_never_gets_it(self):
        for privacy, provider in (("private", "anthropic"), ("private", "tinfoil"), ("standard", "openai-codex")):
            doc = self.doc(privacy, provider)
            self.assertNotIn("volumes", doc)
            self.assertNotIn("claude", json.dumps(doc))


class RestrictedDriverTest(unittest.TestCase):
    def setUp(self):
        rootful = mock.patch.object(ar, "_ROOTLESS", [False])
        rootful.start()
        self.addCleanup(rootful.stop)
        self.tmp = Path(tempfile.mkdtemp()).resolve()   # macOS: /var is a symlink to /private/var
        self.agents = ar.Agents(self.tmp / "agents", None)
        self.driver = ar.RestrictedDriver(self.agents, ar.RESTRICTED_DIR, "")
        self.calls = []
        self.real_docker = ar.docker
        ar.docker = lambda args, **kw: (self.calls.append((args, kw.get("env"))), type("R", (), {"stdout": "", "returncode": 0})())[1]

    def tearDown(self):
        ar.docker = self.real_docker
        shutil.rmtree(self.tmp)

    def claude_agent(self):
        agent = agent_folder(self.tmp / "agents", "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        agent["privacy"] = "standard"
        return agent

    def test_grant_override_digest_is_required_and_verified(self):
        copy = self.tmp / "runtime-grant"
        shutil.copytree(ar.RESTRICTED_DIR, copy)
        with (copy / "compose.claude-login.yml").open("a") as fh:
            fh.write("\n# changed\n")
        with self.assertRaisesRegex(SystemExit, "compose.claude-login.yml differs"):
            ar.verify_vendored(copy)
        manifest = copy / "SOURCE.txt"
        manifest.write_text("\n".join(line for line in manifest.read_text().splitlines()
                                      if not line.endswith("  ./compose.claude-login.yml")))
        with self.assertRaisesRegex(SystemExit, "compose.claude-login.yml is not listed"):
            ar.verify_vendored(copy)

    def test_memory_grant_security_sources_cannot_be_unlisted(self):
        copy = self.tmp / "runtime-security"
        shutil.copytree(ar.RESTRICTED_DIR, copy)
        manifest = copy / "SOURCE.txt"
        original = manifest.read_text()
        for name in ("claude_source.py", "sidecars/claude-init.py", "sidecars/hostname_policy.py", "sidecars/Dockerfile",
                     "conformance/in_agent.py", "conformance/docker_credentials.py", "sidecars/edge.py",
                     "conformance/inspect_check.py", "conformance/ingress_probe.py"):
            with self.subTest(name=name):
                manifest.write_text("\n".join(line for line in original.splitlines() if not line.endswith("  ./" + name)))
                with self.assertRaisesRegex(SystemExit, "is not listed"):
                    ar.verify_vendored(copy)
        manifest.write_text(original)
        ar.verify_vendored(copy)

    def test_env_contract(self):
        agent = agent_folder(self.tmp / "agents", "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        env = self.driver.env(agent)
        self.assertEqual(env["AGENT_PROJECT"], "agent-daily")
        self.assertEqual(env["AGENT_HOME_VOLUME"], str(self.tmp / "agents" / "daily" / "home"))
        self.assertEqual(env["AGENT_API_KEY"], "api-key-0123456789")
        self.assertEqual(env["EDGE_TOKEN_SHA256"], hashlib.sha256(b"gateway-key-abcdef").hexdigest())
        self.assertEqual((env["AGENT_UPLINK_SUBNET"], env["AGENT_SANDBOX_SUBNET"]), ("10.250.0.16/28", "10.251.0.16/28"))
        self.assertNotIn("AGENT_INGRESS_BIND", env)
        self.assertEqual(env["AGENT_GATEWAY_DIR"], str(self.tmp / "agents" / "daily" / "gateway"))
        self.assertNotIn("EDGE_UPSTREAM_HOST", env)
        self.assertNotIn("EDGE_UPSTREAM_PORT", env)
        self.assertNotIn("gateway-key-abcdef", json.dumps(env))

    def test_lifecycle_uses_the_vendored_compose_and_the_agent_service(self):
        agent = agent_folder(self.tmp / "agents", "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        self.driver.apply(agent)
        compose = [args for args, _ in self.calls if args[0] == "compose"]
        self.assertEqual(compose[0][:4], ["compose", "-p", "agent-daily", "-f"])
        self.assertEqual(compose[0][4], str(ar.RESTRICTED_DIR / "compose.yml"))
        self.assertEqual([c[5] for c in compose[:2]], ["stop", "up"])
        build = next(args for args, _ in self.calls if args[0] == "build")
        labels = ar.sidecar_source_labels(ar.RESTRICTED_DIR)
        self.assertIn("org.opencontainers.image.source=" + labels["source"], build)
        self.assertIn("org.opencontainers.image.revision=" + labels["revision"], build)
        self.assertEqual(build[-3:], ["-t", ar.SIDECAR_IMAGE, str(ar.RESTRICTED_DIR / "sidecars")])
        # The agent is stopped before its home is touched, and the home sync runs between stop and up.
        self.assertEqual(compose[0][6:], [ar.RESTRICTED_SERVICE])
        # build, stop, then the home sync, then up: the host never writes into the agent-owned home itself.
        order = [args[0] if args[0] != "compose" else args[5] for args, _ in self.calls if args[0] in ("build", "compose", "run")]
        self.assertEqual(order[:4], ["build", "stop", "run", "up"])
        sync = next(args for args, _ in self.calls if args[0] == "run")
        for flag in (["--network", "none"], ["--read-only"], ["--cap-drop", "ALL"], ["--user", "0:0"]):
            self.assertTrue(any(sync[i:i + len(flag)] == flag for i in range(len(sync))), flag)
        self.assertIn(f"{self.tmp / 'agents' / 'daily' / 'managed'}:/managed:ro", sync)
        self.assertIn(f"{self.tmp / 'agents' / 'daily' / 'home'}:/opt/data", sync)
        self.assertIn("chown 10000:10000", sync[-1])
        # Provider keys land in managed/.env, not in the home.
        self.assertFalse((self.tmp / "agents" / "daily" / "home" / ".env").exists())

    def test_start_and_apply_recreate_legacy_container_endpoints(self):
        # Pre-socket projects can retain stale Docker endpoints without the `agent` DNS alias.
        # Compose's config hash need not change; ordinary `up` leaves that drift untouched.
        agent = agent_folder(self.tmp / "agents", "legacy", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        self.assertNotIn("ingress_socket", agent["runtime"])
        for action in (self.driver.start, self.driver.apply):
            self.calls.clear()
            action(agent)
            up = next(args for args, _ in self.calls if args[0] == "compose" and args[5] == "up")
            self.assertIn("--force-recreate", up)
            self.assertIn("--remove-orphans", up)
            self.assertEqual(up[:3], ["compose", "-p", "agent-legacy"])

    def tinfoil_agent(self, privacy):
        agent = agent_folder(self.tmp / "agents", "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        agent["model"], agent["privacy"] = {"provider": "tinfoil"}, privacy
        return agent

    def compose_files(self):
        up = next(args for args, _ in self.calls if args[0] == "compose" and "up" in args)
        return [up[i + 1] for i, arg in enumerate(up) if arg == "-f"]

    def test_tinfoil_agents_run_with_the_attestation_proxy(self):
        # Issue 1801: a restricted agent on Tinfoil (every private agent there) used to be refused with
        # restricted_provider_unsupported. It now gets the same attestation proxy container agents have.
        for privacy in ("private", "standard"):
            with self.subTest(privacy=privacy):
                shutil.rmtree(self.tmp / "agents", ignore_errors=True)
                self.calls.clear()
                agent = self.tinfoil_agent(privacy)
                with mock.patch.object(ar.Agents, "tinfoil_key", lambda _self: "tk-1801"):
                    result = self.driver.apply(agent)
                self.assertTrue(result["ok"])
                self.assertIn("TINFOIL_API_KEY=tk-1801", (self.tmp / "agents/daily/managed/.env").read_text())
                files = self.compose_files()
                override = self.tmp / "agents/daily/runtime/tinfoil.json"
                self.assertEqual(files, [str(self.driver.compose_file), str(override)])
                services = json.loads(override.read_text())["services"]
                proxy = services["tinfoil"]
                self.assertEqual(proxy["image"], ar.DEFAULT_PROXY_IMAGE)
                # The agent's config.yaml calls http://agent-<id>-tinfoil:3301/v1 (server/agents.mjs hermesConfigYaml).
                self.assertEqual(proxy["networks"], {"sandbox": {"aliases": ["agent-daily-tinfoil"]}, "uplink": {}})
                self.assertEqual(proxy["command"][proxy["command"].index("--allowed-host") + 1], "agent-daily-tinfoil")
                self.assertEqual(proxy["cap_drop"], ["ALL"])
                self.assertTrue(proxy["read_only"])
                self.assertNotIn("environment", proxy)   # no key and no egress detour
                self.assertNotIn("volumes", proxy)
                agent_env = services[ar.RESTRICTED_SERVICE]["environment"]
                self.assertIn("agent-daily-tinfoil", agent_env["NO_PROXY"].split(","))
                self.assertEqual(agent_env["NO_PROXY"], agent_env["no_proxy"])
                self.assertEqual(services[ar.RESTRICTED_SERVICE]["depends_on"], {"tinfoil": {"condition": "service_started"}})
                self.assertNotIn("tk-1801", override.read_text())
                search = services.get("tinfoil-search")
                if privacy == "private":
                    self.assertEqual(search["network_mode"], "service:tinfoil")
                    self.assertIn("websearch.tinfoil.sh", search["command"])
                    self.assertEqual(search["command"][search["command"].index("--allowed-host") + 1], "agent-daily-tinfoil")
                else:
                    self.assertIsNone(search)

    def test_tinfoil_needs_the_key_before_anything_runs(self):
        agent = self.tinfoil_agent("private")
        with self.assertRaises(ar.RuntimeFailure) as raised:
            self.driver.apply(agent)
        self.assertEqual((raised.exception.code, raised.exception.status), ("provider_not_configured", 503))
        self.assertFalse(any(args[0] == "compose" for args, _ in self.calls))

    def test_other_providers_get_no_tinfoil_proxy(self):
        agent = agent_folder(self.tmp / "agents", "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        self.driver.apply(agent)
        self.assertEqual(self.compose_files(), [str(self.driver.compose_file)])
        self.assertFalse((self.tmp / "agents/daily/runtime/tinfoil.json").exists())

    def test_sync_writes_through_a_fresh_temp_dir_and_renames(self):
        agent = agent_folder(self.tmp / "agents", "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        self.driver.apply(agent)
        script = next(args for args, _ in self.calls if args[0] == "run")[-1]
        self.assertIn("mktemp -d /opt/data/.wizard-sync.", script)
        self.assertIn('mv -T -f "$tmp/.env" /opt/data/.env', script)
        self.assertNotIn(".new", script)   # no predictable names an agent could plant

    def test_supervisor_assets_sync_only_after_stop_in_exact_owned_namespaces(self):
        agent = agent_folder(self.tmp / "agents", "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        managed = self.tmp / "agents" / "daily" / "managed"
        for rel in ('plugins/wizard-supervisor-tools', 'skills/reporter', 'skills/supervisor'):
            (managed / rel).mkdir(parents=True, exist_ok=True)
            (managed / rel / 'fixture').write_text('synthetic')
        self.driver.apply(agent)
        script = next(args for args, _ in self.calls if args[0] == 'run')[-1]
        self.assertIn('test ! -L /opt/data/plugins', script)
        self.assertIn('test ! -L /opt/data/skills', script)
        self.assertIn('cp -R /managed/plugins/wizard-supervisor-tools', script)
        self.assertIn('mv -T "$tmp/reporter" /opt/data/skills/reporter', script)
        self.assertNotIn('cp -R /managed/plugins /opt/data', script)
        order = [args[0] if args[0] != 'compose' else args[5] for args, _ in self.calls if args[0] in ('build', 'compose', 'run')]
        self.assertEqual(order[:4], ['build', 'stop', 'run', 'up'])

    def test_sync_timeout_removes_the_named_helper(self):
        agent = agent_folder(self.tmp / "agents", "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        removed = []
        real = ar.docker

        def fake(args, **kw):
            if args[0] == "run":
                raise subprocess.TimeoutExpired(args, 120)
            if args[0] == "rm":
                removed.append(args)
            return real(args, **kw)
        ar.docker = fake
        try:
            with self.assertRaises(ar.RuntimeFailure) as raised:
                self.driver.sync_home(agent)
        finally:
            ar.docker = real
        self.assertEqual(raised.exception.code, "agent_sync_timeout")
        self.assertEqual(len(removed), 1)
        self.assertTrue(removed[0][2].startswith("agent-daily-sync-"))

    def test_only_restricted_agents_lock_per_agent(self):
        agents = self.tmp / "agents"
        agent_folder(agents, "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        agent_folder(agents, "old", None, isolation="")
        runtipi = object()
        runs = ar.Runs(ar.Agents(agents, None), runtipi, self.driver)
        with runs.held("old", "start") as (_, chosen):
            self.assertIs(chosen, runtipi)
            self.assertTrue(ar.LOCK.locked() and ar.agent_lock("old").locked())
            # A restricted action never waits for a Runtipi one.
            with runs.held("daily", "start") as (_, chosen):
                self.assertIs(chosen, self.driver)
                self.assertTrue(ar.agent_lock("daily").locked())
        self.assertFalse(ar.LOCK.locked() or ar.agent_lock("old").locked())

    def test_lifecycle_locks_are_per_agent(self):
        self.assertIs(ar.agent_lock("a"), ar.agent_lock("a"))
        self.assertIsNot(ar.agent_lock("a"), ar.agent_lock("b"))
        with ar.agent_lock("a"):
            self.assertTrue(ar.agent_lock("b").acquire(timeout=1))
            ar.agent_lock("b").release()

    def test_missing_socket_refused_before_docker(self):
        agent = agent_folder(self.tmp / "agents", "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        (self.tmp / "agents" / "daily" / "gateway" / "gateway.sock").unlink()
        with mock.patch.object(ar, "docker") as docker:
            with self.assertRaisesRegex(ar.RuntimeFailure, "agent_socket_not_ready"):
                self.driver.start(agent)
            docker.assert_not_called()

    def test_gateway_symlink_refused_before_docker(self):
        agent = agent_folder(self.tmp / "agents", "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        gateway = self.tmp / "agents" / "daily" / "gateway"
        moved = gateway.with_name("moved")
        gateway.rename(moved)
        gateway.symlink_to(moved, target_is_directory=True)
        with mock.patch.object(ar, "docker") as docker:
            with self.assertRaisesRegex(ar.RuntimeFailure, "agent_socket_not_ready"):
                self.driver.start(agent)
            docker.assert_not_called()

    def test_nonprivate_socket_refused_before_docker(self):
        agent = agent_folder(self.tmp / "agents", "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        (self.tmp / "agents" / "daily" / "gateway" / "gateway.sock").chmod(0o666)
        with mock.patch.object(ar, "docker") as docker:
            with self.assertRaisesRegex(ar.RuntimeFailure, "agent_socket_not_ready"):
                self.driver.start(agent)
            docker.assert_not_called()

    def test_sync_refuses_without_managed_files(self):
        agent = agent_folder(self.tmp / "agents", "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        (self.tmp / "agents" / "daily" / "managed" / "config.yaml").unlink()
        with self.assertRaises(ar.RuntimeFailure) as raised:
            self.driver.apply(agent)
        self.assertEqual(raised.exception.code, "agent_not_prepared")
        self.assertFalse(any(args[0] == "run" or args[-2:] == ["-d", "--remove-orphans"] for args, _ in self.calls))
        self.calls.clear()
        self.driver.stop(agent)
        commands = [args for args, _ in self.calls]
        self.assertEqual(commands[0][-1], "stop")
        self.assertEqual(commands[1][0], "ps")
        self.assertIn("label=com.docker.compose.service=claude-init", commands[1])
        self.assertEqual(len(commands), 2)

    def test_bad_networks_are_refused(self):
        for i, network in enumerate((None, {"uplink": "10.250.0.16/27", "sandbox": "10.251.0.16/28"}, {"uplink": "172.17.0.0/28", "sandbox": "10.251.0.16/28"},
                        {"uplink": "10.250.0.17/28", "sandbox": "10.251.0.16/28"}, {"uplink": "10.251.0.16/28", "sandbox": "10.250.0.16/28"})):
            agent = agent_folder(self.tmp / "agents", f"bad{i}", network)
            with self.assertRaises(ar.RuntimeFailure) as raised:
                self.driver.env(agent)
            self.assertEqual(raised.exception.code, "agent_network_invalid")

    def test_restricted_agents_never_fall_back(self):
        agent = agent_folder(self.tmp / "agents", "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        legacy = agent_folder(self.tmp / "agents", "old", None, isolation="")
        default = object()
        with self.assertRaises(ar.RuntimeFailure) as raised:
            ar.driver_for(agent, default, None)
        self.assertEqual((raised.exception.code, raised.exception.status), ("restricted_runtime_unavailable", 503))
        self.assertIs(ar.driver_for(agent, default, self.driver), self.driver)
        self.assertIs(ar.driver_for(legacy, default, self.driver), default)

    def test_delivery_targets_the_agent_service(self):
        agent = agent_folder(self.tmp / "agents", "daily", {"uplink": "10.250.0.16/28", "sandbox": "10.251.0.16/28"})
        seen = []
        real = ar.container_for
        ar.container_for = lambda project, service: (seen.append((project, service)), "cid")[1]
        try:
            ar.docker = lambda args, **kw: type("R", (), {"stdout": json.dumps({"verified": True}), "returncode": 0, "stderr": ""})()
            ar.deliver(self.driver, agent, {"session_id": "s1", "delivery_key": "k", "body": "b", "title": "t"})
        finally:
            ar.container_for = real
        self.assertEqual(seen, [("agent-daily", "agent")])

    def test_actual_vendored_tree_is_pinned_including_edge(self):
        ar.verify_vendored(ar.RESTRICTED_DIR)
        copy = self.tmp / "stale-edge"
        shutil.copytree(ar.RESTRICTED_DIR, copy)
        with (copy / "sidecars" / "edge.py").open("a") as fh:
            fh.write("\n# stale pin\n")
        with self.assertRaisesRegex(SystemExit, "edge.py differs"):
            ar.verify_vendored(copy)

    def test_sidecar_labels_follow_the_upstream_source_receipt(self):
        labels = ar.sidecar_source_labels(ar.RESTRICTED_DIR)
        text = (ar.RESTRICTED_DIR / "SOURCE.txt").read_text()
        self.assertIn("Source: " + labels["source"], text)
        self.assertIn("Commit: " + labels["revision"], text)
        self.assertRegex(labels["revision"], r"^[0-9a-f]{40}$")
        self.assertEqual(labels["source"], "https://github.com/humanitylabs-org/wizard-app-store")

    def test_sidecar_labels_reject_incomplete_source_receipt(self):
        source = self.tmp / "bad-source"
        source.mkdir()
        (source / "SOURCE.txt").write_text("Source: https://github.com/example/repo\nCommit: not-a-commit\n")
        with self.assertRaises(ar.RuntimeFailure):
            ar.sidecar_source_labels(source)

    def test_vendored_runtime_is_checked(self):
        copy = self.tmp / "runtime"
        shutil.copytree(ar.RESTRICTED_DIR, copy)
        ar.verify_vendored(copy)
        with (copy / "compose.yml").open("a") as fh:
            fh.write("\n# changed\n")
        with self.assertRaises(SystemExit):
            ar.verify_vendored(copy)


class RuntimeUnitTest(unittest.TestCase):
    """The runtime's systemd unit lives in git and keeps secrets in an EnvironmentFile (issue 416)."""
    HERE = Path(__file__).resolve().parent

    def unit(self) -> dict[str, list[str]]:
        keys: dict[str, list[str]] = {}
        for line in (self.HERE / "wizard-agent-runtime.service").read_text().splitlines():
            if line and not line.startswith(("#", "[")) and "=" in line:
                key, value = line.split("=", 1)
                keys.setdefault(key, []).append(value)
        return keys

    def test_unit_starts_current_release_with_known_flags(self):
        unit = self.unit()
        self.assertEqual(len(unit["ExecStart"]), 1)
        argv = unit["ExecStart"][0].split()
        self.assertEqual(argv[1], "%h/.local/share/wizard-agent-runtime/current/agent_runtime.py")
        flags = {a for a in argv if a.startswith("--")}
        source = (self.HERE / "agent_runtime.py").read_text()
        known = set(re.findall(r'add_argument\("(--[a-z-]+)"', source))
        self.assertTrue(flags and flags <= known, flags - known)
        self.assertIn("--token-file", flags)

    def test_unit_lets_sg_reach_the_docker_group(self):
        blocking = {"NoNewPrivileges", "RestrictSUIDSGID", "LockPersonality", "RestrictAddressFamilies",
                    "SystemCallFilter", "ProtectSystem", "ProtectHome", "PrivateTmp", "ReadWritePaths",
                    "ReadOnlyPaths", "PrivateUsers", "DynamicUser"}
        self.assertEqual(blocking & set(self.unit()), set())

    def test_secrets_come_only_from_the_environment_file(self):
        unit = self.unit()
        self.assertEqual(unit["EnvironmentFile"], ["%h/.config/wizard-agent-runtime/runtime.env"])
        self.assertNotIn("Environment", unit)
        example = (self.HERE / "wizard-agent-runtime.env.example").read_text()
        defined = {l.split("=", 1)[0]: l.split("=", 1)[1] for l in example.splitlines() if l and not l.startswith("#")}
        used = set(re.findall(r"\$\{?([A-Z_]+)", unit["ExecStart"][0]))
        self.assertEqual(used, set(defined))
        self.assertTrue(all(v == "" for v in defined.values()), "example must not carry values")


class RootlessDockerTest(unittest.TestCase):
    """Rootless Docker (DOCKER_HOST=unix:///run/user/<uid>/docker.sock, no /var/run/docker.sock): plain docker,
    and the edge runs as container uid 0, which is the daemon's own user there, never host root."""

    def setUp(self):
        ar._ROOTLESS.clear()
        self.addCleanup(ar._ROOTLESS.clear)

    def test_docker_host_uses_plain_docker_not_sg(self):
        done = subprocess.CompletedProcess([], 0, "", "")
        with mock.patch.dict(ar.os.environ, {"DOCKER_HOST": "unix:///run/user/1000/docker.sock"}), \
                mock.patch.object(ar.subprocess, "run", return_value=done) as run:
            ar.docker(["ps"])
        self.assertEqual(run.call_args[0][0][:2], ["docker", "ps"])

    def test_rootless_detected_from_security_options_once(self):
        out = subprocess.CompletedProcess([], 0, '["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]', "")
        with mock.patch.object(ar, "docker", return_value=out) as docker:
            self.assertTrue(ar.rootless_docker()); self.assertTrue(ar.rootless_docker())
        self.assertEqual(docker.call_count, 1)

    def test_rootful_info_is_not_rootless(self):
        out = subprocess.CompletedProcess([], 0, '["name=seccomp,profile=builtin"]', "")
        with mock.patch.object(ar, "docker", return_value=out):
            self.assertFalse(ar.rootless_docker())

    def test_failed_info_refuses_identity_and_retries_after_recovery(self):
        outputs = [subprocess.CompletedProcess([], 1, "", "starting"),
                   subprocess.CompletedProcess([], 0, '["name=rootless"]', "")]
        with mock.patch.object(ar, "docker", side_effect=outputs) as docker:
            with self.assertRaisesRegex(ar.RuntimeFailure, "docker_security_options_unavailable"):
                ar.rootless_docker()
            self.assertTrue(ar.rootless_docker())
            self.assertTrue(ar.rootless_docker())
        self.assertEqual(docker.call_count, 2)

    def test_malformed_security_options_do_not_choose_an_identity(self):
        for text in ('', 'null', '{}', '"name=rootless"', '[null]', 'not-json'):
            ar._ROOTLESS.clear()
            with self.subTest(text=text), mock.patch.object(ar, "docker", return_value=
                    subprocess.CompletedProcess([], 0, text, "")):
                with self.assertRaisesRegex(ar.RuntimeFailure, "docker_security_options_unavailable"):
                    ar.rootless_docker()
                self.assertEqual(ar._ROOTLESS, [])

    def test_rootless_option_matches_a_complete_option(self):
        with mock.patch.object(ar, "docker", return_value=
                subprocess.CompletedProcess([], 0, '["name=rootless-other"]', "")):
            self.assertFalse(ar.rootless_docker())

    def test_env_uses_one_identity_probe_for_uid_and_gid(self):
        driver = object.__new__(ar.RestrictedDriver)
        driver.agents = mock.Mock(root=Path('/fixture/agents'))
        driver.agents.secret.return_value = 'synthetic-runtime-key'
        driver.agents.home.return_value = Path('/fixture/agents/daily/home')
        driver.image = 'fixture-image'
        agent = {'id': 'daily', 'runtime': {'network': {
            'uplink': '10.250.0.16/28', 'sandbox': '10.251.0.16/28'}}}
        for rootless in (True, False):
            with self.subTest(rootless=rootless), mock.patch.object(ar, 'rootless_docker', return_value=rootless) as probe, \
                    mock.patch.object(ar.os, 'getuid', return_value=4321), \
                    mock.patch.object(ar.os, 'getgid', return_value=8765):
                env = driver.env(agent)
                self.assertEqual(probe.call_count, 1)
                self.assertEqual(env['AGENT_EDGE_UID'], '0' if rootless else '4321')
                self.assertEqual(env['AGENT_EDGE_GID'], '0' if rootless else '8765')

    def test_probe_process_failures_are_structured_and_not_cached(self):
        for error in (subprocess.TimeoutExpired('docker', 15), FileNotFoundError('fixture')):
            with self.subTest(error=type(error).__name__), mock.patch.object(ar, 'docker', side_effect=error):
                with self.assertRaisesRegex(ar.RuntimeFailure, 'docker_security_options_unavailable'):
                    ar.rootless_docker()
                self.assertEqual(ar._ROOTLESS, [])

    def test_missing_or_unwritable_default_socket_uses_sg(self):
        for exists, writable in ((False, False), (True, False)):
            with self.subTest(exists=exists), mock.patch.dict(ar.os.environ, {}, clear=True), \
                    mock.patch.object(ar.Path, 'exists', return_value=exists), \
                    mock.patch.object(ar.os, 'access', return_value=writable), \
                    mock.patch.object(ar.subprocess, 'run', return_value=
                        subprocess.CompletedProcess([], 0, '', '')) as run:
                ar.docker(['info'], timeout=5)
                self.assertEqual(run.call_args.args[0], ['sg', 'docker', '-c', 'docker info'])


class UnixSocketListenerTest(unittest.TestCase):
    """--socket (issue 582): the same API on a Unix socket, 0666, token still required, stale socket replaced."""

    def request(self, path, method, url, token=None):
        import http.client
        conn = http.client.HTTPConnection("localhost")
        conn.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        conn.sock.connect(str(path))
        conn.request(method, url, headers={"Authorization": f"Bearer {token}"} if token else {})
        r = conn.getresponse()
        body = r.read()
        conn.close()
        return r.status, body

    def test_socket_serves_the_api_with_the_token(self):
        import os
        import stat as st
        import threading
        with tempfile.TemporaryDirectory() as d:
            sock = Path(d) / "runtime.sock"
            sock_dir_probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock_dir_probe.bind(str(sock))   # a stale socket left by an earlier run
            sock_dir_probe.close()
            agents = ar.Agents(Path(d) / "agents", None)
            (Path(d) / "agents").mkdir()
            server, where = ar.serve(7795, sock, ar.make_handler("t" * 32, agents, object()))
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                self.assertEqual(where, f"unix:{sock}")
                self.assertEqual(st.S_IMODE(os.stat(sock).st_mode), 0o666)
                status, body = self.request(sock, "GET", "/healthz", "t" * 32)
                self.assertEqual(status, 200, body)
                status, _ = self.request(sock, "POST", "/agents/a/start", "wrong-token-wrong-token-wrong")
                self.assertEqual(status, 401)
            finally:
                server.shutdown()
                server.server_close()
            self.assertFalse(sock.exists())

    def test_socket_never_replaces_a_file(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "runtime.sock"
            path.write_text("not a socket")
            with self.assertRaises(OSError):
                ar.UnixHTTPServer(path, ar.make_handler("t" * 32, ar.Agents(Path(d), None), object()))
            self.assertEqual(path.read_text(), "not a socket")

    def test_a_live_socket_is_never_taken_over(self):
        import threading
        with tempfile.TemporaryDirectory() as d:
            sock = Path(d) / "runtime.sock"
            handler = ar.make_handler("t" * 32, ar.Agents(Path(d), None), object())
            first, _ = ar.serve(7795, sock, handler)
            threading.Thread(target=first.serve_forever, daemon=True).start()
            try:
                # a second, overlapping helper must refuse rather than unlink the live listener's socket
                with self.assertRaises(OSError):
                    ar.UnixHTTPServer(sock, handler)
                status, _ = self.request(sock, "GET", "/healthz", "t" * 32)
                self.assertEqual(status, 200)
            finally:
                first.shutdown()
                first.server_close()

    def test_shutdown_leaves_a_newer_helpers_socket(self):
        import threading
        with tempfile.TemporaryDirectory() as d:
            sock = Path(d) / "runtime.sock"
            handler = ar.make_handler("t" * 32, ar.Agents(Path(d), None), object())
            old, _ = ar.serve(7795, sock, handler)
            old.socket.close()
            sock.rename(Path(d) / "old.sock")   # the old listener went away (kept, so its inode is never reused)
            # and a newer helper bound the same path
            new, _ = ar.serve(7795, sock, handler)
            threading.Thread(target=new.serve_forever, daemon=True).start()
            try:
                old.server_close()   # the old instance's late shutdown
                self.assertTrue(sock.exists())
                status, _ = self.request(sock, "GET", "/healthz", "t" * 32)
                self.assertEqual(status, 200)
            finally:
                new.shutdown()
                new.server_close()
            self.assertFalse(sock.exists())

    def test_without_socket_it_stays_on_loopback(self):
        server, where = ar.serve(0, None, ar.make_handler("t" * 32, ar.Agents(Path("/nonexistent"), None), object()))
        try:
            self.assertEqual(server.server_address[0], "127.0.0.1")
            self.assertTrue(where.startswith("127.0.0.1:"))
        finally:
            server.server_close()


def _load_place_stream_tests():
    # CI runs only this file: pull in the streamed-placement tests (issue 464) from their own module.
    import importlib.util
    spec = importlib.util.spec_from_file_location("test_agent_place_stream", Path(__file__).resolve().parent / "test_agent_place_stream.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.PlaceStreamTest


PlaceStreamTest = _load_place_stream_tests()


def _load_private_search_tests():
    # CI runs only this file: pull in the private Tinfoil search sidecar tests (issue 416).
    import importlib.util
    spec = importlib.util.spec_from_file_location("test_private_search", Path(__file__).resolve().parent / "test_private_search.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.PrivateSearchTests


PrivateSearchTests = _load_private_search_tests()


def _load_main_delivery_tests():
    # CI runs only this file: pull in the main-agent delivery tests (issue 666).
    import importlib.util
    spec = importlib.util.spec_from_file_location("test_main_delivery", Path(__file__).resolve().parent / "test_main_delivery.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.MainDeliveryTest


MainDeliveryTest = _load_main_delivery_tests()


class TinfoilKeyFromVolumeTest(unittest.TestCase):
    """Issue 582: a standard install's helper reads the key the owner saved in the Tinfoil app, from its volume."""

    def tar_of(self, data: bytes) -> bytes:
        import io, tarfile
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w") as tar:
            info = tarfile.TarInfo("connection.json"); info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        return buf.getvalue()

    def run_with(self, connection: bytes | None, mounts=None):
        mounts = mounts if mounts is not None else [{"Name": "wizard-tinfoil-private-data", "Destination": "/data"}]
        calls = []
        def fake_docker(args, **kw):
            calls.append(args)
            if args[0] == "ps":
                return type("R", (), {"stdout": "abc123\n", "returncode": 0})()
            return type("R", (), {"stdout": json.dumps(mounts), "returncode": 0})()
        def fake_run(cmd, **kw):
            calls.append(cmd)
            if connection is None:
                return type("R", (), {"stdout": b"", "returncode": 1})()
            return type("R", (), {"stdout": self.tar_of(connection), "returncode": 0})()
        with mock.patch.object(ar, "docker", fake_docker), mock.patch.object(ar.subprocess, "run", fake_run), \
                mock.patch.object(ar, "docker_cmd", lambda a: ["docker", *a]):
            return ar.Agents(Path("/nonexistent"), None, "wizard-tinfoil-private-data").tinfoil_key(), calls

    def test_reads_the_saved_key_from_the_tinfoil_volume(self):
        key, calls = self.run_with(json.dumps({"key": "tk-synthetic", "authenticated": True}).encode())
        self.assertEqual(key, "tk-synthetic")
        self.assertIn(["docker", "cp", "abc123:/data/private/connection.json", "-"], calls)
        self.assertIn(["ps", "-a", "--filter", "volume=wizard-tinfoil-private-data", "--format", "{{.ID}}"], calls)

    def test_no_saved_key_or_no_container_gives_no_key(self):
        self.assertEqual(self.run_with(None)[0], "")
        self.assertEqual(self.run_with(b"{}")[0], "")
        self.assertEqual(self.run_with(b"not json")[0], "")
        self.assertEqual(self.run_with(b'{"key":"x"}', mounts=[{"Name": "other", "Destination": "/data"}])[0], "")

    def test_a_key_file_still_wins_and_no_source_means_provider_not_configured(self):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "k.env"; f.write_text("TINFOIL_API_KEY=from-file\n")
            with mock.patch.object(ar, "tinfoil_key_from_volume", lambda v, b="": "from-volume"):
                self.assertEqual(ar.Agents(Path(d), f, "vol").tinfoil_key(), "from-file")
                self.assertEqual(ar.Agents(Path(d), None, "vol").tinfoil_key(), "from-volume")
            self.assertEqual(ar.Agents(Path(d), None).tinfoil_key(), "")
            home = Path(d) / "a" / "home"; home.mkdir(parents=True); (home / ".env").write_text("A=1\n")
            agent = {"id": "a", "model": {"provider": "tinfoil"}}
            with mock.patch.object(ar, "tinfoil_key_from_volume", lambda v, b="": "tk-vol"):
                ar.Agents(Path(d), None, "vol").add_provider_keys(agent)
            self.assertIn("TINFOIL_API_KEY=tk-vol", (home / ".env").read_text())
            with self.assertRaises(ar.RuntimeFailure) as raised:
                ar.Agents(Path(d), None).add_provider_keys(agent)
            self.assertEqual(raised.exception.code, "provider_not_configured")

    def test_the_flag_is_accepted(self):
        self.assertIn('"--tinfoil-key-volume"', Path(ar.__file__).read_text())


class TinfoilKeyFromRuntipiBindTest(unittest.TestCase):
    """Issue 979: a fresh Runtipi box keeps the Tinfoil volume as a bind under a root-only app-data/.../volumes/
    folder, with no Docker volume of that name: the key file can't be opened and `--filter volume=<name>` finds
    nothing. The helper finds the Tinfoil container by the bind's host folder and copies the key out of it."""

    ROOT = "/home/wizard/runtipi/app-data/wizardapps/wizard-tinfoil/volumes/tinfoil-private-data"

    def tar_of(self, data: bytes) -> bytes:
        import io, tarfile
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w") as tar:
            info = tarfile.TarInfo("connection.json"); info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        return buf.getvalue()

    def run_with(self, matches: dict, mounts: list, key_file: str | None = None):
        calls = []
        def fake_docker(args, **kw):
            calls.append(args)
            if args[0] == "ps":
                return type("R", (), {"stdout": matches.get(args[3], ""), "returncode": 0})()
            return type("R", (), {"stdout": json.dumps(mounts), "returncode": 0})()
        def fake_run(cmd, **kw):
            calls.append(cmd)
            return type("R", (), {"stdout": self.tar_of(b'{"key": "tk-bind-979"}'), "returncode": 0})()
        key_file = key_file if key_file is not None else self.ROOT + "/private/connection.json"
        with mock.patch.object(ar, "docker", fake_docker), mock.patch.object(ar.subprocess, "run", fake_run), \
                mock.patch.object(ar, "docker_cmd", lambda a: ["docker", *a]):
            agents = ar.Agents(Path("/nonexistent"), Path(key_file) if key_file else None, "wizard-tinfoil-private-data")
            return agents.tinfoil_key(), calls

    def test_the_bind_source_of_the_unreadable_key_file_finds_the_container(self):
        bind = [{"Type": "bind", "Source": self.ROOT, "Destination": "/data"}]
        key, calls = self.run_with({f"volume={self.ROOT}": "tin979\n"}, bind)
        self.assertEqual(key, "tk-bind-979")
        self.assertIn(["ps", "-a", "--filter", f"volume={self.ROOT}", "--format", "{{.ID}}"], calls)
        self.assertIn(["docker", "cp", "tin979:/data/private/connection.json", "-"], calls)

    def test_the_tinfoil_service_label_finds_it_when_the_paths_differ(self):
        bind = [{"Type": "bind", "Source": "/srv/runtipi/app-data/wizardapps/wizard-tinfoil/volumes/tinfoil-private-data/",
                 "Destination": "/data"}]
        key, _ = self.run_with({"label=com.docker.compose.service=wizard-tinfoil": "tin979\n"}, bind, key_file="")
        self.assertEqual(key, "tk-bind-979")

    def test_another_bind_of_a_found_container_is_not_read(self):
        other = [{"Type": "bind", "Source": "/home/wizard/runtipi/app-data/wizardapps/other/volumes/data", "Destination": "/data"}]
        key, calls = self.run_with({"label=com.docker.compose.service=wizard-tinfoil": "tin979\n"}, other)
        self.assertEqual(key, "")
        self.assertFalse(any(c[:2] == ["docker", "cp"] for c in calls))

    def test_bind_source_comes_only_from_the_tinfoil_connection_file(self):
        self.assertEqual(ar.tinfoil_bind_source(Path(self.ROOT + "/private/connection.json")), self.ROOT)
        self.assertEqual(ar.tinfoil_bind_source(Path("/etc/wizard/tinfoil-key.env")), "")
        self.assertEqual(ar.tinfoil_bind_source(None), "")


class RuntipiFirstInstallTest(unittest.TestCase):
    def test_a_fresh_agent_is_installed_before_its_override_is_written(self):
        # Issue 582: Runtipi answers 404 APP_ERROR_APP_NOT_FOUND for /user-config of an app it has not installed.
        from unittest.mock import Mock
        driver=object.__new__(ar.RuntipiDriver)
        agent={'id':'private','runtime':{'app_id':'agent-private'},'model':{'provider':'tinfoil'}}
        order=[]
        driver.agents=Mock(); driver.agents.add_provider_keys=lambda a: None
        rt=Mock(); driver.cli=Mock(); driver.cli.Config.return_value.runtipi.return_value=rt
        driver._installed=lambda rt_, a: 'install' in order
        driver._install=lambda a: (order.append('install'), {'id':'x','urn':'u','status':'running'})[1]
        def override(a, rt_):
            assert 'install' in order, 'override written before the app exists'
            order.append('override')
        driver._override=override
        driver.stop=lambda a: (order.append('stop'), {'ok':True,'status':'stopped'})[1]
        driver.start=lambda a: (order.append('start'), {'ok':True,'status':'running'})[1]
        result=driver.apply(agent)
        self.assertEqual(order, ['install','override','stop','start'])
        self.assertEqual((result['ok'], result['status'], result['install']['status']), (True,'running','running'))
        order.clear(); order.append('install')   # installed: override, then restart, as before
        driver.apply(agent)
        self.assertEqual(order, ['install','override','stop','start'])
        order.clear()
        driver._install=lambda a: (order.append('install'), {'id':'x','urn':'u','status':'stopped'})[1]
        driver.apply(agent)
        self.assertEqual(order, ['install','override','start'])

    def test_a_restart_that_does_not_stop_fails_instead_of_reporting_the_old_container(self):
        # Issue 582 tester: Runtipi refused the stop (invalid override), the old container kept running, and the
        # start right after answered 'running', so apply returned 200 with the override never applied.
        from unittest.mock import Mock
        driver=object.__new__(ar.RuntipiDriver)
        agent={'id':'private','runtime':{'app_id':'agent-private'},'model':{'provider':'tinfoil'}}
        order=[]
        driver.agents=Mock(); driver.agents.add_provider_keys=lambda a: None
        rt=Mock(); driver.cli=Mock(); driver.cli.Config.return_value.runtipi.return_value=rt
        driver._override=lambda a, rt_: order.append('override')
        driver.stop=lambda a: (order.append('stop'), {'ok':False,'status':'running'})[1]
        driver.start=lambda a: (order.append('start'), {'ok':True,'status':'running'})[1]
        driver._installed=lambda rt_, a: True
        with self.assertRaises(ar.RuntimeFailure) as caught:
            driver.apply(agent)
        self.assertEqual(caught.exception.code, 'stop_running')
        self.assertEqual(order, ['override','stop'])
        order.clear()
        driver._installed=lambda rt_, a: 'install' in order
        driver._install=lambda a: (order.append('install'), {'id':'x','urn':'u','status':'running'})[1]
        with self.assertRaises(ar.RuntimeFailure):
            driver.apply(agent)
        self.assertEqual(order, ['install','override','stop'])

    def test_a_failed_override_on_a_fresh_install_stops_the_new_app(self):
        # Codex review: a running fresh install must not keep the package's stock home when the override fails.
        from unittest.mock import Mock
        driver=object.__new__(ar.RuntipiDriver)
        agent={'id':'private','runtime':{'app_id':'agent-private'},'model':{'provider':'tinfoil'}}
        order=[]
        driver.agents=Mock(); driver.agents.add_provider_keys=lambda a: None
        rt=Mock(); driver.cli=Mock(); driver.cli.Config.return_value.runtipi.return_value=rt
        driver._installed=lambda rt_, a: 'install' in order
        driver._install=lambda a: (order.append('install'), {'id':'x','urn':'u','status':'running'})[1]
        def override(a, rt_):
            order.append('override'); raise ar.RuntimeFailure('search_override_conflict')
        driver._override=override
        driver.stop=lambda a: (order.append('stop'), {'ok':True,'status':'stopped'})[1]
        driver.start=lambda a: (order.append('start'), {'ok':True,'status':'running'})[1]
        with self.assertRaises(ar.RuntimeFailure) as caught:
            driver.apply(agent)
        self.assertEqual(caught.exception.code, 'search_override_conflict')
        self.assertEqual(order, ['install','override','stop'])


class StockRuntipiInstallTest(unittest.TestCase):
    """Issue 979 (reopened): fresh boxes run stock Runtipi, whose wam installs only apps in its git store, so the
    agent's local package was refused (wam.index.IndexError_ from stock_record) and no private agent was ever built."""

    def fake_wam(self, stock: bool, calls: dict):
        import types
        class PrivateError(RuntimeError):
            pass
        private = types.SimpleNamespace(PrivateError=PrivateError, token=lambda: '', pull=lambda image, tok: None,
                                        head_commit=lambda repo, tok: '', fetch=lambda repo, commit, dest, tok: None)
        def prepare(root, store, repo):
            # wam's private.prepare: fetch the package, write its recipe (with wam's own category) under root.
            src = Path(tempfile.mkdtemp()) / 'src'
            private.fetch(repo, private.head_commit(repo, private.token()), src, private.token())
            cfg = json.loads((src / 'runtipi' / 'config.json').read_text())
            cfg['categories'] = ['agent']
            out = Path(root) / 'repos' / store / 'apps' / cfg['id']
            out.mkdir(parents=True)
            (out / 'config.json').write_text(json.dumps(cfg))
            (out / 'docker-compose.yml').write_text((src / 'runtipi' / 'docker-compose.yml').read_text())
            calls['prepare'] = (str(root), store, repo)
            return {'id': cfg['id'], 'repo': repo, 'private': True, 'install': {'commit': 'c' * 40}}
        private.prepare = prepare
        cli = mock.Mock()
        cli.Config.return_value.home = '/synthetic/.wizard-os'
        def install(c, ref, given, wait=True, _record=None):
            calls['install'] = (ref, _record)
            if stock and _record is None:   # what wam's stock_record answers for a package outside the store
                raise LookupError('no app from wizard-os-agents/agent-private in the Wizard store')
            return {'id': 'agent-private', 'urn': 'agent-private:wizardapps', 'status': 'installing'}
        cli.install.side_effect = install
        stock_mod = types.ModuleType('wam.stock_runtipi'); stock_mod.on = lambda home: stock
        pkg = types.ModuleType('wam'); pkg.stock_runtipi = stock_mod
        return cli, private, {'wam': pkg, 'wam.stock_runtipi': stock_mod}

    def install(self, stock: bool):
        calls: dict = {}
        cli, private, modules = self.fake_wam(stock, calls)
        with tempfile.TemporaryDirectory() as d, mock.patch.dict(sys.modules, modules):
            driver = object.__new__(ar.RuntipiDriver)
            driver.agents = ar.Agents(Path(d), None)
            driver.image, driver.proxy_image, driver.cli, driver.private = 'stock-hermes', ar.DEFAULT_PROXY_IMAGE, cli, private
            driver._ensure_images = lambda a: None
            driver._settle = lambda rt, a, want, timeout: 'running'
            agent = {'id': 'private', 'label': 'Private', 'privacy': 'private', 'model': {'provider': 'tinfoil'},
                     'runtime': {'app_id': 'agent-private', 'kind': 'container', 'port': 18650}}
            real_run = subprocess.run
            def run(cmd, *args, **kwargs):
                if 'exec' in cmd and 'runtipi' in cmd:   # the copy into the store, through the Runtipi container
                    calls['exec'] = cmd
                    with tarfile.open(fileobj=io.BytesIO(kwargs['input'])) as tar:
                        calls['recipe'] = json.loads(tar.extractfile('./config.json').read())
                    return subprocess.CompletedProcess(cmd, 0, b'', b'')
                return real_run(cmd, *args, **kwargs)
            # docker_cmd may wrap the command in `sg docker -c ...` on a box without socket access: keep it a list.
            with mock.patch.object(ar, 'docker_cmd', side_effect=lambda args: ['docker', *args]), \
                    mock.patch.object(ar.subprocess, 'run', side_effect=run):
                result = driver._install(agent)
        return result, calls

    def test_a_stock_box_installs_the_agent_from_its_store_with_a_category_stock_runtipi_accepts(self):
        result, calls = self.install(stock=True)
        self.assertEqual(result['status'], 'running')
        self.assertEqual(calls['prepare'][1:], ('wizardapps', 'wizard-os-agents/agent-private'))
        self.assertIn('/data/repos/wizardapps/apps/agent-private', calls['exec'])
        self.assertEqual((calls['recipe']['categories'], calls['recipe']['wizard_type']), (['ai'], 'agent'))
        ref, record = calls['install']
        self.assertEqual((ref, record['id']), ('agent-private', 'agent-private'))

    def test_a_fork_box_keeps_the_private_repo_install(self):
        result, calls = self.install(stock=False)
        self.assertEqual(result['status'], 'running')
        self.assertEqual(calls['install'], ('wizard-os-agents/agent-private', None))
        self.assertNotIn('exec', calls)

    def test_a_failure_names_its_step_and_never_its_message(self):
        def inner():
            [][0]
        try:
            inner()
        except IndexError as error:
            where = ar.failure_where(error)
        self.assertRegex(where, r'^test_agent_runtime\.py:\d+ inner < test_agent_runtime\.py:\d+ ')
        self.assertNotIn('out of range', where)


class PrepareAheadTest(unittest.TestCase):
    """Issue 809: POST /prepare pulls and keeps what a first Tinfoil agent needs before the owner connects the key."""

    def post(self, port, path, body, token="t" * 32):
        import http.client
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        data = json.dumps(body).encode()
        conn.request("POST", path, body=data, headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                                                       "Content-Length": str(len(data))})
        r = conn.getresponse()
        out = (r.status, json.loads(r.read() or b"{}"))
        conn.close()
        return out

    def test_runtipi_prepare_pulls_the_hermes_and_proxy_images_once_and_keeps_them(self):
        driver = object.__new__(ar.RuntipiDriver)
        driver.image, driver.proxy_image = "ghcr.io/x/hermes-agent:1", "ghcr.io/tinfoilsh/tinfoil-proxy:0.2.3"
        calls, have, keepers = [], set(), set()

        def fake_docker(args, timeout=900, check=True, **kw):
            calls.append(args[:2])
            if args[:2] == ["image", "inspect"]:
                return subprocess.CompletedProcess(args, 0 if args[2] in have else 1, "", "")
            if args[0] == "pull":
                have.add(args[-1])
            if args[0] == "ps":
                name = args[-1].split("^")[1].rstrip("$")
                return subprocess.CompletedProcess(args, 0, name if name in keepers else "", "")
            if args[0] == "create":
                keepers.add(args[2])
            return subprocess.CompletedProcess(args, 0, "", "")
        with mock.patch.object(ar, "docker", fake_docker):
            result = driver.prepare("tinfoil")
            self.assertEqual(result, {"ok": True, "images": [driver.image, driver.proxy_image]})
            self.assertEqual(have, {driver.image, driver.proxy_image})
            self.assertEqual(keepers, {"wizard-agent-image-hermes-agent-1", "wizard-agent-image-tinfoil-proxy-0-2-3"})
            calls.clear()
            driver.prepare("tinfoil")   # a second prepare (or the apply after it) downloads nothing
            self.assertNotIn(["pull", "-q"], calls)
            self.assertFalse([c for c in calls if c[0] == "create"])

    def test_the_route_needs_the_token_and_a_known_provider_and_takes_no_agent_lock(self):
        import threading

        class Driver:
            def __init__(self):
                self.asked = []

            def prepare(self, provider):
                self.asked.append(provider)
                return {"ok": True, "images": ["a"]}
        driver = Driver()
        server, where = ar.serve(0, None, ar.make_handler("t" * 32, ar.Agents(Path("/nonexistent"), None), driver))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        port = server.server_address[1]
        try:
            self.assertEqual(self.post(port, "/prepare", {"provider": "tinfoil"}, token="w" * 32)[0], 401)
            self.assertEqual(self.post(port, "/prepare", {"provider": "anthropic"}), (400, {"error": "invalid_payload"}))
            self.assertEqual(self.post(port, "/prepare", ["tinfoil"]), (400, {"error": "invalid_payload"}))
            with ar.LOCK:   # an agent's apply holding the lifecycle lock never holds up a prepare
                self.assertEqual(self.post(port, "/prepare", {"provider": "tinfoil"}), (200, {"ok": True, "images": ["a"]}))
            self.assertEqual(driver.asked, ["tinfoil"])
        finally:
            server.shutdown()
            server.server_close()

    def test_a_driver_without_prepare_answers_nothing_to_do(self):
        import threading
        server, _ = ar.serve(0, None, ar.make_handler("t" * 32, ar.Agents(Path("/nonexistent"), None), object()))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            self.assertEqual(self.post(server.server_address[1], "/prepare", {"provider": "tinfoil"}), (200, {"ok": True, "images": []}))
        finally:
            server.shutdown()
            server.server_close()


class RuntipiOverrideMergeTest(unittest.TestCase):
    """Issue 582: a fresh agent's override already holds wam's YAML network block; merge into it, never replace it."""

    def fake_wam(self):
        import types, yaml
        class Tagged:
            def __init__(self, tag, value): self.tag, self.value = tag, value
            def __eq__(self, other): return isinstance(other, Tagged) and (self.tag, self.value) == (other.tag, other.value)
        class L(yaml.SafeLoader): pass
        class D(yaml.SafeDumper): pass
        L.add_multi_constructor("!", lambda l, tag, n: Tagged("!" + tag, l.construct_sequence(n, deep=True)
                                                           if isinstance(n, yaml.SequenceNode) else l.construct_mapping(n, deep=True)))
        D.add_representer(Tagged, lambda d, v: (lambda node: (setattr(node, "tag", v.tag), node)[1])(d.represent_data(v.value)))
        net = types.ModuleType("wam.network")
        net.load_yaml = lambda t: yaml.load(t, Loader=L)
        net.dump_yaml = lambda d: yaml.dump(d, Dumper=D, sort_keys=False)
        pkg = types.ModuleType("wam"); pkg.network = net
        return {"wam": pkg, "wam.network": net}, Tagged

    def test_wam_yaml_network_block_is_kept_and_the_home_and_search_are_added(self):
        modules, Tagged = self.fake_wam()
        with tempfile.TemporaryDirectory() as d, mock.patch.dict(sys.modules, modules):
            home = Path(d) / "private" / "home"; home.mkdir(parents=True)
            driver = object.__new__(ar.RuntipiDriver)
            driver.home_mount = "alongside"; driver.proxy_image = ar.DEFAULT_PROXY_IMAGE
            driver.agents = ar.Agents(Path(d), None)
            agent = {"id": "private", "privacy": "private", "model": {"provider": "tinfoil"},
                     "runtime": {"app_id": "agent-private", "kind": "container", "port": 7801}}
            main, _ = ar.service_names(agent)
            state = {"dockerCompose": f"services:\n  {main}:\n    networks: !override\n    - wizard-app-agent-private\n"
                                      f"    volumes:\n    - /stock/home:/opt/data\n", "appEnv": ""}
            def req(method, path, payload=None):
                if method == "PUT":
                    state.update({k: v + "\n" for k, v in payload.items()})
                return dict(state)
            rt = mock.Mock(); rt.req.side_effect = req
            driver._override(agent, rt)
            doc = modules["wam.network"].load_yaml(state["dockerCompose"])
            svc = doc["services"][main]
            self.assertEqual(svc["networks"], Tagged("!override", ["wizard-app-agent-private"]))
            self.assertEqual(svc["volumes"], [f"{home}:/opt/data"])   # the agent's own home replaces the stock one
            self.assertEqual(svc["environment"]["HERMES_UID"], str(home.stat().st_uid))
            self.assertIn(f"{main}-search", doc["services"])
            self.assertIn("networks: !override", state["dockerCompose"])
            driver._override(agent, rt)   # idempotent, and the read-back check passes on YAML too
            self.assertEqual(modules["wam.network"].load_yaml(state["dockerCompose"]), doc)

    def test_a_recipe_that_already_has_the_search_service_does_not_get_it_twice(self):
        # Issue 582 tester: the override repeated the search service a fresh package's recipe already has, and
        # Runtipi refused the app ("security_opt items at 0 and 1 are equal").
        modules, _ = self.fake_wam()
        with tempfile.TemporaryDirectory() as d, mock.patch.dict(sys.modules, modules):
            home = Path(d) / "agents" / "private" / "home"; home.mkdir(parents=True)
            driver = object.__new__(ar.RuntipiDriver)
            driver.home_mount = "alongside"; driver.proxy_image = ar.DEFAULT_PROXY_IMAGE
            driver.agents = ar.Agents(Path(d) / "agents", None)
            driver.cli = mock.Mock(); driver.cli.Config.return_value.runtipi_root = Path(d) / "runtipi"
            agent = {"id": "private", "privacy": "private", "model": {"provider": "tinfoil"},
                     "runtime": {"app_id": "agent-private", "kind": "container", "port": 7801}}
            main, _ = ar.service_names(agent)
            recipe = Path(d) / "runtipi" / "apps" / ar.STORE / "agent-private" / "docker-compose.yml"
            recipe.parent.mkdir(parents=True)
            recipe.write_text(ar.compose_doc(agent, image="stock", proxy_image=ar.DEFAULT_PROXY_IMAGE,
                                             home_source="/stock", uid=1000, gid=1000, ports=False))
            state = {"dockerCompose": "", "appEnv": ""}
            def req(method, path, payload=None):
                if method == "PUT":
                    state.update(payload)
                return dict(state)
            rt = mock.Mock(); rt.req.side_effect = req
            driver._override(agent, rt)
            doc = json.loads(state["dockerCompose"])
            self.assertNotIn(f"{main}-search", doc["services"])
            self.assertNotIn("depends_on", doc["services"][main])
            self.assertEqual(doc["services"][main]["volumes"], [f"{home}:/opt/data"])
            recipe.unlink()   # a legacy (or unreadable) recipe still gets the service added, as before
            state.update({"dockerCompose": "", "appEnv": ""})
            driver._override(agent, rt)
            self.assertIn(f"{main}-search", json.loads(state["dockerCompose"])["services"])

    def test_a_tinfoil_connection_json_works_as_the_key_file(self):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "connection.json"; f.write_text(json.dumps({"key": "tk-json", "authenticated": True}))
            self.assertEqual(ar.Agents(Path(d), f).tinfoil_key(), "tk-json")
            f.write_text("{}")
            self.assertEqual(ar.Agents(Path(d), f).tinfoil_key(), "")


class RuntipiFirstInstallRetryTest(unittest.TestCase):
    def driver(self, outcomes):
        driver = object.__new__(ar.RuntipiDriver)
        order = []
        driver.agents = mock.Mock(); driver.agents.add_provider_keys = lambda a: None
        driver.cli = mock.Mock(); driver.cli.Config.return_value.runtipi.return_value = mock.Mock()
        driver._installed = lambda rt, a: False
        def install(a):
            order.append("install")
            out = outcomes.pop(0)
            if isinstance(out, Exception):
                raise out
            return out
        driver._install = install
        driver._override = lambda a, rt: order.append("override")
        driver.stop = lambda a: (order.append("stop"), {"ok": True, "status": "stopped"})[1]
        driver.start = lambda a: (order.append("start"), {"ok": True, "status": "running"})[1]
        return driver, order

    def test_a_first_install_that_ends_missing_is_tried_once_more(self):
        agent = {"id": "private", "runtime": {"app_id": "agent-private"}}
        driver, order = self.driver([ar.RuntimeFailure("install_missing"), {"id": "x", "urn": "u", "status": "running"}])
        self.assertTrue(driver.apply(agent)["ok"])
        self.assertEqual(order, ["install", "install", "override", "stop", "start"])
        driver, order = self.driver([ar.RuntimeFailure("install_missing"), ar.RuntimeFailure("install_missing")])
        with self.assertRaises(ar.RuntimeFailure):
            driver.apply(agent)
        self.assertEqual(order, ["install", "install"])
        driver, order = self.driver([ar.RuntimeFailure("docker_failed")])
        with self.assertRaises(ar.RuntimeFailure):
            driver.apply(agent)
        self.assertEqual(order, ["install"])


class SystemSkillsMountTest(unittest.TestCase):
    """Issue 810: every non-restricted container agent mounts the box's builder bundle (system skills) read-only."""

    def bundle(self, d):
        base = Path(d) / "wizard-os" / "builder"
        (base / "releases" / "r1" / "system-skills" / "wizard-guide").mkdir(parents=True)
        (base / "current").symlink_to(Path("releases") / "r1", target_is_directory=True)
        return base

    def driver(self, d, builder):
        driver = object.__new__(ar.RuntipiDriver)
        driver.home_mount = "alongside"; driver.proxy_image = ar.DEFAULT_PROXY_IMAGE
        driver.agents = ar.Agents(Path(d) / "agents", None)
        driver.builder_dir = builder
        return driver

    def agent(self, d, agent_id="private", **extra):
        (Path(d) / "agents" / agent_id / "home").mkdir(parents=True, exist_ok=True)
        agent = {"schema": 1, "id": agent_id, "label": "Private", "privacy": "private", "model": {"provider": "anthropic"},
                 "runtime": {"app_id": f"agent-{agent_id}", "kind": "container", "port": 7801}, **extra}
        (Path(d) / "agents" / agent_id / "agent.json").write_text(json.dumps(agent))
        return agent

    def runtipi(self, state):
        def req(method, path, payload=None):
            if method == "PUT":
                state.update(payload)
            return dict(state)
        rt = mock.Mock(); rt.req.side_effect = req
        return rt

    def test_builder_source_needs_a_real_bundle(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertIsNone(ar.builder_source(Path(d) / "nothing"))   # never let Docker create a missing folder
            base = self.bundle(d)
            self.assertEqual(ar.builder_source(base), base.resolve())
            link = Path(d) / "link"; link.symlink_to(base)
            self.assertIsNone(ar.builder_source(link))

    def test_the_override_mounts_the_bundle_read_only_and_keeps_the_home(self):
        with tempfile.TemporaryDirectory() as d:
            base = self.bundle(d)
            driver = self.driver(d, base)
            agent = self.agent(d)
            main, _ = ar.service_names(agent)
            state = {"dockerCompose": "", "appEnv": ""}
            driver._override(agent, self.runtipi(state))
            vols = json.loads(state["dockerCompose"])["services"][main]["volumes"]
            home = Path(d) / "agents" / "private" / "home"
            self.assertEqual(vols, [f"{home}:/opt/data", f"{base.resolve()}:{ar.BUILDER_MOUNT}:ro"])
            driver._override(agent, self.runtipi(state))   # idempotent
            self.assertEqual(json.loads(state["dockerCompose"])["services"][main]["volumes"], vols)
            driver.builder_dir = Path(d) / "missing"   # a box without the bundle: no mount at all
            state2 = {"dockerCompose": "", "appEnv": ""}
            driver._override(agent, self.runtipi(state2))
            self.assertFalse(ar.has_builder_mount(json.loads(state2["dockerCompose"])["services"][main]["volumes"]))

    def test_compose_doc_and_compose_driver_mount_it_too(self):
        with tempfile.TemporaryDirectory() as d:
            base = self.bundle(d)
            agent = self.agent(d)
            main, _ = ar.service_names(agent)
            doc = json.loads(ar.compose_doc(agent, image="i", proxy_image="p", home_source="/h", uid=1, gid=1, ports=False,
                                            builder=base))
            self.assertIn(f"{base}:{ar.BUILDER_MOUNT}:ro", doc["services"][main]["volumes"])
            plain = json.loads(ar.compose_doc(agent, image="i", proxy_image="p", home_source="/h", uid=1, gid=1, ports=False))
            self.assertEqual(plain["services"][main]["volumes"], ["/h:/opt/data"])
            path = ar.ComposeDriver(ar.Agents(Path(d) / "agents", None), "i", "p", base)._file(agent)
            self.assertIn(f"{base.resolve()}:{ar.BUILDER_MOUNT}:ro", json.loads(path.read_text())["services"][main]["volumes"])

    def test_agents_from_before_get_the_mount_once_when_the_helper_starts(self):
        with tempfile.TemporaryDirectory() as d:
            base = self.bundle(d)
            driver = self.driver(d, base)
            running = self.agent(d, "private")
            stopped = self.agent(d, "work")
            self.agent(d, "sealed", runtime={"app_id": "agent-sealed", "kind": "container", "port": 7802, "isolation": "restricted"})
            states = {a: {"dockerCompose": "", "appEnv": ""} for a in ("agent-private", "agent-work")}
            status = {"agent-private": "running", "agent-work": "stopped"}
            order = []
            rt = mock.Mock()
            def req(method, path, payload=None):
                state = states[path.rsplit("/", 1)[-1].split(":")[0]]
                if method == "PUT":
                    state.update(payload)
                return dict(state)
            rt.req.side_effect = req
            rt.app.side_effect = lambda urn: {"app": {"status": status[urn.split(":")[0]]}}
            driver.cli = mock.Mock(); driver.cli.Config.return_value.runtipi.return_value = rt
            driver._installed = lambda rt_, a: a["id"] in ("private", "work")
            driver._stopped = lambda a: order.append(("stop", a["id"]))
            driver.start = lambda a: (order.append(("start", a["id"])), {"ok": True})[1]
            done = driver.reconcile_builder_mounts()
            self.assertEqual(done, {"private": "restarted", "work": "added"})
            self.assertEqual(order, [("stop", "private"), ("start", "private")])
            for app in ("agent-private", "agent-work"):
                self.assertTrue(ar.has_builder_mount(json.loads(states[app]["dockerCompose"])["services"][app]["volumes"]))
            order.clear()
            self.assertEqual(driver.reconcile_builder_mounts(), {"private": "kept", "work": "kept"})   # once only
            self.assertEqual(order, [])
            driver.builder_dir = Path(d) / "missing"
            self.assertEqual(driver.reconcile_builder_mounts(), {})

    def test_private_agent_search_on_an_old_proxy_is_moved_and_restarted_once(self):
        # Issue 1019: also on a box without the system skills bundle.
        with tempfile.TemporaryDirectory() as d:
            driver = self.driver(d, Path(d) / "missing")
            self.agent(d, "secret", privacy="private", model={"provider": "tinfoil"})
            self.agent(d, "plain")
            # Per kind: a restricted agent (refuses Tinfoil anyway) and a host-profile agent (no Runtipi app) are never
            # touched, even with a stale search entry; the main agent is not an agent record here at all.
            self.agent(d, "sealed", model={"provider": "tinfoil"},
                       runtime={"app_id": "agent-sealed", "kind": "container", "port": 7802, "isolation": "restricted"})
            self.agent(d, "hosted", model={"provider": "tinfoil"},
                       runtime={"app_id": "agent-hosted", "kind": "host-profile", "port": 7803})
            stale = lambda app: {"dockerCompose": json.dumps({"services": {f"{app}-search": ar.private_search_service(
                {"runtime": {"app_id": app}}, "ghcr.io/tinfoilsh/tinfoil-proxy:0.2.3")}}), "appEnv": ""}
            old = json.loads(stale("agent-secret")["dockerCompose"])["services"]["agent-secret-search"]
            states = {"agent-secret": stale("agent-secret"), "agent-plain": {"dockerCompose": "", "appEnv": ""},
                      "agent-sealed": stale("agent-sealed"), "agent-hosted": stale("agent-hosted")}
            untouched = {app: dict(states[app]) for app in ("agent-sealed", "agent-hosted")}
            order = []
            rt = mock.Mock()
            def req(method, path, payload=None):
                state = states[path.rsplit("/", 1)[-1].split(":")[0]]
                if method == "PUT":
                    state.update(payload)
                return dict(state)
            rt.req.side_effect = req
            rt.app.side_effect = lambda urn: {"app": {"status": "running"}}
            driver.cli = mock.Mock(); driver.cli.Config.return_value.runtipi.return_value = rt
            driver._recipe_service = lambda agent, name: None
            driver._installed = lambda rt_, a: a["runtime"]["app_id"] in ("agent-secret", "agent-plain", "agent-sealed")
            driver._stopped = lambda a: order.append(("stop", a["id"]))
            driver.start = lambda a: (order.append(("start", a["id"])), {"ok": True})[1]
            self.assertEqual(driver.reconcile_builder_mounts(), {"secret": "restarted"})
            self.assertEqual(order, [("stop", "secret"), ("start", "secret")])
            search = json.loads(states["agent-secret"]["dockerCompose"])["services"]["agent-secret-search"]
            self.assertEqual(search, {**old, "image": ar.DEFAULT_PROXY_IMAGE})
            self.assertEqual({app: states[app] for app in untouched}, untouched)
            order.clear()
            self.assertEqual(driver.reconcile_builder_mounts(), {})   # once only
            self.assertEqual(order, [])


class ClaudeLoginFollowsEngineTest(unittest.TestCase):
    """Issues 969 and 1092: a standard Claude agent has its own copy of the sign-in the running Claude engine uses, also
    after `wam alongside` moved that to the host's Claude folder (and back), and never the folder itself. Agents
    installed before are carried over."""

    HOST = {"type": "bind", "source": "/srv/owner/.claude"}
    VOLUME = {"type": "volume", "source": "wizard-ai-accounts-claude"}
    COPY = "claude-login-1000:/run/claude-login:ro"

    def driver(self, d, source):
        driver = object.__new__(ar.RuntipiDriver)
        driver.home_mount = "stock"; driver.proxy_image = ar.DEFAULT_PROXY_IMAGE; driver.image = "img"
        driver.agents = ar.Agents(Path(d) / "agents", None)
        driver.builder_dir = Path(d) / "no-bundle"
        driver.engine = source
        driver._claude_engine_source = lambda: driver.engine
        driver._mounts = lambda agent, service: None
        driver.cli = mock.Mock(); driver.cli.Config.return_value.runtipi_root = Path(d) / "runtipi"
        return driver

    def agent(self, d, agent_id="phil", privacy="standard", provider="anthropic"):
        (Path(d) / "agents" / agent_id / "home").mkdir(parents=True, exist_ok=True)
        agent = {"schema": 1, "id": agent_id, "label": agent_id, "privacy": privacy, "model": {"provider": provider},
                 "runtime": {"app_id": f"agent-{agent_id}", "kind": "container", "port": 7801}}
        (Path(d) / "agents" / agent_id / "agent.json").write_text(json.dumps(agent))
        return agent

    def old_recipe(self, d, app, folder="apps/wizardapps"):
        """A recipe as the releases before issue 1092 installed it."""
        path = Path(d) / "runtipi" / folder / app / "docker-compose.yml"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"services": {app: {
            "image": "installed-image", "volumes": ["/h:/opt/data", "claude-login:/claude"],
            "environment": {"HERMES_UID": "1000", ar.CLAUDE_ENV: "/claude"}}},
            "x-runtipi": {"schema_version": 2}, "volumes": {"claude-login": {"name": "wizard-ai-accounts-claude", "external": True}}}))
        return path

    def runtipi(self, states, status=None):
        def req(method, path, payload=None):
            state = states.setdefault(path.rsplit("/", 1)[-1].split(":")[0], {"dockerCompose": "", "appEnv": ""})
            if method == "PUT":
                state.update(payload)
            return dict(state)
        rt = mock.Mock(); rt.req.side_effect = req
        rt.app.side_effect = lambda urn: {"app": {"status": (status or {}).get(urn.split(":")[0], "running")}}
        return rt

    def reconciling(self, driver, rt):
        order = []
        driver.cli.Config.return_value.runtipi.return_value = rt
        driver._installed = lambda rt_, a: True
        driver._stopped = lambda a: order.append(("stop", a["id"]))
        driver.start = lambda a: (order.append(("start", a["id"])), driver._restart_note(a).unlink(), {"ok": True})[2]
        return order

    def override(self, states, app):
        text = states.get(app, {}).get("dockerCompose", "")
        return json.loads(text) if text.strip() else {"services": {}}

    def vols(self, states, app):
        return (self.override(states, app)["services"].get(app) or {}).get("volumes", [])

    def source(self, states, app):
        return self.override(states, app)["services"][f"{app}-claude-login"]["volumes"][0]

    def test_the_copy_follows_the_engine_and_the_folder_itself_is_never_mounted(self):
        with tempfile.TemporaryDirectory() as d:
            driver, agent, states = self.driver(d, self.HOST), self.agent(d), {}
            rt = self.runtipi(states)
            driver._override(agent, rt)
            self.assertEqual(self.vols(states, "agent-phil"), [self.COPY])
            self.assertEqual((self.source(states, "agent-phil")["source"], self.source(states, "agent-phil")["read_only"]),
                             ("/srv/owner/.claude", True))
            first = dict(states["agent-phil"])
            driver._override(agent, rt)   # idempotent
            self.assertEqual(states["agent-phil"], first)
            driver.engine = None           # Claude app stopped: leave it as it is
            driver._override(agent, rt)
            self.assertEqual(states["agent-phil"], first)
            driver.engine = self.VOLUME    # `wam alongside --off`: back on the app's volume
            driver._override(agent, rt)
            self.assertEqual(self.vols(states, "agent-phil"), [self.COPY])
            self.assertEqual(self.source(states, "agent-phil")["source"], "claude-app-login")
            self.assertNotIn("/srv/owner", states["agent-phil"]["dockerCompose"])

    def test_the_copy_belongs_to_the_agents_own_user_on_an_alongside_box(self):
        with tempfile.TemporaryDirectory() as d:
            driver, agent, states = self.driver(d, self.HOST), self.agent(d), {}
            driver.home_mount = "alongside"
            st = driver.agents.home("phil").stat()
            driver._override(agent, self.runtipi(states))
            doc = self.override(states, "agent-phil")
            self.assertEqual(doc["services"]["agent-phil-claude-login"]["environment"], {"AGENT_UID": str(st.st_uid), "AGENT_GID": str(st.st_gid)})
            self.assertEqual(doc["services"]["agent-phil"]["environment"],
                             {ar.CLAUDE_ENV: "/run/claude-login", "HERMES_UID": str(st.st_uid), "HERMES_GID": str(st.st_gid)})
            self.assertIn(f"claude-login-{st.st_uid}", doc["volumes"])

    def test_a_private_or_other_provider_agent_loses_every_way_to_the_login(self):
        with tempfile.TemporaryDirectory() as d:
            for agent_id, privacy, provider in (("priv", "private", "anthropic"), ("gpt", "standard", "openai-codex")):
                driver, agent, app = self.driver(d, self.VOLUME), self.agent(d, agent_id), f"agent-{agent_id}"
                recipe, states = self.old_recipe(d, app), {}
                rt = self.runtipi(states)
                driver._override(agent, rt)   # it was a standard Claude agent first
                self.assertEqual(self.vols(states, app), [self.COPY])
                doc = self.override(states, app)
                doc["services"][app]["volumes"] += ["/srv/owner/.claude:/claude", "/x:/y"]
                states[app]["dockerCompose"] = json.dumps(doc)
                recipe = self.old_recipe(d, app)
                driver._override(self.agent(d, agent_id, privacy, provider), rt)
                self.assertEqual(self.override(states, app), {"services": {app: {"volumes": ["/x:/y"]}}})
                self.assertNotIn("claude", recipe.read_text())

    def test_agents_from_before_are_carried_over_once(self):
        with tempfile.TemporaryDirectory() as d:
            driver = self.driver(d, None)
            recipes = [self.old_recipe(d, f"agent-{self.agent(d, i)['id']}") for i in ("phil", "idle")]
            stored = self.old_recipe(d, "agent-phil", "repos/wizardapps/apps")
            self.agent(d, "priv", "private")
            # What `wam alongside` and the helper before issue 1092 wrote: the owner's own Claude folder.
            states = {"agent-phil": {"appEnv": "", "dockerCompose": json.dumps({
                "services": {"agent-phil": {"volumes": ["/srv/owner/.claude:/claude"]}},
                "x-wizard-claude-login": {"folder": "/srv/owner/.claude", "services": ["agent-phil"]}})}}
            rt = self.runtipi(states, {"agent-idle": "stopped"})
            order = self.reconciling(driver, rt)
            # No engine: the sign-in stays as it is, only the container's locks are added (issue 1093).
            self.assertEqual(driver.reconcile_claude_logins(), {"phil": "restarted", "idle": "changed"})
            self.assertIn("claude-login:/claude", json.loads(recipes[0].read_text())["services"]["agent-phil"]["volumes"])
            self.assertEqual(driver.reconcile_claude_logins(), {})
            order.clear()
            driver.engine = self.HOST
            self.assertEqual(driver.reconcile_claude_logins(), {"phil": "restarted", "idle": "changed"})
            self.assertEqual(order, [("stop", "phil"), ("start", "phil")])
            for app in ("agent-phil", "agent-idle"):
                self.assertEqual(self.vols(states, app), [self.COPY])
                # The image the agent runs, never another one: that may not be on the box.
                self.assertEqual(self.override(states, app)["services"][f"{app}-claude-login"]["image"], "installed-image")
            self.assertNotIn("x-wizard-claude-login", self.override(states, "agent-phil"))
            for path in (*recipes, stored):
                app = path.parent.name
                self.assertEqual(json.loads(path.read_text()), {"services": {app: {
                    "image": "installed-image", "volumes": ["/h:/opt/data"], "environment": {"HERMES_UID": "1000"}, **ar.AGENT_LOCKS}},
                    "x-runtipi": {"schema_version": 2}})
            order.clear()
            self.assertEqual(driver.reconcile_claude_logins(), {})   # once only
            driver.engine = self.VOLUME
            self.assertEqual(driver.reconcile_claude_logins(), {"phil": "restarted", "idle": "changed"})
            self.assertEqual(order, [("stop", "phil"), ("start", "phil")])

    def test_an_agent_that_left_claude_loses_the_mount_of_its_old_recipe_also_without_the_app(self):
        with tempfile.TemporaryDirectory() as d:
            driver = self.driver(d, None)
            self.agent(d, "gpt", "standard", "openai-codex"); recipe = self.old_recipe(d, "agent-gpt")
            order = self.reconciling(driver, self.runtipi({}))
            self.assertEqual(driver.reconcile_claude_logins(), {"gpt": "restarted"})
            self.assertNotIn("claude", recipe.read_text())
            self.assertEqual(driver.reconcile_claude_logins(), {})
            self.assertEqual(order, [("stop", "gpt"), ("start", "gpt")])

    def test_a_recipe_runtipi_owns_is_rewritten_through_its_container(self):
        with tempfile.TemporaryDirectory() as d:
            driver, agent = self.driver(d, self.VOLUME), self.agent(d)
            self.old_recipe(d, "agent-phil")
            calls = []
            def run(code):
                return lambda cmd, **kw: (calls.append((cmd, kw["input"])), subprocess.CompletedProcess(cmd, code, "", "no"))[1]
            with mock.patch.object(Path, "replace", side_effect=PermissionError()), mock.patch.object(ar, "docker_cmd", lambda a: ["docker", *a]):
                with mock.patch.object(ar.subprocess, "run", run(0)):
                    driver._clean_recipes(agent)
                with mock.patch.object(ar.subprocess, "run", run(1)), self.assertRaisesRegex(ar.RuntimeFailure, "recipe_unreachable"):
                    driver._clean_recipes(agent)
            cmd, text = calls[0]
            self.assertEqual((cmd[:4], cmd[-1]), (["docker", "exec", "-i", "runtipi"], "/data/apps/wizardapps/agent-phil/docker-compose.yml"))
            self.assertNotIn("claude", text)

    def test_a_recipe_that_cant_be_read_never_restarts_the_agent(self):
        with tempfile.TemporaryDirectory() as d:
            driver = self.driver(d, self.VOLUME)
            self.agent(d); recipe = self.old_recipe(d, "agent-phil")
            states: dict = {}
            order = self.reconciling(driver, self.runtipi(states))
            driver._mounts = lambda agent, service: {"/claude": "wizard-ai-accounts-claude"}
            text = recipe.read_text()
            with mock.patch.object(Path, "read_text", autospec=True, side_effect=self.closed(recipe)), \
                    mock.patch.object(ar, "docker_cmd", lambda a: ["docker", *a]):
                for code, stdout, outcome in ((1, "", "retry"), (0, "{broken", "retry"), (0, text, "restarted")):
                    done = subprocess.CompletedProcess([], code, stdout, "no")
                    with mock.patch.object(ar.subprocess, "run", lambda cmd, **kw: done):
                        self.assertEqual((driver.reconcile_claude_logins(), len(order)), ({"phil": outcome}, 2 * (outcome == "restarted")))
            # Read through Runtipi's container: the image is the agent's own, which is on the box.
            self.assertEqual(self.override(states, "agent-phil")["services"]["agent-phil-claude-login"]["image"], "installed-image")

    @staticmethod
    def closed(closed):
        real = Path.read_text
        def read(path, *args, **kw):
            if path == closed:
                raise PermissionError(13, "Permission denied")
            return real(path, *args, **kw)
        return read

    def test_what_a_running_container_mounts(self):
        mounts = [{"Type": "volume", "Name": "v", "Source": "/var/lib/docker/v", "Destination": "/a"},
                  {"Type": "bind", "Source": "/srv/owner/.claude", "Destination": "/claude-app"}]
        with tempfile.TemporaryDirectory() as d:
            driver, agent = self.driver(d, None), self.agent(d)
            del driver._mounts
            for ids, expected in (("one\n", {"/a": "v", "/claude-app": "/srv/owner/.claude"}), ("", None), ("one\ntwo\n", None)):
                answers = {"ps": ids, "inspect": json.dumps(mounts)}
                with mock.patch.object(ar, "docker", lambda args, **kw: subprocess.CompletedProcess(args, 0, answers[args[0]], "")):
                    self.assertEqual(driver._mounts(agent, "agent-phil"), expected)

    def test_a_restart_that_failed_after_the_files_were_saved_is_tried_again(self):
        with tempfile.TemporaryDirectory() as d:
            driver = self.driver(d, self.HOST)
            self.agent(d, "phil")
            states = {}
            order = self.reconciling(driver, self.runtipi(states))
            works = driver._stopped
            driver._stopped = mock.Mock(side_effect=ar.RuntimeFailure("stop_unknown"))
            self.assertEqual(driver.reconcile_claude_logins(), {"phil": "retry"})
            self.assertEqual(self.vols(states, "agent-phil"), [self.COPY])   # saved, not restarted
            driver._stopped = works
            mounts = {}
            driver._mounts = lambda agent, service: mounts.get(service)
            new = {"/opt/data": "/h", "/run/claude-login": "x_claude-login-1000"}
            for main, seeder, outcome in (({"/claude": "wizard-ai-accounts-claude"}, None, {"phil": "restarted"}),   # the old mount
                                          ({"/opt/data": "/h"}, None, {"phil": "restarted"}),                        # no sign-in at all
                                          (new, {"/claude-app": "wizard-ai-accounts-claude"}, {"phil": "restarted"}),   # the engine's old place
                                          (new, {"/claude-app": "/srv/owner/.claude"}, {}), (new, None, {})):
                mounts.update({"agent-phil": main, "agent-phil-claude-login": seeder})
                self.assertEqual(driver.reconcile_claude_logins(), outcome)
            self.assertEqual(order, [("stop", "phil"), ("start", "phil")] * 3)

    def test_an_installed_agent_gets_the_containers_locks_once(self):
        """Issue 1093: also an agent that has nothing to do with Claude."""
        with tempfile.TemporaryDirectory() as d:
            driver = self.driver(d, None)
            recipes = []
            for agent_id, provider in (("gpt", "openai-codex"), ("idle", "openai-codex")):
                agent = self.agent(d, agent_id, provider=provider)
                path = Path(d) / "runtipi" / "apps/wizardapps" / f"agent-{agent_id}" / "docker-compose.yml"
                path.parent.mkdir(parents=True)
                doc = json.loads(ar.compose_doc(agent, image="i", proxy_image="p", home_source="/h", uid=1, gid=1, ports=False))
                for key in ar.AGENT_LOCKS:
                    del doc["services"][f"agent-{agent_id}"][key]
                path.write_text(json.dumps(doc)); recipes.append(path)
            order = self.reconciling(driver, self.runtipi({}, {"agent-idle": "stopped"}))
            self.assertEqual(driver.reconcile_claude_logins(), {"gpt": "restarted", "idle": "changed"})
            for path in recipes:
                service = json.loads(path.read_text())["services"][path.parent.name]
                self.assertEqual({key: service.get(key) for key in ar.AGENT_LOCKS}, ar.AGENT_LOCKS)
            self.assertEqual(driver.reconcile_claude_logins(), {})
            self.assertEqual(order, [("stop", "gpt"), ("start", "gpt")])

    def test_a_restart_that_was_cut_off_is_finished_unless_the_owner_stopped_the_agent(self):
        """Issue 1093: the files are right after the first try, so only the note can say the agent should run."""
        with tempfile.TemporaryDirectory() as d:
            driver, agent = self.driver(d, None), self.agent(d, "gpt", provider="openai-codex")
            recipe, status, fails = self.old_recipe(d, "agent-gpt"), {"agent-gpt": "running"}, {"stop": 0, "start": 0}
            rt = self.runtipi({}, status)
            answer = rt.req.side_effect
            def req(method, path, payload=None, timeout=0):
                action = path.rsplit("/", 1)[-1]
                if action in fails:
                    if fails[action]:
                        fails[action] -= 1
                        raise OSError("Runtipi does not answer")
                    status["agent-gpt"] = {"stop": "stopped", "start": "running"}[action]
                return answer(method, path, payload)
            rt.req.side_effect, rt.wait_status.side_effect = req, lambda urn, want, timeout=0: status["agent-gpt"]
            driver.cli.Config.return_value.runtipi.return_value = rt
            driver._installed = lambda rt_, a: True
            driver.agents.add_provider_keys = mock.Mock()
            for failing in ("stop", "start"):
                status["agent-gpt"], fails[failing] = "running", 1
                self.old_recipe(d, "agent-gpt")
                self.assertEqual(driver.reconcile_claude_logins(), {"gpt": "retry"})
                self.assertEqual(json.loads(recipe.read_text())["services"]["agent-gpt"]["cap_drop"], ["ALL"])
                self.assertEqual(driver.reconcile_claude_logins(), {"gpt": "restarted"}, failing)
                self.assertEqual((status["agent-gpt"], driver.reconcile_claude_logins()), ("running", {}))
            fails["start"] = 1
            self.old_recipe(d, "agent-gpt")
            self.assertEqual(driver.reconcile_claude_logins(), {"gpt": "retry"})
            driver.stop(agent)
            self.assertEqual((driver.reconcile_claude_logins(), status["agent-gpt"]), ({}, "stopped"))

    def test_every_kind_uses_the_engines_login(self):
        """Parity (claude-login-follows-app): container and restricted agents copy the same engine mount; main and host
        profiles read the host folder wam binds the engine to."""
        with tempfile.TemporaryDirectory() as d:
            container = self.agent(d, "phil")
            self.assertEqual(self.driver(d, self.HOST).claude_source(container), self.HOST)
            sealed = self.agent(d, "sealed")
            sealed["runtime"]["isolation"] = "restricted"
            restricted = object.__new__(ar.RestrictedDriver)
            restricted.runtime_dir = ar.RESTRICTED_DIR
            with mock.patch.object(ar, "engine_claude_source", lambda module: self.HOST):
                self.assertEqual(restricted.claude_source(sealed), self.HOST)
                self.assertEqual(ar.RestrictedDriver.claude_source(restricted, container), None)   # not restricted

    def test_the_engine_source_comes_from_the_running_engines_mount(self):
        calls = []
        def engine(folder):
            record = json.dumps({"Config": {"Labels": {"com.docker.compose.service": "wizard-claude-engine"}}, "State": {"Running": True},
                                 "Mounts": [{"Type": "bind", "Source": folder, "Destination": "/claude"}]})
            return mock.patch.object(ar, "docker", lambda args, **kw: (calls.append(args[0]), subprocess.CompletedProcess(
                args, 0, "abc\n" if args[0] == "ps" else record, ""))[1])
        with engine("/srv/owner/.claude"):
            self.assertEqual(ar.engine_claude_source(ar.load_claude_source(ar.RESTRICTED_DIR)), self.HOST)
        self.assertEqual(calls, ["ps", "inspect"])
        # CLAUDE_CONFIG_DIR may name any folder, and `wam alongside` binds the engine to it.
        for folder, found in (("/srv/owner/.claude", True), ("/srv/owner/claude-work", True), ("/root/.claude", True), ("/", False), ("", False)):
            with engine(folder):
                self.assertEqual(ar.running_claude_source(), {"type": "bind", "source": folder} if found else None)


def load_tests(loader, tests, pattern):   # issue 1089: the access levels and the main agent, in the one file CI runs here
    import test_agent_access
    import test_main_delivery
    tests.addTests(loader.loadTestsFromModule(test_agent_access))
    tests.addTests(loader.loadTestsFromTestCase(test_main_delivery.MainDeliveryTest))
    return tests


if __name__ == "__main__":
    unittest.main()
