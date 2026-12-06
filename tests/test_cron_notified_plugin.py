"""A scheduled run's own notify call is noted for the Notifications relay (notifications issue 39)."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / 'hermes-plugin/wizard-os'
spec = importlib.util.spec_from_file_location('wizard_os_cron_notified_test', PLUGIN / '__init__.py',
                                              submodule_search_locations=[str(PLUGIN)])
assert spec is not None and spec.loader is not None
plugin = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = plugin
spec.loader.exec_module(plugin)
notes = plugin._cron_notified

SENT = '{"result": "{\\"sent\\": true, \\"id\\": \\"Ab12\\", \\"topic\\": \\"wizard\\", \\"time\\": 1765000000}"}'


class Context:
    def __init__(self):
        self.hooks = {}

    def register_system_prompt_section(self, *args, **kwargs):
        pass

    def register_tool(self, **kwargs):
        pass

    def register_hook(self, name, callback):
        self.hooks.setdefault(name, []).append(callback)

    def get_config(self, key, default=None):
        return default

    def fire(self, name, **kwargs):
        for callback in self.hooks.get(name, []):
            callback(**kwargs)


class CronNotifiedTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name) / 'hermes'
        (self.home / 'cron').mkdir(parents=True)
        env = patch.dict(os.environ, {'HERMES_HOME': str(self.home), 'HOME': self.tmp.name,
                                      'WIZARD_OS_HOME': str(Path(self.tmp.name) / 'os')})
        env.start()
        self.addCleanup(env.stop)
        home = patch.object(notes, '_home', lambda: self.home)
        home.start()
        self.addCleanup(home.stop)
        self.ctx = Context()
        with patch.object(plugin._messaging_replies, 'start', lambda *a, **k: None):
            plugin.register(self.ctx)
        self.assertIn(notes.after_call, self.ctx.hooks['post_tool_call'])

    def lines(self, job):
        path = self.home / 'cron' / 'wizard-notified' / (job + '.jsonl')
        return [json.loads(x) for x in path.read_text().splitlines()] if path.exists() else []

    def call(self, tool='mcp_wizard_notifications__notify', session='cron_a1b2c3d4e5f6_20261206_052400',
             result=SENT, status='ok'):
        self.ctx.fire('post_tool_call', tool_name=tool, args={'message': 'Mac app updated'}, result=result,
                      session_id=session, task_id='t', tool_call_id='c', status=status)

    def test_notify_in_a_scheduled_run_is_noted_by_job(self):
        before = time.time()
        self.call()
        self.call(tool='mcp_notifications_notify')            # a direct MCP connection names it this way
        got = self.lines('a1b2c3d4e5f6')
        self.assertEqual(len(got), 2)
        self.assertTrue(before - 1 <= got[0]['at'] <= time.time() + 1)
        self.assertEqual(got[0]['session'], 'cron_a1b2c3d4e5f6_20261206_052400')
        self.assertNotIn('Mac app updated', (self.home / 'cron' / 'wizard-notified' / 'a1b2c3d4e5f6.jsonl').read_text())

    def test_chats_other_tools_and_failed_calls_write_nothing(self):
        self.call(session='20261206_052400_ab12cd')            # an ordinary chat session
        self.call(session='')
        self.call(tool='mcp_wizard_notifications__notifications_recent')
        self.call(tool='mcp_wizard_messenger__notify')
        self.call(result='{"error": "link must be an https:// address"}', status='error')
        self.call(result='{"error": "Notifications is installed but stopped."}', status=None)
        self.assertFalse((self.home / 'cron' / 'wizard-notified').exists())

    def test_old_notes_are_dropped_and_the_file_stays_small(self):
        notes.record('a1b2c3d4e5f6', 'cron_old', at=time.time() - 30 * 86400)
        for _ in range(notes.KEEP_LINES + 5):
            self.call()
        got = self.lines('a1b2c3d4e5f6')
        self.assertEqual(len(got), notes.KEEP_LINES)
        self.assertNotIn('cron_old', [x['session'] for x in got])

    def test_notes_of_retired_jobs_are_purged(self):
        gone = notes.record('retired000001', 'cron_x', at=time.time() - 20 * 86400)
        fresh = notes.record('active000001', 'cron_y', at=time.time() - 86400)
        old = time.time() - 20 * 86400
        os.utime(gone, (old, old))
        self.call()
        self.assertFalse(gone.exists())
        self.assertTrue(fresh.exists())

    def test_a_job_id_that_is_not_a_plain_name_is_refused(self):
        self.assertIsNone(notes.record('../escape'))
        self.call(session='cron_../../x_20261206_052400')
        self.assertFalse((self.home / 'cron' / 'wizard-notified').exists())

    def test_a_write_error_never_breaks_the_call(self):
        (self.home / 'cron').rmdir()
        (self.home / 'cron').write_text('not a folder')
        self.call()                                            # no exception


if __name__ == '__main__':
    unittest.main()
