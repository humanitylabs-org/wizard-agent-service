"""What the box runs, read-only (issue 1063), against a stand-in docker. Run: python3 ops/agent-runtime/test_box_status.py"""
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import agent_runtime as ar  # noqa: E402
import box_status as bs  # noqa: E402
from log_redact import redact, secret_values  # noqa: E402

# Made from parts, so no line here looks like a real key to a scanner.
RANDOM = "q7Zk2Lw9" + "Xv4Tn8Rb1Yc6Md3P"
FAKE_DOCKER = """#!/usr/bin/env python3
import json, os, pathlib, sys
d = pathlib.Path(os.environ["BOX_DIR"]); a = sys.argv[1:]
with open(d / "calls", "a") as f: f.write(json.dumps(a) + "\\n")
if (d / "docker-down").exists(): sys.exit(1)
rows = json.loads((d / "containers").read_text())
if a[0] == "ps": print("\\n".join(r["Id"] for r in rows))
elif a[0] == "inspect":
    print(json.dumps([r for r in rows if r["Id"] in a[1:] and r["Id"] != "gone"])); sys.exit("gone" in a)
elif a[0] == "logs":
    if (d / f"{a[-1]}.fails").exists(): sys.exit(1)
    sys.stdout.buffer.write((d / f"{a[-1]}.out").read_bytes()); sys.stderr.buffer.write((d / f"{a[-1]}.err").read_bytes())
else: sys.exit(9)
"""


def container(cid, project, service="app", state="running", health=None, restarts=0, code=0, env=(), name=None):
    return {"Id": cid, "Name": "/" + (name or f"{project}-{service}-1"), "RestartCount": restarts,
            "State": {"Status": state, "ExitCode": code, "StartedAt": "2026-12-31T10:00:00Z", **({"Health": {"Status": health}} if health else {})},
            "Config": {"Image": f"example/{service}:1", "Env": list(env), "Labels": {"com.docker.compose.project": project, "com.docker.compose.service": service}}}


class BoxCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        (self.dir / "bin").mkdir()
        (self.dir / "bin/docker").write_text(FAKE_DOCKER)
        (self.dir / "bin/docker").chmod(0o755)
        env = mock.patch.dict(os.environ, {"BOX_DIR": str(self.dir), "DOCKER_HOST": "unix:///nowhere", "PATH": f"{self.dir}/bin:{os.environ['PATH']}"})
        env.start()
        self.addCleanup(env.stop)
        self.containers([])
        self.answer = {}
        case = self

        class Api(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                raw = json.dumps(case.answer).encode()
                self.send_response(200 if self.path == "/api/updates" and case.answer else 503)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, *args):
                pass
        api = ThreadingHTTPServer(("127.0.0.1", 0), Api)
        threading.Thread(target=api.serve_forever, daemon=True).start()
        self.addCleanup(api.server_close)
        self.addCleanup(api.shutdown)
        self.box = bs.BoxStatus(ar.docker_cmd, home=self.dir, port=api.server_port)

    def containers(self, rows, **logs):
        (self.dir / "containers").write_text(json.dumps(rows))
        for r in rows:
            (self.dir / f"{r['Id']}.out").write_bytes(logs.get(r["Id"], "").encode())
            (self.dir / f"{r['Id']}.err").write_text(logs.get(r["Id"] + "_err", ""))

    def put(self, name, doc):
        (self.dir / name).write_text(doc if isinstance(doc, str) else json.dumps(doc))

    def installed(self, *rows):
        self.put("apps.json", {"apps": [{"name": r["id"].title(), "version": "1.2.3", "status": "running", "urn": f"{r['id']}:wizardapps", **r} for r in rows]})

    def refuses(self, code, action, payload):
        with self.assertRaises(bs.BoxError) as caught:
            self.box.handle(action, payload)
        self.assertEqual(caught.exception.code, code)


