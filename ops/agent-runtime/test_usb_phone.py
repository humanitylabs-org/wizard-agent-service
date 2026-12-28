"""The USB phone (wizard-os#1916) against a stand-in adb. Run: python3 ops/agent-runtime/test_usb_phone.py"""
import json
import os
import shlex
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import agent_runtime as ar  # noqa: E402
import usb_phone as up  # noqa: E402

SCREEN = """<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
<node text="" resource-id="" class="android.widget.FrameLayout" package="com.shop" content-desc="" clickable="false" bounds="[0,0][1080,2280]">
<node text="Is this &amp; still available?" resource-id="com.shop:id/msg" class="android.widget.TextView" package="com.shop" content-desc="" clickable="false" bounds="[10,100][510,200]"/>
<node text="" resource-id="com.shop:id/send" class="android.widget.Button" package="com.shop" content-desc="Send" clickable="true" bounds="[900,2000][1000,2100]"/>
<node text="hunter2" resource-id="com.shop:id/pw" class="android.widget.EditText" package="com.shop" content-desc="" clickable="true" password="true" bounds="[0,300][100,400]"/>
<node text="gone" class="android.widget.TextView" package="com.shop" content-desc="" bounds="[0,0][0,0]"/></node></hierarchy>"""

# Records every call; answers from $PHONE_DIR. A test sets the device list and the screen there.
FAKE_ADB = """#!/usr/bin/env python3
import json, os, pathlib, sys
d = pathlib.Path(os.environ["PHONE_DIR"]); a = sys.argv[1:]
cmd = sys.stdin.read().rstrip("\\n") if a[-2:] == ["shell", "sh"] else ""
with open(d / "calls", "a") as f: f.write(json.dumps([*a, cmd]) + "\\n")
if a[0] == "devices": print("List of devices attached"); print((d / "devices").read_text()); sys.exit()
if "uiautomator" in cmd: print((d / "screen").read_text())
elif "resolve-activity" in cmd: print("priority=0\\ncom.shop/.Main" if " com.shop " in cmd else "No activity found")
elif cmd.startswith("dumpsys power"): print("  mWakefulness=Awake\\n  level: 81")
elif cmd == "dumpsys window": print("  mCurrentFocus=Window{a1 u0 com.shop/com.shop.Main}")
elif cmd == "wm size": print("Physical size: 1080x2280\\nOverride size: 720x1520")
elif "getprop" in cmd: print("13")
elif "pm list" in cmd: print("package:com.shop\\npackage:com.bank")
"""
READY = "R58M123 device usb:1-2 product:a model:SM_G981B device:x transport_id:1"


class PhoneCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        adb = self.dir / ".local/bin/adb"
        adb.parent.mkdir(parents=True)
        adb.write_text(FAKE_ADB)
        adb.chmod(0o755)
        env = mock.patch.dict(os.environ, {"PHONE_DIR": str(self.dir), "ADB_SERVER_SOCKET": "tcp:127.0.0.1:1",
                                           "PATH": f"{adb.parent}:{os.environ['PATH']}"})
        env.start()
        self.addCleanup(env.stop)
        self.devices(READY)
        (self.dir / "screen").write_text(SCREEN)
        self.phone = up.UsbPhone(self.dir)

    def devices(self, text):
        (self.dir / "devices").write_text(text)

    def sent(self):
        """The commands that reached the phone's shell, in order."""
        calls = [json.loads(line) for line in (self.dir / "calls").read_text().splitlines()]
        return [c[-1] for c in calls if "shell" in c]

    def refused(self, code, action, payload):
        with self.assertRaises(up.PhoneError) as caught:
            self.phone.handle(action, payload)
        self.assertEqual(caught.exception.code, code)


