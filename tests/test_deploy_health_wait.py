#!/usr/bin/env python3
"""Deploy health wait (issue 783): a slow cold start goes live, a crash still rolls back fast.

The deploy helper used to wait a fixed 30 s for /wizard/health, so a box whose Service needs 24-50 s to start
rolled back good releases. Runs on a fake clock with stand-in systemctl and health answers; no network."""
import importlib.util
import os
import subprocess
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('service_deploy_health', ROOT / 'ops/wizard-agent-service-deploy.py')
assert spec is not None and spec.loader is not None
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


class FakeBox:
    """A Service that starts listening `listen_at` s after the restart; optional crash or failed unit."""

    def __init__(self, listen_at=None, restart_at=None, failed_at=None):
        self.now = 1000.0
        self.start = self.now
        self.listen_at, self.restart_at, self.failed_at = listen_at, restart_at, failed_at

    def elapsed(self):
        return self.now - self.start

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds

    def state(self):
        return 'failed' if self.failed_at is not None and self.elapsed() >= self.failed_at else 'active'

    def restarts(self):
        return '1' if self.restart_at is not None and self.elapsed() >= self.restart_at else '0'

    def run(self, *args, **_):
        if 'is-active' in args:
            if self.state() != 'active':
                raise RuntimeError(f'systemctl is-active: {self.state()}')
            return 'active'
        if 'NRestarts' in args:
            return self.restarts()
        return ''

    def subprocess_run(self, args, **_):
        out = self.state() if 'is-active' in args else self.restarts() if 'NRestarts' in args else ''
        return subprocess.CompletedProcess(args, 0 if out != 'failed' else 3, stdout=out + '\n', stderr='')

    def urlopen(self, url, timeout=None):
        assert url.endswith('/wizard/health'), url
        if self.listen_at is None or self.elapsed() < self.listen_at:
            raise urllib.error.URLError(ConnectionRefusedError(111, 'Connection refused'))
        return Answer()


class Answer:
    status = 200

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


class HealthWaitTests(unittest.TestCase):
    def box(self, **kw):
        box = FakeBox(**kw)
        for p in (patch.object(deploy.time, 'monotonic', box.monotonic), patch.object(deploy.time, 'sleep', box.sleep),
                  patch.object(deploy, 'run', box.run), patch.object(deploy.subprocess, 'run', box.subprocess_run),
                  patch.object(deploy.urllib.request, 'urlopen', box.urlopen)):
            p.start()
            self.addCleanup(p.stop)
        return box

    def test_a_cold_start_of_48_seconds_goes_live(self):
        # James's box, 1 Dec 2026: create_ms 48241, so the Service listened after about 50 s.
        box = self.box(listen_at=50)
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop('WIZARD_DEPLOY_HEALTH_TIMEOUT', None)
            waited = deploy.healthy()
        self.assertGreaterEqual(box.elapsed(), 50)
        self.assertAlmostEqual(waited, 50, delta=1)

    def test_the_wait_is_configurable(self):
        self.box(listen_at=50)
        with patch.dict(os.environ, {'WIZARD_DEPLOY_HEALTH_TIMEOUT': '20'}):
            with self.assertRaisesRegex(RuntimeError, r'not healthy after 20 s: .*Connection refused'):
                deploy.healthy()

    def test_default_and_bad_values(self):
        for raw, want in (('', 150.0), ('abc', 150.0), ('0', 150.0), ('-5', 150.0), ('240', 240.0)):
            with patch.dict(os.environ, {'WIZARD_DEPLOY_HEALTH_TIMEOUT': raw}):
                self.assertEqual(deploy.health_timeout(), want, raw)

    def test_a_service_that_never_answers_still_rolls_back(self):
        box = self.box(listen_at=None)
        with patch.dict(os.environ, {'WIZARD_DEPLOY_HEALTH_TIMEOUT': '150'}):
            with self.assertRaisesRegex(RuntimeError, 'not healthy after 150 s'):
                deploy.healthy()
        self.assertLess(box.elapsed(), 152)

    def test_a_crashing_release_is_not_waited_on(self):
        box = self.box(listen_at=None, restart_at=4)
        with self.assertRaisesRegex(RuntimeError, 'crashed and was restarted'):
            deploy.healthy()
        self.assertLess(box.elapsed(), 6)

    def test_a_failed_unit_is_not_waited_on(self):
        box = self.box(listen_at=None, failed_at=2)
        with self.assertRaisesRegex(RuntimeError, 'failed while starting'):
            deploy.healthy()
        self.assertLess(box.elapsed(), 4)


if __name__ == '__main__':
    unittest.main()
