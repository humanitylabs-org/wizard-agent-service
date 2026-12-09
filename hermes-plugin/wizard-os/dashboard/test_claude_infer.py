"""POST /infer/claude (wizard-app-store#104): offline, Hermes modules and the Anthropic stream are fakes.

Run through test_plugin_api.py (CI runs only that file), or alone: python3 -I test_claude_infer.py -v
"""
import json
import socket
import sys
import types
import unittest
from contextlib import ExitStack
from pathlib import Path
from urllib.parse import urlsplit
from unittest.mock import Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent))
import os
os.environ.setdefault('WIZARD_CLAUDE_COOLDOWN_RECOVERY', '0')
import plugin_api as api

PREFIX = "/api/plugins/wizard-os"
TOKEN = "sk-ant-oat01-FAKE_POOL_ONLY"
BODY = {"model": "claude-haiku-4-5", "system": "Explain briefly.", "max_tokens": 300, "stream": True,
        "messages": [{"role": "user", "content": "What is a sigil?"}]}


def final(text="A sign.", stop="end_turn", **overrides):
    message = {"model": "claude-haiku-4-5-20251001", "stop_reason": stop, "content": [{"type": "text", "text": text}],
               "usage": {"input_tokens": 9, "output_tokens": 4}}
    message.update(overrides)
    return message


def text_events(*parts):
    return ([{"type": "message_start"}, {"type": "content_block_start", "content_block": {"type": "text"}}]
            + [{"type": "content_block_delta", "delta": {"type": "text_delta", "text": p}} for p in parts]
            + [{"type": "content_block_stop"}, {"type": "message_stop"}])


class FakeManager:
    def __init__(self, events, message):
        self.events, self.message, self.exited = events, message, False

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.exited = True

    def __iter__(self):
        return iter(self.events)

    def get_final_message(self):
        return self.message


class Row(types.SimpleNamespace):
    pass


class ClaudeInferTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.object(socket.socket, "connect", side_effect=AssertionError("network forbidden")))
        self.row = Row(id="a1", last_status=None, runtime_api_key=TOKEN, runtime_base_url=None)
        self.pool = Mock()
        self.pool.entries.return_value = [self.row]
        self.pool.select.return_value = self.row
        self.load = Mock(return_value=self.pool)
        self.manager = FakeManager(text_events("A ", "sign."), final())
        self.client = Mock()
        self.client.messages.stream.return_value = self.manager
        self.build_client = Mock(return_value=self.client)
        self.build_kwargs = Mock(side_effect=lambda **kw: {"model": kw["model"], "messages": kw["messages"],
                                                           "max_tokens": kw["max_tokens"], "oauth": kw["is_oauth"]})
        self.stack.enter_context(patch.dict(sys.modules, {
            "agent": types.ModuleType("agent"),
            "agent.credential_pool": types.SimpleNamespace(load_pool=self.load),
            "agent.anthropic_credentials": types.SimpleNamespace(
                _is_oauth_token=lambda t: t.startswith("sk-ant-oat"),
                is_native_anthropic_host=lambda url: not url or urlsplit(url).hostname == "api.anthropic.com"),
            "agent.anthropic_adapter": types.SimpleNamespace(build_anthropic_client=self.build_client,
                                                             build_anthropic_kwargs=self.build_kwargs)}))
        app = FastAPI()
        app.include_router(api.router, prefix=PREFIX)
        self.http = self.stack.enter_context(TestClient(app))

    def tearDown(self):
        self.assertEqual(api._ACTIVE, 0)
        self.assertFalse(api._PRIVATE.get())

    def post(self, **changes):
        return self.http.post(PREFIX + "/infer/claude", json={**BODY, **changes})

    @staticmethod
    def frames(text):
        out = []
        for block in text.strip().split("\n\n"):
            lines = block.splitlines()
            kind = next(v[7:] for v in lines if v.startswith("event: "))
            out.append((kind, json.loads(next(v[6:] for v in lines if v.startswith("data: ")))))
        return out

    def test_streams_with_the_agents_pool_selection(self):
        response = self.post()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-type"].split(";")[0], "text/event-stream")
        self.assertEqual(self.frames(response.text), [
            ("delta", {"text": "A "}), ("delta", {"text": "sign."}),
            ("done", {"ok": True, "model": "claude-haiku-4-5-20251001",
                      "usage": {"input_tokens": 9, "output_tokens": 4, "total_tokens": 13}})])
        self.load.assert_called_once_with("anthropic")
        self.pool.select.assert_called_once_with(model="claude-haiku-4-5")
        self.assertEqual(self.build_client.call_args.args[:2], (TOKEN, None))
        kwargs = self.build_kwargs.call_args.kwargs
        self.assertIs(kwargs["is_oauth"], True)
        self.assertIsNone(kwargs["tools"])
        self.assertEqual(kwargs["messages"], [{"role": "system", "content": "Explain briefly."}] + BODY["messages"])
        self.assertTrue(self.manager.exited)
        self.assertNotIn(TOKEN, response.text)

    def test_one_json_answer_without_stream(self):
        response = self.post(stream=False, system="")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["content"], "A sign.")
        self.assertEqual(self.build_kwargs.call_args.kwargs["messages"], BODY["messages"])

    def test_no_pool_sign_in_is_signed_out(self):
        self.pool.entries.return_value = []
        response = self.post()
        self.assertEqual((response.status_code, response.json()["error"]["code"]), (401, "signed_out"))
        self.build_client.assert_not_called()

    def test_nothing_selectable(self):
        self.pool.select.return_value = None
        self.row.last_status = "exhausted"
        self.assertEqual(self.post().status_code, 429)
        self.row.last_status = "dead"
        response = self.post()
        self.assertEqual((response.status_code, response.json()["error"]["code"]), (401, "expired"))
        self.build_client.assert_not_called()

    def test_never_bills_an_api_key_or_sends_the_token_to_a_relay(self):
        self.row.runtime_api_key = "sk-ant-api03-PAID"
        self.assertEqual(self.post().json()["error"]["code"], "signed_out")
        self.row.runtime_api_key, self.row.runtime_base_url = TOKEN, "https://relay.example"
        self.assertEqual(self.post().status_code, 502)
        self.build_client.assert_not_called()

    def test_only_claude_model_ids(self):
        self.assertEqual(self.post(model="gpt-6-luna").status_code, 400)
        self.assertEqual(self.post(model="claude-../../x").status_code, 400)
        self.load.assert_not_called()

    def test_tool_use_or_cut_off_answer_is_an_error(self):
        self.manager.events = [{"type": "content_block_start", "content_block": {"type": "tool_use"}}]
        response = self.post()  # Before any text: still an HTTP error.
        self.assertEqual((response.status_code, response.json()["error"]["code"]), (502, "provider_error"))
        self.manager.events = text_events("A ")[:3] + [{"type": "content_block_start", "content_block": {"type": "tool_use"}}]
        self.assertEqual(self.frames(self.post().text)[-1], ("error", {"ok": False, "error": {"code": "provider_error"}}))
        self.manager.events, self.manager.message = text_events("A "), final("A ", stop="max_tokens")
        self.assertEqual(self.frames(self.post().text)[-1], ("error", {"ok": False, "error": {"code": "limit"}}))
        self.manager.events, self.manager.message = text_events("A "), final("A sign.")
        self.assertEqual(self.frames(self.post().text)[-1][0], "error")

    def test_a_stream_opened_after_the_deadline_is_closed(self):
        import time as clock
        config = api._config()
        config["limits"] = {**config["limits"], "timeout_seconds": 1}
        self.client.messages.stream.side_effect = lambda **kw: (clock.sleep(1.5), self.manager)[1]
        with patch.object(api, "_config", return_value=config):
            response = self.post()
        self.assertEqual((response.status_code, response.json()["error"]["code"]), (503, "unreachable"))
        for _ in range(40):
            if self.manager.exited:
                break
            clock.sleep(.05)
        self.assertTrue(self.manager.exited)

    def test_upstream_refusal_maps_to_its_code(self):
        class Upstream(Exception):
            status_code = 401
        self.client.messages.stream.side_effect = Upstream()
        response = self.post()
        self.assertEqual((response.status_code, response.json()["error"]["code"]), (401, "expired"))

    def test_chatgpt_route_still_reads_its_own_catalogue(self):
        with patch.object(api, "_resolve_credential", side_effect=AssertionError("must not resolve")):
            self.assertEqual(self.http.post(PREFIX + "/infer/chatgpt", json={**BODY, "stream": False}).status_code, 400)


if __name__ == "__main__":
    unittest.main()