class PhoneTest(PhoneCase):
    def test_state_reads_the_phone(self):
        row = self.phone.handle("state", {"apps": True})["phones"][0]
        self.assertEqual({k: row[k] for k in ("serial", "state", "model", "battery", "screen_on", "locked", "app", "width", "height", "apps")},
                         {"serial": "R58M123", "state": "ready", "model": "SM G981B", "battery": 81, "screen_on": True, "locked": False,
                          "app": "com.shop", "width": 720, "height": 1520, "apps": ["com.bank", "com.shop"]})

    def test_a_phone_that_is_not_usable_says_why(self):
        for line, code in (("", "no_phone"), ("R5 unauthorized usb:1-2", "phone_unauthorized"), ("R5 offline usb:1-2", "phone_offline"),
                           ("R5 no permissions (missing udev rules?); see [http://x] usb:1-2", "phone_no_permission"),
                           ("R5 recovery usb:1-2", "phone_not_ready"), (READY + "\nR6 device usb:1-3", "several_phones")):
            self.devices(line)
            self.refused(code, "screen", {})
        self.phone.handle("input", {"action": "tap", "x": 1, "y": 2, "phone": "R6"})

    def test_screen_lists_text_and_centres_without_passwords(self):
        got = self.phone.handle("screen", {})
        self.assertEqual(got["app"], "com.shop")
        self.assertEqual(got["elements"], [
            {"text": "Is this & still available?", "id": "msg", "x": 260, "y": 150},
            {"label": "Send", "id": "send", "x": 950, "y": 2050, "can": ["tap"]},
            {"id": "pw", "x": 50, "y": 350, "can": ["tap", "type", "password"]}])
        (self.dir / "screen").write_text("")
        self.refused("screen_moving", "screen", {})

    def test_input_sends_fixed_commands_and_quotes_text(self):
        self.phone.handle("input", {"action": "swipe", "x": 1, "y": 2, "to_x": 3, "to_y": 4})
        self.phone.handle("input", {"action": "key", "key": "back"})
        self.phone.handle("input", {"action": "type", "text": "it's 5%sure; $(reboot) `x`"})
        self.assertEqual(self.sent(), ["input swipe 1 2 3 4 300", "input keyevent 4",
                                       "input text 'it'\"'\"'s%s5%' && input text 'sure;%s$(reboot)%s`x`'"])

    def test_long_text_goes_in_short_parts_and_loses_nothing(self):
        text = "Yes, 100%sure it is still here. " * 30
        self.phone.handle("input", {"action": "type", "text": text})
        parts = [shlex.split(command)[2] for command in self.sent()[0].split(" && ")]
        self.assertLessEqual(max(len(p.replace("%s", " ")) for p in parts), 41)
        self.assertEqual("".join(p.replace("%s", " ") for p in parts), text)   # what Android types for each part

    def test_bad_input_never_reaches_the_phone(self):
        for payload in ({"action": "tap", "x": "1; reboot", "y": 1}, {"action": "tap", "x": True, "y": 1}, {"action": "tap", "x": 1},
                        {"action": "key", "key": "power"}, {"action": "shell", "text": "id"}, {"action": "type", "text": ""},
                        {"action": "tap", "x": 1, "y": 1, "phone": "a b"}):
            self.refused("invalid_payload", "input", payload)
        self.refused("text_not_typeable", "input", {"action": "type", "text": "mañana"})
        self.refused("text_not_typeable", "input", {"action": "type", "text": "a\nb"})
        self.refused("invalid_payload", "open", {"app": "com.shop; reboot"})
        self.refused("invalid_payload", "shell", {})
        self.refused("invalid_payload", "state", None)
        self.assertFalse((self.dir / "calls").exists())

    def test_open_starts_only_an_app_that_is_there(self):
        self.phone.handle("open", {"app": "com.shop"})
        self.assertEqual(self.sent()[-1], "am start -n com.shop/.Main")
        self.refused("app_not_found", "open", {"app": "com.missing"})


class JobTest(PhoneCase):
    def write(self, jobs, mode=0o600):
        self.phone.jobs_file.parent.mkdir(parents=True, exist_ok=True)
        self.phone.jobs_file.parent.chmod(0o700)
        self.phone.jobs_file.write_text(json.dumps({"jobs": jobs}))
        self.phone.jobs_file.chmod(mode)

    def test_a_job_runs_the_owners_command_and_reports(self):
        self.assertEqual(self.phone.handle("job", {"action": "list"}), {"jobs": []})
        self.write({"scan": {"about": "Daily scan", "run": [sys.executable, "-c", "print('12 found'); raise SystemExit(3)"]}})
        self.assertEqual(self.phone.run_job("scan"), 3)
        got = self.phone.handle("job", {"action": "status", "job": "scan"})
        self.assertEqual((got["status"], got["exit"], got["output"], got["about"]), ("failed", 3, "12 found\n", "Daily scan"))

    def test_start_makes_one_unit_of_its_own(self):
        self.write({"scan": {"run": ["/bin/true"], "timeout_minutes": 5}})
        ran, active = [], [""]

        def run(argv, timeout=30):
            ran.append(argv)
            return mock.Mock(returncode=0, stdout=active[0])
        with mock.patch.object(self.phone, "_run", run):
            self.assertEqual(self.phone.handle("job", {"action": "start", "job": "scan"}), {"job": "scan", "status": "running"})
            self.assertEqual(ran[-1][0], "systemd-run")
            self.assertIn("--unit=wizard-phone-job-scan", ran[-1])
            self.assertIn("RuntimeMaxSec=300", ran[-1])
            self.assertEqual(ran[-1][-2:], ["run-job", "scan"])
            active[0] = "active"
            self.refused("job_running", "job", {"action": "start", "job": "scan"})

    def test_only_a_safe_and_valid_jobs_file_is_used(self):
        self.write({"scan": {"run": ["/bin/true"]}}, 0o666)
        self.refused("jobs_file_unsafe", "job", {"action": "list"})
        for job in ({"run": "/bin/true"}, {"run": ["true"]}, {"run": []}, {"run": ["/bin/true"], "timeout_minutes": 0}, {}):
            self.write({"scan": job})
            self.refused("jobs_file_invalid", "job", {"action": "start", "job": "scan"})
        self.write({"scan": {"run": ["/bin/true"]}})
        self.refused("job_not_found", "job", {"action": "start", "job": "other"})


class RouteTest(PhoneCase):
    def test_the_helper_serves_it_behind_its_token(self):
        with mock.patch.object(ar, "UsbPhone", lambda: self.phone):
            handler = ar.make_handler("t" * 32, None, None)
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def post(action, body, token="t" * 32):
            request = urllib.request.Request(f"http://127.0.0.1:{server.server_port}/usb-phone/{action}", json.dumps(body).encode(),
                                             {"Authorization": f"Bearer {token}"})
            try:
                with urllib.request.urlopen(request) as answer:
                    return answer.status, json.load(answer)
            except urllib.error.HTTPError as error:
                return error.code, json.load(error)
        self.assertEqual(post("state", {}, "wrong")[0], 401)
        self.assertEqual(post("state", {})[1]["phones"][0]["serial"], "R58M123")
        self.assertEqual(post("input", {"action": "tap"}), (400, {"error": "invalid_payload"}))
        self.assertEqual(post("job", {"action": "start", "job": "x"}), (404, {"error": "job_not_found"}))


if __name__ == "__main__":
    unittest.main()
