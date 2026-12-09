"""Issue 892: the wizard-os plugin's kernel goes into the prompt only when this Hermes has the `wizard` MCP server."""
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
spec = importlib.util.spec_from_file_location('wizard_os_kernel_gate_test', PLUGIN / '__init__.py',
                                              submodule_search_locations=[str(PLUGIN)])
assert spec is not None and spec.loader is not None
plugin = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = plugin
spec.loader.exec_module(plugin)

APPS = {'apps': [{'id': 'wizard-notes', 'name': 'Notes', 'status': 'running', 'provides': ['notes']}]}


class KernelGateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='kernel-gate-')
        self.addCleanup(self.temp.cleanup)
        self.os_home = Path(self.temp.name) / 'wizard-os'
        self.os_home.mkdir()
        (self.os_home / 'apps.json').write_text(json.dumps(APPS))
        env = patch.dict(os.environ, {'WIZARD_OS_HOME': str(self.os_home)})
        env.start()
        self.addCleanup(env.stop)
        # The capability index is a gateway call; keep it out of these cases.
        index = patch.object(plugin._capability_guard, 'index_jobs', return_value=None)
        index.start()
        self.addCleanup(index.stop)

    def section(self, url):
        with patch.object(plugin._capability_guard, '_gateway_url', return_value=url):
            return plugin._section(None)

    def test_registry_without_wizard_server_adds_nothing(self):
        self.assertEqual(self.section(''), '')
        self.assertFalse((self.os_home / 'skills').exists(), 'no pointer skills for tools that are not there')

    def test_registry_with_wizard_server_adds_the_kernel(self):
        text = self.section('http://127.0.0.1:8787/wizard/mcp')
        self.assertTrue(text.startswith('WizardOS: you are the owner'))
        self.assertIn('wizard-job-', text)

    def test_unreadable_config_adds_nothing(self):
        with patch.object(plugin._capability_guard, '_gateway_url', side_effect=OSError('no config')):
            self.assertEqual(plugin._section(None), '')

    def test_config_file_without_wizard_server_adds_nothing(self):
        """The real lookup: a config.yaml with other MCP servers but no `wizard` gives no kernel."""
        try:
            import yaml  # noqa: F401
        except ImportError:
            self.skipTest('PyYAML not installed')
        home = Path(self.temp.name) / 'hermes'
        home.mkdir()
        (home / 'config.yaml').write_text('mcp_servers:\n  other:\n    url: http://127.0.0.1:9/mcp\n')
        with patch.dict(os.environ, {'HERMES_HOME': str(home)}):
            self.assertEqual(plugin._section(None), '')
            (home / 'config.yaml').write_text('mcp_servers:\n  wizard:\n    url: http://127.0.0.1:8787/wizard/mcp\n')
            self.assertIn('WizardOS:', plugin._section(None))


if __name__ == '__main__':
    unittest.main()
