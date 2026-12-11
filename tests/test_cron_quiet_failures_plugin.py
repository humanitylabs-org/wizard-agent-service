"""A scheduled job's failed run stays on the box; only a lasting failure is told, in plain words (wizard-os 1515)."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / 'hermes-plugin/wizard-os'
spec = importlib.util.spec_from_file_location('wizard_os_cron_quiet_test', PLUGIN / '__init__.py',
                                              submodule_search_locations=[str(PLUGIN)])
assert spec is not None and spec.loader is not None
plugin = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = plugin
spec.loader.exec_module(plugin)
quiet = plugin._cron_quiet_failures

TRACEBACK = ('Traceback (most recent call last):\n  File "/opt/hermes/cron/scheduler.py", line 812, in run_job\n'
             'RuntimeError: HTTP 401: invalid x-api-key')
T0 = 1765335600.0  # 10 Dec 03:00 UTC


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
        return [callback(**kwargs) for callback in self.hooks.get(name, [])]


class QuietCronFailuresTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name) / 'hermes'
        (self.home / 'cron').mkdir(parents=True)
        env = patch.dict(os.environ, {'HERMES_HOME': str(self.home), 'HOME': self.tmp.name,
                                      'WIZARD_OS_HOME': str(Path(self.tmp.name) / 'os')})
        env.start()
        self.addCleanup(env.stop)
        home = patch.object(quiet, '_home', lambda: self.home)
        home.start()
        self.addCleanup(home.stop)
        self.ctx = Context()
        with patch.object(plugin._messaging_replies, 'start', lambda *a, **k: None):
            plugin.register(self.ctx)
        self.sent = []

    def create(self, call='call-1', result=None, tool='cronjob_manage', **args):
        args = {'action': 'create', 'name': 'Prepare storage main lanes', 'schedule': 'every 2m', 'prompt': 'x', **args}
        before = [r for r in self.ctx.fire('pre_tool_call', tool_name=tool, args=args, session_id='s1',
                                           tool_call_id=call, task_id='t') if r]
        merged = {**args, **{k: v for r in before for k, v in r.get('args', {}).items()}}
        result = result if result is not None else json.dumps({'success': True, 'job_id': 'a1b2c3d4e5f6'})
        self.ctx.fire('post_tool_call', tool_name=tool, args=merged, result=result, session_id='s1',
                      tool_call_id=call, task_id='t', status='ok')
        return merged

    def jobs(self, **job):
        row = {'id': 'a1b2c3d4e5f6', 'name': 'Prepare storage main lanes', 'deliver': 'origin',
               'failure_deliver': 'local', **job}
        (self.home / 'cron' / 'jobs.json').write_text(json.dumps({'jobs': [row]}))

    def check(self, now):
        return quiet.check(now=now, home=self.home, deliver=lambda job, text: self.sent.append((job, text)))

    def test_a_new_job_keeps_its_failures_on_the_box(self):
        self.assertEqual(self.create()['failure_deliver'], 'local')
        self.assertIn('a1b2c3d4e5f6', quiet.load_state(self.home))
        self.assertEqual(self.create(call='call-2', tool='cronjob')['failure_deliver'], 'local')  # the legacy name

    def test_a_failure_lane_the_agent_chose_is_kept_and_not_watched(self):
        self.assertEqual(self.create(failure_deliver='origin')['failure_deliver'], 'origin')
        self.assertEqual(self.create(call='call-2', failure_deliver='local')['failure_deliver'], 'local')
        self.assertEqual(quiet.load_state(self.home), {})

    def test_other_calls_are_untouched(self):
        for tool, args in (('cronjob_manage', {'action': 'update', 'job_id': 'x', 'deliver': 'origin'}),
                           ('cronjob', {'action': 'list'}), ('terminal', {'command': 'ls'})):
            self.assertEqual([r for r in self.ctx.fire('pre_tool_call', tool_name=tool, args=args) if r], [])

    def test_a_refused_create_is_not_watched(self):
        self.create(result=json.dumps({'success': False, 'error': 'schedule is required'}))
        self.assertEqual(quiet.load_state(self.home), {})

    def test_a_failure_that_recovers_is_never_told(self):
        self.create()
        self.jobs(last_status='error', last_error=TRACEBACK, failure_streak=1, last_run_at=T0)
        self.assertEqual(self.check(T0 + 30), [])
        self.jobs(last_status='ok', last_error=None, failure_streak=0, last_run_at=T0 + 120)
        self.assertEqual(self.check(T0 + 150), [])
        self.assertEqual(self.check(T0 + 7200), [])
        self.assertEqual(self.sent, [])

    def test_a_lasting_failure_is_told_once_in_plain_words(self):
        self.create()
        self.jobs(last_status='error', last_error=TRACEBACK, failure_streak=2, last_run_at=T0)
        self.assertEqual(self.check(T0 + 60), [])
        self.jobs(last_status='error', last_error=TRACEBACK, failure_streak=3, last_run_at=T0 + 240)
        sent = self.check(T0 + 300)
        self.assertEqual(len(sent), 1)
        text = sent[0]
        self.assertEqual(text, "Prepare storage main lanes hasn't worked since 10 Dec 03:00 UTC (3 tries in a row): "
                               "the AI service refused its sign-in. The details are kept on your Wizard; ask me to "
                               "look into it if you need it to run.")
        for raw in ('Traceback', '/opt/', 'a1b2c3d4e5f6', 'hermes cron', 'x-api-key'):
            self.assertNotIn(raw, text)
        job, _ = self.sent[0]
        self.assertEqual(job['deliver'], 'origin')          # the job's normal lane
        # Still failing: not again within a day, then once more after a day only for a newer failed run.
        self.jobs(last_status='error', last_error=TRACEBACK, failure_streak=4, last_run_at=T0 + 600)
        self.assertEqual(self.check(T0 + 3600), [])
        self.assertEqual(len(self.check(T0 + 300 + 86400)), 1)
        self.assertEqual(self.check(T0 + 300 + 2 * 86400), [])  # no newer run since: nothing new to say

    def test_a_one_shot_failure_is_told_after_an_hour(self):
        self.create()
        self.jobs(last_status='error', last_error='ReadTimeout: timed out', failure_streak=1, last_run_at=T0)
        self.assertEqual(self.check(T0 + 1800), [])
        sent = self.check(T0 + 3700)
        self.assertEqual(len(sent), 1)
        self.assertIn('(1 try): it took too long and was stopped.', sent[0])

    def test_a_job_whose_failures_go_elsewhere_on_purpose_is_left_to_hermes(self):
        self.create()
        self.jobs(failure_deliver='origin', last_status='error', last_error=TRACEBACK, failure_streak=5, last_run_at=T0)
        self.assertEqual(self.check(T0 + 7200), [])

    def test_the_message_goes_to_the_jobs_own_targets_as_plain_text(self):
        import types
        seen = {}
        delivery = types.ModuleType('cron.scheduler_delivery')
        delivery._resolve_delivery_targets = lambda job: seen.setdefault('lane', dict(job)) and [
            {'platform': 'push', 'chat_id': 'device', 'thread_id': None, '_resolved_from': 'origin_fallback'},
            {'platform': 'telegram', 'chat_id': '-100', 'thread_id': '7'}]
        sender = types.ModuleType('tools.send_message_tool')
        sender.send_message_tool = lambda args: (seen.setdefault('sent', []).append(args),
                                                 json.dumps({'success': args['target'].startswith('push')}))[1]
        with patch.dict(sys.modules, {'cron': types.ModuleType('cron'), 'cron.scheduler_delivery': delivery,
                                      'tools': types.ModuleType('tools'), 'tools.send_message_tool': sender}):
            error = quiet._deliver({'id': 'a1b2c3d4e5f6', 'deliver': 'origin', 'failure_deliver': 'local'}, 'Plain.')
        self.assertNotIn('failure_deliver', seen['lane'])        # the job's normal lane, not the local failure lane
        self.assertEqual(seen['sent'], [{'action': 'send', 'target': 'push', 'message': 'Plain.'},
                                        {'action': 'send', 'target': 'telegram:-100:7', 'message': 'Plain.'}])
        self.assertEqual(error, 'telegram: not sent')             # one target refused: said, never retried raw

    def test_a_message_that_could_not_be_sent_is_tried_again(self):
        self.create()
        self.jobs(last_status='error', last_error=TRACEBACK, failure_streak=3, last_run_at=T0)
        failing = lambda job, text: 'push: relay down'
        self.assertEqual(quiet.check(now=T0 + 60, home=self.home, deliver=failing), [])
        self.assertNotIn('told', quiet.load_state(self.home)['a1b2c3d4e5f6'])
        self.assertEqual(self.check(T0 + 600), [])                 # waits an hour before trying again
        self.assertEqual(len(self.check(T0 + 3700)), 1)            # then it goes out, once
        self.assertEqual(self.check(T0 + 7200), [])

    def test_a_good_run_between_two_checks_starts_a_new_episode(self):
        self.create()
        self.jobs(last_status='error', last_error=TRACEBACK, failure_streak=2, last_run_at=T0)
        self.assertEqual(self.check(T0 + 60), [])
        # Between checks: a good run (streak back to 0), then one new failure. Still 'error' at the next check.
        self.jobs(last_status='error', last_error=TRACEBACK, failure_streak=1, last_run_at=T0 + 3000)
        self.assertEqual(self.check(T0 + 3700), [])                # not 'failing for an hour': it recovered at ~T0+2900
        self.assertEqual(quiet.load_state(self.home)['a1b2c3d4e5f6']['first'], T0 + 3000)
        self.assertEqual(len(self.check(T0 + 3000 + 3700)), 1)     # this new episode lasts an hour: told

    def test_plain_reasons(self):
        self.assertEqual(quiet.plain_reason('AuthenticationError: auth failed'), 'the AI service refused its sign-in')
        self.assertEqual(quiet.plain_reason('written by the author'), 'it stopped with an error')
        self.assertEqual(quiet.plain_reason('HTTP 429 Too Many Requests'), "the AI service's usage limit was reached")
        self.assertEqual(quiet.plain_reason('ConnectionError: Name or service not known'),
                         "it couldn't reach a service it needs")
        self.assertEqual(quiet.plain_reason(None), 'it stopped with an error')

    def test_only_the_gateway_watches(self):
        with patch.object(sys, 'argv', ['hermes', 'chat']):
            self.assertIsNone(quiet.start(Context()))
        with patch.object(sys, 'argv', ['hermes', 'gateway', 'run']):
            with patch.dict(os.environ, {'WIZARD_CRON_FAILURE_WATCH': '0'}):
                self.assertIsNone(quiet.start(Context()))
            watcher = quiet.start(Context())
        self.assertIsNotNone(watcher)
        watcher.stop.set()


class ProfileHomeTests(unittest.TestCase):
    def test_the_watcher_thread_runs_in_the_loaders_context(self):
        """On a multiplexed gateway the profile's home is a ContextVar; the watcher must see it (issue 924)."""
        import contextvars
        import threading

        home = contextvars.ContextVar('hermes_home_924', default='/launch-home')
        seen, done = [], threading.Event()

        def run(watcher):
            seen.append(home.get())
            done.set()

        token = home.set('/profile-b')
        try:
            with patch.dict(os.environ, {'WIZARD_CRON_FAILURE_WATCH': '1'}), patch.object(quiet.Watcher, 'run', run):
                self.assertIsNotNone(quiet.start(Context()))
                self.assertTrue(done.wait(5))
        finally:
            home.reset(token)
        self.assertEqual(seen, ['/profile-b'])

if __name__ == '__main__':
    unittest.main()