class StatusTest(BoxCase):
    def test_what_runs_here_and_the_hosts_own_numbers(self):
        self.answer = {"installed": "0.1.900", "latest": "0.1.901", "channel": "stable", "update_available": True}
        out = self.box.handle("status", {})
        self.assertEqual(out["wizardos"], {"installed": "0.1.900", "channel": "stable", "latest_available": "0.1.901", "update_available": True, "installed_by_hand": False})
        self.assertEqual((out["update"]["state"], out["update"]["last_failure"]), ("idle", None))
        box = out["box"]
        self.assertGreater(box["uptime_seconds"], 0)
        self.assertEqual(len(box["load"]), 3)
        self.assertGreater(box["memory"]["total_gb"], 0)
        self.assertGreater(box["disk"]["total_gb"], box["disk"]["free_gb"])

    def test_each_update_state(self):
        cases = [
            ({"installing": True}, {"state": "running", "step": "pulling images"}, "installing"),
            ({"installing": True}, {"state": "needs_owner", "step": "tailscale"}, "waiting for the owner"),
            ({"when_idle": {"target": "0.1.901"}}, {"state": "done"}, "queued"),
            ({"host_pending": {"target": "0.1.901"}}, {"state": "done"}, "queued"),
            ({"failed": True, "failure_reason": "image not found"}, {"state": "failed"}, "failed"),
            ({"interrupted": True}, {"state": "interrupted", "message": "the box restarted"}, "interrupted"),
            ({"installing": False}, {"state": "done"}, "idle"),
        ]
        for answer, run, state in cases:
            with self.subTest(state=state, answer=answer):
                self.answer = answer
                self.put("install-status.json", run)
                self.assertEqual(self.box.handle("status", {})["update"]["state"], state)

    def test_what_the_update_waits_for_has_no_chat_titles(self):
        self.answer = {"waiting_for": [{"kind": "agent", "name": "Divorce papers"}, {"kind": "agent", "name": "x"}, {"kind": "task", "name": "y"}]}
        out = self.box.handle("status", {})
        self.assertEqual(out["update"]["waiting_for"], ["agent", "task"])
        self.assertNotIn("Divorce", json.dumps(out))

    def test_a_failure_says_why_without_its_secret(self):
        self.answer = {"failed": True, "failure_reason": f"pull failed: token={RANDOM}"}
        self.assertEqual(self.box.handle("status", {})["update"]["last_failure"], "pull failed: token=[redacted]")

    def test_the_files_answer_while_the_app_manager_is_down(self):
        self.put("release.json", {"status": "pinned", "release": "0.1.900"})
        self.put("updates.json", {"channel": "stable"})
        self.put("install-status.json", {"state": "running", "step": "app manager"})
        out = self.box.handle("status", {})
        self.assertEqual((out["wizardos"]["installed"], out["wizardos"]["channel"], out["wizardos"]["latest_available"]), ("0.1.900", "stable", None))
        self.assertEqual((out["update"]["state"], out["update"]["step"], out["app_manager_answers"]), ("installing", "app manager", False))


