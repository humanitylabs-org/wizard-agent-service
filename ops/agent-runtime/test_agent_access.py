"""Access levels (issue 1089): the level picks the account, mounts and network; the model never does.
Run: python3 -m unittest ops/agent-runtime/test_agent_access.py (test_agent_runtime.py runs it in CI)."""
import base64
import http.client
import http.server
import json
import os
import pwd
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import agent_access as access  # noqa: E402
import agent_egress  # noqa: E402
import agent_runtime as ar  # noqa: E402
import agent_signin as signin  # noqa: E402

UIDS = {"wizard-apps": 1000, "wizard-app-access": 1001, "wizard-no-app-access": 1002, "wizard-machine-access": 1003}
LAYOUT = ("APPS_USER=wizard-apps\nAPP_ACCESS_USER=wizard-app-access\nNO_APP_ACCESS_USER=wizard-no-app-access\n"
          "MACHINE_ACCESS_USER=wizard-machine-access\n")
AIS = {"claude": "anthropic", "chatgpt": "openai-codex", "tinfoil": "tinfoil", "local": "local"}
CLAUDE_APP = {"type": "volume", "source": "wizard-ai-accounts-claude"}


class Box(unittest.TestCase):
    """A box with the four accounts, its helper running as wizard-apps, and no Docker."""
    uids, text = UIDS, LAYOUT

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.file = self.root / "layout"
        if self.text:
            self.file.write_text(self.text)

        def account(name):
            if name not in self.uids:
                raise KeyError(name)
            return types.SimpleNamespace(pw_name=name, pw_uid=self.uids[name], pw_gid=self.uids[name])
        for target, name, value in ((access, "LAYOUT", self.file), (pwd, "getpwnam", account), (os, "getuid", lambda: 1000),
                                    (ar, "rootless_docker", lambda: False), (ar, "engine_claude_source", lambda module: CLAUDE_APP)):
            patch = mock.patch.object(target, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        main = types.SimpleNamespace(data_folder=lambda: "/home/wizard-app-access/.hermes")
        (self.root / "agents").mkdir()
        self.driver = access.LevelDriver(ar, ar.Agents(self.root / "agents", None), "hermes", "proxy", access.Access(ar.RuntimeFailure), main)

    def agent(self, level, provider, privacy="standard", isolation="level"):
        folder = self.root / "agents" / "phil"
        folder.mkdir(exist_ok=True)
        (folder / "gateway.key").write_text("gateway-key\n")
        agent = {"schema": 1, "id": "phil", "privacy": privacy, "model": {"provider": provider, "model": "m"},
                 "runtime": {"kind": "container", "app_id": "agent-phil", "port": 18651, **({"isolation": isolation} if isolation else {})},
                 **({"access": level} if level else {})}
        (folder / "agent.json").write_text(json.dumps(agent))
        return agent

    def service(self, level, provider, **more):
        doc = self.driver.document(self.agent(level, provider, **more))
        return doc["services"]["agent-phil"], doc


class Levels(Box):
    def test_changing_the_ai_changes_nothing_an_agent_can_reach(self):
        for level, uid in (("app-access", 1001), ("no-app-access", 1002), ("machine-access", 1003)):
            seen = []
            for provider in AIS.values():
                own, doc = self.service(level, provider)
                self.assertEqual((own["environment"].pop("HERMES_UID"), own["environment"].pop("HERMES_GID")), (str(uid), str(uid)))
                # Claude's sign-in, read-only, is the one thing that comes and goes with the model.
                own["environment"].pop("CLAUDE_SUBSCRIPTION_DIRECTSDK_CONFIG_DIR", None)
                own.pop("depends_on", None)
                own["volumes"] = [v for v in own["volumes"] if not v.endswith(":/run/claude-login:ro")]
                seen.append((own, doc["networks"], doc["services"]["edge"]))
            self.assertEqual(seen, [seen[0]] * len(AIS), level)
            self.assertEqual(seen[0][0]["volumes"], [f"{self.root}/agents/phil/home:/opt/data"])
            self.assertEqual(seen[0][1]["own"], {"name": "wizard-agent-phil", "internal": True, "enable_ipv6": False,
                                                 "driver_opts": {"com.docker.network.bridge.inhibit_ipv4": "true"}})
            self.assertEqual(list(seen[0][0]["networks"]), ["own"])   # the host has no address there, and `uplink` is the sidecars'

    def test_no_service_gets_docker_or_the_apps(self):
        for level in access.ACCOUNT_KEYS:
            for provider in AIS.values():
                text = json.dumps(self.service(level, provider)[1])
                for word in ("docker.sock", "app-data", "tipi", "privileged\": true", "network_mode\": \"host", "/wizard-os"):
                    self.assertNotIn(word, text)

    def test_only_no_app_access_has_no_key_to_the_gateway(self):
        hashes = {level: self.service(level, "anthropic")[1]["services"]["edge"]["environment"]["EDGE_TOKEN_SHA256"] for level in access.ACCOUNT_KEYS}
        self.assertEqual(hashes["app-access"], hashes["machine-access"])
        self.assertNotEqual(hashes["no-app-access"], hashes["app-access"])

    def test_every_extra_agent_of_a_four_account_box_leaves_the_apps_account(self):
        for isolation in ("level", ""):
            agent = self.agent(None, "openai-codex", isolation=isolation)
            self.assertIs(ar.driver_for(agent, object(), None, self.driver), self.driver)
            self.assertEqual(self.driver.document(agent)["services"]["agent-phil"]["environment"]["HERMES_UID"], "1001")
        imported = {**self.agent(None, "anthropic", isolation=""), "imported": {"schema": 1, "format": "hermes"}}
        with self.assertRaisesRegex(ar.RuntimeFailure, "access_import_unsupported"):
            ar.driver_for(imported, types.SimpleNamespace(agents=None), None, self.driver)

    def test_a_missing_shared_or_root_account_starts_nothing(self):
        bad = [{**UIDS, "wizard-no-app-access": uid} for uid in (0, 1000, 1001)] + [{k: v for k, v in UIDS.items() if k != "wizard-no-app-access"}]
        for uids in bad:
            self.uids = uids
            with mock.patch.object(ar, "docker", side_effect=AssertionError("nothing may run")), self.assertRaisesRegex(ar.RuntimeFailure, "access_account"):
                self.driver.apply(self.agent("no-app-access", "anthropic"))

    def test_a_sealed_private_agent_gets_no_public_sign_in(self):
        for provider in ("anthropic", "openai-codex"):
            own, doc = self.service("app-access", provider, privacy="private")
            self.assertEqual(sorted(doc["services"]), ["agent-phil", "edge", "egress"])
            self.assertNotIn("claude", json.dumps(own["volumes"]))

    def test_status_names_an_account_only_when_it_is_really_used(self):
        agent = self.agent("no-app-access", "anthropic")
        status = lambda main, uid: self.driver.access.status(lambda: main, lambda: [(agent, uid)])   # noqa: E731
        self.assertEqual((status(1001, 1002)["main"]["account"], status(1001, 1002)["agents"]), ("wizard-app-access", {"phil": "wizard-no-app-access"}))
        self.assertEqual((status(1000, 10000)["main"]["account"], status(1000, 10000)["agents"]), (None, {"phil": None}))


    def test_rootless_docker_names_no_account(self):
        said = access.Access(ar.RuntimeFailure, lambda: True).status(lambda: 1001, lambda: [(self.agent("no-app-access", "anthropic"), 1002)])
        self.assertEqual((said["accounts"], said["main"], said["agents"]), (True, {"account": None}, {}))

    def test_an_agent_whose_account_is_gone_still_stops(self):
        agent, self.uids = self.agent("no-app-access", "anthropic"), {}
        with mock.patch.object(ar, "docker") as docker:
            self.driver.stop(agent)
        self.assertEqual(docker.call_args[0][0], ["compose", "-p", "agent-phil", "stop"])


class Egress(unittest.TestCase):
    def setUp(self):
        sidecars = ar.RESTRICTED_DIR / "sidecars"
        environment = {"EGRESS_ALLOWLIST_HOSTS": "api.anthropic.com platform.claude.com"}
        names = ("hostname_policy", "upstream_dns", "egress")
        kept = {name: sys.modules.pop(name, None) for name in names}
        self.addCleanup(lambda: [sys.modules.pop(name, None) or (module and sys.modules.update({name: module})) for name, module in kept.items()])
        with mock.patch.dict(os.environ, environment):
            self.egress = agent_egress.load([(sidecars / f"{name}.py").read_text() for name in names])

    def leads_to(self, *found, deny=""):
        out = agent_egress.open_to_public(self.egress, deny)
        with mock.patch.object(self.egress.socket, "getaddrinfo", lambda *a, **k: [(0, 0, 0, "", (item, 443)) for item in found]):
            return out.public_addresses("example.org")

    def test_any_public_name_and_nothing_of_this_box(self):
        self.assertEqual(self.leads_to("93.184.215.14"), ["93.184.215.14"])
        for address in ("127.0.0.1", "172.17.0.1", "192.168.1.5", "10.0.0.2", "100.64.0.9", "169.254.169.254", "::1", "fd7a::1"):
            with self.assertRaises(PermissionError):
                self.leads_to("93.184.215.14", address)
        with self.assertRaises(PermissionError):
            self.leads_to("93.184.215.14", deny="93.184.215.14 2606:2800::1")

    def test_only_dns_names(self):
        allowed = agent_egress.open_to_public(self.egress, "").host_allowed
        self.assertTrue(allowed("en.wikipedia.org"))
        for name in ("localhost", "edge", "box.local", "host.docker.internal", "10.0.0.1"):
            self.assertFalse(allowed(name), name)


class PlainBox(Box):
    text = ""

    def test_nothing_changes_for_agents_without_a_level(self):
        driver = types.SimpleNamespace(agents=self.driver.agents)
        self.assertIs(ar.driver_for(self.agent(None, "anthropic", isolation=""), driver, None, self.driver), driver)
        self.assertEqual(self.driver.access.status(lambda: 1000, lambda: [])["accounts"], False)

    def test_a_level_agent_is_never_the_owners_account(self):
        own, _ = self.service("no-app-access", "anthropic")
        self.assertEqual(own["environment"]["HERMES_UID"], "10000")

    def test_an_unreadable_layout_is_not_a_plain_box(self):
        self.file.write_text("")
        with self.assertRaisesRegex(ar.RuntimeFailure, "access_account_missing"):
            self.driver.access.ids("app-access")


class RepairsTest(unittest.TestCase):
    hidden = "x1" * 12   # made up; what a command might print

    def run_one(self, payload, code=0):
        ran = []

        def run(command, **kwargs):
            ran.append(command[3:])
            return subprocess.CompletedProcess(command, code, f"token={self.hidden}\n", "")
        repairs = access.Repairs("/wam", lambda: {"wizard-mail"}, ar.RuntimeFailure)
        with mock.patch.object(subprocess, "run", run):
            try:
                return ran, repairs.handle("run", payload)
            except ar.RuntimeFailure as error:
                return ran, error.code

    def test_only_the_list_and_only_installed_apps(self):
        self.assertEqual(self.run_one({"command": "restart", "app": "wizard-mail"})[0], [["app", "stop", "wizard-mail"], ["app", "start", "wizard-mail"]])
        for payload in ({"command": "sh"}, {"command": "install", "app": "x"}, {"command": "restart", "app": "--help"}, {"command": "restart"},
                        {"command": "doctor", "app": "wizard-mail"}, {"command": ["doctor"]}, {"command": "doctor", "args": "-x"}):
            self.assertEqual(self.run_one(payload)[0], [], payload)

    def test_a_failed_step_stops_and_no_secret_is_shown(self):
        ran, result = self.run_one({"command": "restart", "app": "wizard-mail"}, code=1)
        self.assertEqual((len(ran), result["ok"]), (1, False))
        self.assertNotIn(self.hidden, result["output"])


def token(**facts):
    part = lambda value: base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip("=")   # noqa: E731
    return f"{part({})}.{part(facts)}.sig"


class State(unittest.TestCase):
    def read(self, home, **payload):
        script = ar.STATE_SCRIPT.replace('"/opt/data"', repr(str(home)))
        run = subprocess.run([sys.executable, "-c", script], input=json.dumps(payload), capture_output=True, text=True)
        return json.loads(run.stdout) if run.returncode == 0 else run.stderr.strip()

    def test_reads_pages_and_follows_no_link(self):
        with tempfile.TemporaryDirectory() as d:
            home, outside = Path(d) / "home", Path(d) / "outside"
            (home / "wiki" / "deep").mkdir(parents=True)
            outside.mkdir()
            (outside / "other.md").write_text("not yours")
            (home / "wiki" / "a.md").write_text("one")
            (home / "wiki" / "deep" / "b.md").write_text("two")
            (home / "wiki" / "big.md").write_text("x" * (64 * 1024 + 1))
            (home / "wiki" / "link.md").symlink_to(outside / "other.md")
            (home / "wiki" / "dir").symlink_to(outside)
            os.link(outside / "other.md", home / "wiki" / "hard.md")
            listed = self.read(home, path="wiki", list=True, texts=True)
            self.assertEqual(sorted(listed["entries"]), ["wiki/a.md", "wiki/big.md", "wiki/deep/b.md", "wiki/hard.md"])
            self.assertEqual(listed["texts"], {"wiki/a.md": "one", "wiki/deep/b.md": "two"})
            self.assertEqual(self.read(home, path="wiki/a.md"), {"text": "one"})
            self.assertEqual([self.read(home, path=f"wiki/{name}") for name in ("link.md", "dir/other.md", "hard.md", "big.md", "none.md")],
                             ["path_refused", "path_refused", "path_refused", "too_large", "missing"])
            self.assertEqual(self.read(home, path="none", list=True)["entries"], [])

    def test_only_a_level_agent_and_only_plain_paths(self):
        for path in ("../x", "/etc/passwd", "a/../b", ".env", "", None, "a//b"):
            with self.assertRaisesRegex(ar.RuntimeFailure, "invalid_path"):
                ar.read_state(object(), {"id": "phil"}, {"path": path})
        with self.assertRaisesRegex(ar.RuntimeFailure, "state_unavailable"):
            ar.read_state(object(), {"id": "phil"}, {"path": "wiki/a.md"})


class SignIns(unittest.TestCase):
    def test_the_newest_usable_chatgpt_sign_in(self):
        good = token(exp=2000, **{"https://api.openai.com/auth": {"chatgpt_account_id": "acct"}})
        store = lambda own, *rows: {"providers": {"openai-codex": {"tokens": {"access_token": own}}}, "credential_pool": {"openai-codex": list(rows)}}   # noqa: E731
        self.assertEqual(signin.chatgpt_login(store(good), 1000), {"token": good, "account": "acct"})
        self.assertEqual(signin.chatgpt_login(store(token(exp=900), {"access_token": good, "priority": 1}), 1000)["token"], good)
        for dead in (store(token(exp=900)), store("nonsense"), store(None, {"access_token": good, "last_status": "dead"}), {}):
            self.assertIsNone(signin.chatgpt_login(dead, 1000))

    def test_signing_out_removes_the_copy(self):
        with tempfile.TemporaryDirectory() as d:
            signin.publish({"token": "x"}, "a.json", os.getuid(), os.getgid(), Path(d))
            self.assertEqual((Path(d) / "a.json").stat().st_mode & 0o777, 0o600)
            signin.publish(None, "a.json", os.getuid(), os.getgid(), Path(d))
            self.assertEqual(os.listdir(d), [])

    def test_the_relay_adds_the_token_and_goes_nowhere_else(self):
        seen = []

        class Upstream(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                seen.append((self.path, self.headers["Authorization"], self.headers["ChatGPT-Account-Id"], self.headers["Cookie"]))
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Set-Cookie", "upstream=1")
                self.end_headers()
                self.wfile.write(b"data: hello\n\n")

        def serve(handler):
            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
            return server.server_port

        with tempfile.TemporaryDirectory() as d:
            upstream = serve(Upstream)
            file = Path(d) / "chatgpt.json"
            relay = serve(type("Relay", (signin.ChatGPT,), {"login": file, "connect": staticmethod(lambda: http.client.HTTPConnection("127.0.0.1", upstream))}))

            def ask(path):
                client = http.client.HTTPConnection("127.0.0.1", relay, timeout=5)
                client.request("POST", path, b"{}", {"Authorization": "Bearer stand-in", "ChatGPT-Account-Id": "other", "Cookie": "a=b"})
                answer = client.getresponse()
                return answer.status, answer.read(), answer.getheader("Set-Cookie")
            self.assertEqual(ask("/codex/responses")[0], 401)   # signed out
            file.write_text(json.dumps({"token": "real", "account": "acct"}))
            self.assertEqual(ask("/codex/responses"), (200, b"data: hello\n\n", None))
            self.assertEqual(seen, [("/backend-api/codex/responses", "Bearer real", "acct", None)])
            for path in ("/codex/../me", "/backend-api/me", "/codex/responses/../../me", "//evil/codex/responses"):
                self.assertEqual(ask(path)[0], 404, path)
            self.assertEqual(len(seen), 1)


class Sync(unittest.TestCase):
    def test_files_replace_what_the_agent_planted(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            managed, home, outside = root / "managed", root / "home", root / "outside"
            for folder in (managed / "skills" / "supervisor", home / "memories", outside):
                folder.mkdir(parents=True)
            (managed / "config.yaml").write_text("new")
            (managed / "skills" / "supervisor" / "SKILL.md").write_text("skill")
            (outside / "secret").write_text("keep")
            (home / "config.yaml").symlink_to(outside / "secret")
            (home / "skills").symlink_to(outside)
            (home / "memories" / "MEMORY.md").write_text("mine")
            signin.sync(managed, home, os.getuid(), os.getgid())
            self.assertEqual((home / "config.yaml").read_text(), "new")
            self.assertFalse((home / "config.yaml").is_symlink() or (home / "skills").is_symlink())
            self.assertEqual((home / "skills" / "supervisor" / "SKILL.md").read_text(), "skill")
            self.assertEqual((os.listdir(outside), (outside / "secret").read_text()), (["secret"], "keep"))
            self.assertEqual((home / "memories" / "MEMORY.md").read_text(), "mine")
            self.assertFalse([name for name in os.listdir(home) if name.startswith(".wizard-sync")])


if __name__ == "__main__":
    unittest.main()
