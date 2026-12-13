"""POST /realtime/chatgpt/calls (wizard-thai#4): offline, the credential resolver and OpenAI are fakes.

Run through test_plugin_api.py (CI runs only that file), or alone: python3 -I test_chatgpt_realtime.py -v
"""
import copy
import io
import json
import logging
import socket
import sys
import unittest
from contextlib import ExitStack
from email.parser import BytesParser
from email.policy import HTTP
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent))
import os
os.environ.setdefault('WIZARD_CLAUDE_COOLDOWN_RECOVERY', '0')
import plugin_api as api

PREFIX = "/api/plugins/wizard-os"
ROUTE = PREFIX + "/realtime/chatgpt/calls"
TOKEN = "FAKE_CODEX_BEARER_" + "ONLY_x9"
OFFER = "v=0\r\no=- 46117 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"
ANSWER = "v=0\r\no=- 99 2 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"
SESSION = {"instructions": "Speak Thai slowly.", "audio": {"output": {"voice": "marin"}}}
BODY = {"model": "gpt-realtime-mini", "sdp": OFFER, "session": SESSION}


def multipart(request):
    head = f"Content-Type: {request.headers['content-type']}\r\n\r\n".encode()
    message = BytesParser(policy=HTTP).parsebytes(head + request.content)
    return {part.get_param("name", header="content-disposition"): part.get_payload(decode=True).decode()
            for part in message.iter_parts()}


class RealtimeCallTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.object(socket.socket, "connect", side_effect=AssertionError("network forbidden")))
        self.resolver = self.stack.enter_context(patch.object(api, "_resolve_credential", return_value=TOKEN))
        self.config = copy.deepcopy(api._config())
        self.stack.enter_context(patch.object(api, "_config", return_value=self.config))
        self.requests = []
        self.reply = lambda request: httpx.Response(
            201, headers={"content-type": "application/sdp", "location": "/v1/realtime/calls/rtc_u1_abc123",
                          "openai-request-id": "req_secret_header"}, text=ANSWER)

        def handle(request):
            self.requests.append(request)
            return self.reply(request)
        self.timeouts = []

        def client(seconds):
            self.timeouts.append(seconds)
            return httpx.AsyncClient(transport=httpx.MockTransport(handle), trust_env=False,
                                     follow_redirects=False, timeout=seconds)
        self.stack.enter_context(patch.object(api, "_realtime_client", side_effect=client))
        # Every log line from any logger during the request, at DEBUG.
        self.log = io.StringIO()
        handler = logging.StreamHandler(self.log)
        root = logging.getLogger()
        old_level = root.level
        root.addHandler(handler)
        root.setLevel(logging.DEBUG)
        for name in ("httpx", "httpcore"):
            logging.getLogger(name).setLevel(logging.DEBUG)
        self.addCleanup(root.removeHandler, handler)
        self.addCleanup(root.setLevel, old_level)
        app = FastAPI()
        app.include_router(api.router, prefix=PREFIX)
        self.client = self.stack.enter_context(TestClient(app))
        self.assertEqual(api._ACTIVE, 0)

    def tearDown(self):
        self.assertEqual(api._ACTIVE, 0)
        self.assertFalse(api._PRIVATE.get())
        self.assertNotIn(TOKEN, self.log.getvalue())

    def post(self, body=None, **kwargs):
        return self.client.post(ROUTE, json=BODY if body is None else body, **kwargs)

    def assertClean(self, response):
        text = response.text + json.dumps(dict(response.headers))
        for secret in (TOKEN, "Bearer", "req_secret_header", "UPSTREAM_SECRET_BODY"):
            self.assertNotIn(secret, text)

    def test_happy_path_returns_only_sdp_and_call_id(self):
        response = self.post()
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"sdp": ANSWER, "call_id": "rtc_u1_abc123"})
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertClean(response)
        self.resolver.assert_called_once_with("gpt-realtime-mini")
        (request,) = self.requests
        self.assertEqual(str(request.url), "https://api.openai.com/v1/realtime/calls")
        self.assertEqual(request.method, "POST")
        self.assertEqual(request.headers["authorization"], "Bearer " + TOKEN)
        self.assertTrue(request.headers["content-type"].startswith("multipart/form-data; boundary="))
        fields = multipart(request)
        self.assertEqual(set(fields), {"sdp", "session"})
        self.assertEqual(fields["sdp"], OFFER)
        self.assertEqual(json.loads(fields["session"]), {**SESSION, "type": "realtime", "model": "gpt-realtime-mini"})
        self.assertLessEqual(self.timeouts[0], self.config["limits"]["timeout_seconds"])

    def test_route_names_model_and_type_over_the_session(self):
        body = {**BODY, "model": "gpt-realtime", "session": {"model": "gpt-6-astra", "type": "transcription"}}
        self.assertEqual(self.post(body).status_code, 200)
        self.assertEqual(json.loads(multipart(self.requests[0])["session"]), {"model": "gpt-realtime", "type": "realtime"})
        self.assertEqual(self.post({"model": "gpt-realtime-2", "sdp": OFFER}).status_code, 200)
        self.assertEqual(json.loads(multipart(self.requests[1])["session"]), {"model": "gpt-realtime-2", "type": "realtime"})

    def test_non_realtime_model_refused_before_any_credential(self):
        for model in ("gpt-6-luna", "gpt-realtime-preview", "", None, ["gpt-realtime"]):
            response = self.post({**BODY, "model": model})
            self.assertEqual(response.status_code, 400, model)
            self.assertEqual(response.json(), {"ok": False, "error": {"code": "provider_error"}})
        self.resolver.assert_not_called()
        self.assertEqual(self.requests, [])

    def test_bad_sdp_or_body_refused(self):
        for body in ({**BODY, "sdp": "o=- 1 2 IN IP4 1.2.3.4\r\n"}, {**BODY, "sdp": ""}, {**BODY, "sdp": 7},
                     {**BODY, "sdp": "v=0\r\n" + "a" * 60000}, {**BODY, "sdp": OFFER + "\0"},
                     {"model": "gpt-realtime"}, {**BODY, "session": "x"}, {**BODY, "session": []},
                     {**BODY, "url": "https://relay.example"}, [BODY]):
            response = self.post(body)
            self.assertEqual(response.status_code, 400, str(body)[:80])
            self.assertEqual(response.json(), {"ok": False, "error": {"code": "provider_error"}})
        self.resolver.assert_not_called()
        self.assertEqual(self.requests, [])

    def test_same_boundary_as_infer(self):
        for headers in ({"x-forwarded-for": ""}, {"tailscale-user-login": "a@b"}, {"cf-connecting-ip": "1.2.3.4"},
                        {"origin": "https://evil.example"}):
            self.assertEqual(self.post(headers=headers).status_code, 403, headers)
        self.assertEqual(self.client.post(ROUTE + "?profile=x", json=BODY).status_code, 400)
        self.assertEqual(self.client.post(ROUTE, content=json.dumps(BODY), headers={"content-type": "text/plain"}).status_code, 415)
        self.config["limits"]["request_bytes"] = 100
        self.assertEqual(self.post().status_code, 413)
        self.assertEqual(self.requests, [])

    def test_upstream_401_is_sanitized(self):
        self.reply = lambda request: httpx.Response(
            401, headers={"www-authenticate": "Bearer " + TOKEN},
            json={"error": {"message": "UPSTREAM_SECRET_BODY " + TOKEN, "code": "invalid_api_key"}})
        response = self.post()
        self.assertEqual(response.status_code, 401)
        self.assertEqual(response.json(), {"ok": False, "error": {"code": "expired"}})
        self.assertClean(response)
        self.assertNotIn("UPSTREAM_SECRET_BODY", self.log.getvalue())

    def test_upstream_errors_map_like_infer(self):
        for status, code, mapped in ((429, "limit", 429), (400, "provider_error", 502), (500, "provider_error", 502),
                                     (302, "provider_error", 502)):
            self.reply = lambda request, s=status: httpx.Response(
                s, headers={"location": "https://evil.example/"}, text="UPSTREAM_SECRET_BODY")
            response = self.post()
            self.assertEqual((response.status_code, response.json()), (mapped, {"ok": False, "error": {"code": code}}))
            self.assertClean(response)

        def down(request):
            raise httpx.ConnectError("UPSTREAM_SECRET_BODY " + TOKEN)
        self.reply = down
        response = self.post()
        self.assertEqual((response.status_code, response.json()["error"]["code"]), (503, "unreachable"))
        self.assertClean(response)

    def test_malformed_upstream_answer_fails_closed(self):
        for headers, text in (({"content-type": "application/json", "location": "/v1/realtime/calls/rtc_1"}, ANSWER),
                              ({"content-type": "application/sdp"}, ANSWER),
                              ({"content-type": "application/sdp", "location": "/v1/realtime/calls/a b"}, ANSWER),
                              ({"content-type": "application/sdp", "location": "/elsewhere/rtc_1"}, ANSWER),
                              ({"content-type": "application/sdp", "location": "/v1/realtime/calls/rtc_1"}, "nope")):
            self.reply = lambda request, h=headers, t=text: httpx.Response(201, headers=h, text=t)
            response = self.post()
            self.assertEqual((response.status_code, response.json()), (502, {"ok": False, "error": {"code": "provider_error"}}))

    def test_credential_failure_never_calls_upstream(self):
        self.resolver.side_effect = api.InferenceError("signed_out", 401)
        response = self.post()
        self.assertEqual((response.status_code, response.json()["error"]["code"]), (401, "signed_out"))
        self.assertEqual(self.requests, [])

    def test_concurrency_slot_shared_with_infer(self):
        with api._ACTIVE_LOCK:
            api._ACTIVE = self.config["limits"]["concurrency"]
        try:
            self.assertEqual(self.post().status_code, 429)
        finally:
            with api._ACTIVE_LOCK:
                api._ACTIVE = 0
        self.resolver.assert_not_called()

    def test_shipped_allowlist(self):
        self.assertEqual(api._realtime_models(api._config()),
                         ["gpt-realtime", "gpt-realtime-1.5", "gpt-realtime-2", "gpt-realtime-mini"])
        self.config.pop("realtime_models")
        self.assertEqual(self.post().status_code, 502)


if __name__ == "__main__":
    unittest.main()