class AppsTest(BoxCase):
    def test_version_health_and_restarts(self):
        self.installed({"id": "notes"}, {"id": "mail"}, {"id": "maps", "status": "stopped"}, {"id": "money", "privacy": "private", "provides": ["budget"]}, {"id": "gone"}, {"id": "loop"})
        self.containers([
            container("a", "notes_wizardapps", health="healthy", restarts=2), container("b", "notes_wizardapps", "db", restarts=1),
            container("j", "notes_wizardapps", "setup", state="exited"),
            container("c", "mail_wizardapps", health="unhealthy"), container("d", "maps_wizardapps", state="exited", code=137),
            container("e", "money_wizardapps"), container("f", "loop_wizardapps", state="restarting", restarts=40, code=1), container("z", "stranger_x")])
        apps = {a["id"]: a for a in self.box.handle("apps", {})["apps"]}
        self.assertEqual({k: (a["version"], a["health"], a["restart_count"]) for k, a in apps.items()}, {
            "notes": ("1.2.3", "healthy", 3), "mail": ("1.2.3", "unhealthy", 0), "maps": ("1.2.3", "stopped", 0),
            "money": ("1.2.3", "running", 0), "gone": ("1.2.3", "not running", 0), "loop": ("1.2.3", "restarting", 40)})
        self.assertEqual(apps["money"]["who"], {"agent": False, "privacy": "private", "provides": ["budget"], "grantable": False})
        self.assertEqual(apps["notes"]["who"]["privacy"], None)

    def test_a_container_secret_never_shows(self):
        self.installed({"id": "notes"})
        self.containers([container("a", "notes_wizardapps", env=[f"API_KEY={RANDOM}"])])
        self.assertNotIn(RANDOM, json.dumps(self.box.handle("apps", {})))

    def test_an_app_replaced_while_it_looks(self):
        self.installed({"id": "notes"})
        self.containers([container("a", "notes_wizardapps"), container("gone", "mail_wizardapps")])
        self.assertEqual(self.box.handle("apps", {})["apps"][0]["health"], "running")

    def test_docker_down(self):
        (self.dir / "docker-down").touch()
        self.installed({"id": "notes"})
        self.refuses("docker_unavailable", "apps", {})


class LogsTest(BoxCase):
    def test_the_fixed_list(self):
        self.installed({"id": "notes"}, {"id": "agent-oscar"}, {"id": "helper", "type": "agent"}, {"id": "hermes-agent", "type": "agent"}, {"id": "svc", "provides": ["agent-service"]}, {"id": "../etc"})
        self.assertEqual({r["name"]: r["kind"] for r in self.box.handle("logs", {})["logs"]},
                         {"wizardos-update": "update", "hermes-restart": "update", "app-manager": "core", "notes": "app", "hermes-agent": "core", "svc": "core"})

    def test_nothing_outside_the_list_reaches_docker_or_a_file(self):
        self.installed({"id": "notes"}, {"id": "agent-oscar"})
        for name in ("../../etc/passwd", "install.log", "notes; id", "--help", "a", "agent-oscar", "", "stranger"):
            self.refuses("log_not_found", "logs", {"log": name})
        for bad in ({"log": "notes", "lines": 0}, {"log": "notes", "lines": 501}, {"log": "notes", "lines": True}, {"log": "notes", "lines": "5"},
                    {"log": ["notes"]}, {"log": "notes", "follow": True}, None, []):
            self.refuses("invalid_payload", "logs", bad)
        for action in ("exec", "restart", "", "status/../logs", "_docker", "handle"):
            self.refuses("invalid_payload", action, {})
        self.assertFalse((self.dir / "calls").exists())

    def test_only_reading_docker_commands_ever_run(self):
        self.installed({"id": "notes"})
        self.containers([container("a", "notes_wizardapps")], a="2026-12-31T10:00:00.1Z hi\n")
        for action, payload in (("status", {}), ("apps", {}), ("logs", {}), ("logs", {"log": "notes"})):
            self.box.handle(action, payload)
        self.assertEqual({json.loads(c)[0] for c in (self.dir / "calls").read_text().splitlines()}, {"ps", "inspect", "logs"})

    def test_last_lines_of_all_containers_in_time_order(self):
        self.installed({"id": "notes"})
        self.containers([container("a", "notes_wizardapps", "web"), container("b", "notes_wizardapps", "db")],
                        a="2026-12-31T10:00:01.1Z one\n2026-12-31T10:00:03.1Z \x1b[31mthree\x1b[0m\n", a_err="2026-12-31T10:00:04.1Z four\n",
                        b="2026-12-31T10:00:02.1Z two\n")
        self.assertEqual(self.box.handle("logs", {"log": "notes", "lines": 3})["lines"],
                         ["2026-12-31T10:00:02Z db: two", "2026-12-31T10:00:03Z web: three", "2026-12-31T10:00:04Z web: four"])

    def test_a_progress_bar_stays_one_whole_line(self):
        self.installed({"id": "notes"})
        self.containers([container("a", "notes_wizardapps")],
                        a=f"2026-12-31T10:00:01Z pull 10%\rpull 99%\rtoken={RANDOM}\rdone\r\n2026-12-31T10:00:02Z next\n")
        self.assertEqual(self.box.handle("logs", {"log": "notes"})["lines"],
                         ["2026-12-31T10:00:01Z pull 10% pull 99% token=[redacted] done", "2026-12-31T10:00:02Z next"])

    def test_one_container_without_a_log_does_not_hide_the_others(self):
        self.installed({"id": "notes"})
        self.containers([container("a", "notes_wizardapps", "web"), container("b", "notes_wizardapps", "db")], a="2026-12-31T10:00:01Z one\n")
        self.put("b.fails", "")
        out = self.box.handle("logs", {"log": "notes"})
        self.assertEqual((out["lines"], out["not_read"]), (["2026-12-31T10:00:01Z web: one"], ["db"]))
        self.put("a.fails", "")
        self.refuses("docker_unavailable", "logs", {"log": "notes"})

    def test_an_apps_own_secret_goes_wherever_it_stands(self):
        plain = "correct-horse-battery"
        self.installed({"id": "notes"})
        self.put("api-token", RANDOM + "\n")
        self.containers([container("a", "notes_wizardapps", env=[f"ADMIN_PASSWORD={plain}", "TZ=Europe/Lisbon"])],
                        a=f"2026-12-31T10:00:01Z signing in with {plain} in Europe/Lisbon\n2026-12-31T10:00:02Z <{RANDOM}>\n")
        self.assertEqual(self.box.handle("logs", {"log": "notes"})["lines"],
                         ["2026-12-31T10:00:01Z signing in with [redacted] in Europe/Lisbon", "2026-12-31T10:00:02Z <[redacted]>"])

    def test_update_log_tail_and_its_sign_in_link(self):
        self.put("install.log", "\n".join(f"line {n}" for n in range(200_000)) + "\nopen https://login.tailscale.com/a/1b2c3d4e\ndone")
        out = self.box.handle("logs", {"log": "wizardos-update", "lines": 3})
        self.assertEqual(out["lines"], ["line 199999", "open https://login.tailscale.com/[redacted]", "done"])
        self.refuses("log_empty", "logs", {"log": "hermes-restart"})
        (self.dir / "hermes-restart.log").symlink_to("/etc/passwd")
        self.refuses("log_unreadable", "logs", {"log": "hermes-restart"})

    def test_a_huge_log_keeps_its_newest_lines(self):
        self.put("install.log", "\n".join(f"{n} " + "word " * 1000 for n in range(90)))
        out = self.box.handle("logs", {"log": "wizardos-update", "lines": 90})
        self.assertTrue(out["lines"][-1].startswith("89 word") and out["lines"][-1].endswith("[cut]"))
        self.assertEqual(len(out["lines"]) + out["left_out"], 90)
        self.assertLessEqual(len("\n".join(out["lines"])), bs.MAX_TEXT)


class RedactTest(unittest.TestCase):
    def test_secrets_go(self):
        secret = "hunter2hunter"
        for line in (f"password={secret}", f'{{"api_key": "{secret}"}}', f'"{{\\"token\\":\\"{secret}\\"}}"', f"DB_PASSWORD: '{secret} two words'",
                     f'"secret":"a\\"{secret}"', f"Authorization: Basic {secret}", f"cookie: a=b; sid={secret}", f"GET /cb?code={secret}&x=1", f"postgres://app:{secret}@db/x",
                     f"run --auth-token {secret}", f"your password is {secret}", f"Password {secret}", f"SMTP_PASS={secret}", f"pass: {secret}", f'"pass":"{secret}"', f"DBPASS={secret}", f"SMTP_PW={secret}",
                     f"APP_SECRET_BASE={secret}", f"ENCRYPTION_KEY_V1={secret}", f"seed phrase: {secret} apple tree", "sk-" + secret, "ghp_" + secret, f"12345678:{secret}{secret}{secret}",
                     "eyJhbGciOiJ" + f".{secret}.{secret}", f"Bearer {secret}", RANDOM.replace("q7Zk", secret)):
            with self.subTest(line=line):
                self.assertNotIn(secret, redact(line))
        self.assertNotIn("482913", redact("Your login code: 482913"))
        self.assertNotIn("ABCD", redact("pairing code: ABCD-EFGH"))
        self.assertEqual(secret_values({"SMTP_PASS": secret, "APP_SECRET_BASE": secret + "2", "BYPASS": "nothing-here", "KEY_FILE": "/run/x", "TZ": "Europe/Lisbon"}), [secret, secret + "2"])
        self.assertEqual(redact(f"x {RANDOM} y"), "x [redacted] y")

    def test_a_private_key_over_lines_keeps_the_line_count(self):
        text = "a\n-----BEGIN " + "RSA PRIVATE KEY-----\nMIIE\nabcd\n-----END " + "RSA PRIVATE KEY-----\nb"
        two = "first-half-of-it\nsecond-half-of-it"
        self.assertEqual(redact(f"a\n{two}\nb", secret_values({"SIGNING_KEY": two})).count("\n"), 3)
        self.assertEqual(redact("only second-half-of-it", secret_values({"SIGNING_KEY": two})), "only [redacted]")
        self.assertEqual(redact(text), "a\n[redacted]\n\n\n\nb")
        self.assertEqual(redact("password:\nnext\nBearer\nsomething").count("\n"), 3)

    def test_ordinary_lines_stay(self):
        for line in ("2026-12-31T10:00:00Z GET /api/notes/42 200 13ms", "installed WizardOS 0.1.900 on stable", "tokens used: 5321, monkey: 3, bypass: on, passed: 12", "exit code 137, close code 1006",
                     "ghcr.io/humanitylabs-org/wizard-agent-service:main pulled", "at /app/node_modules/express/lib/router/index.js:284:15",
                     "session 3f2b8c1e-1111-4222-8333-444455556666 closed", 'duplicate key value violates unique constraint "notes_pkey"'):
            self.assertEqual(redact(line), line)
        self.assertEqual(redact("commit 9f8e7d6c5b4a39281706f5e4d3c2b1a098765432"), "commit 9f8e7d6…")

    def test_a_very_long_line_is_quick(self):
        import time
        start = time.monotonic()
        for unit in ("a", "a.", "token", "http://", "\\", '"'):
            redact(unit * (500_000 // len(unit)))
        self.assertLess(time.monotonic() - start, 20)


class HttpTest(BoxCase):
    def test_the_helper_asks_for_its_token_and_answers_codes(self):
        handler = ar.make_handler("t" * 32, mock.Mock(), object())
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def post(path, body, token="t" * 32):
            request = urllib.request.Request(f"http://127.0.0.1:{server.server_port}{path}", json.dumps(body).encode(), {"Authorization": f"Bearer {token}"})
            try:
                with urllib.request.urlopen(request) as r:
                    return r.status, json.loads(r.read())
            except urllib.error.HTTPError as e:
                return e.code, json.loads(e.read())
        self.assertEqual(post("/box/logs", {}, "x" * 32)[0], 401)
        self.assertEqual(post("/box/exec", {"command": "id"}), (400, {"error": "invalid_payload"}))
        self.assertEqual(post("/box/logs", {"log": "nope"}), (404, {"error": "log_not_found"}))
        self.assertEqual(post("/usb-phone/shell", {}), (400, {"error": "invalid_payload"}))


if __name__ == "__main__":
    unittest.main()
