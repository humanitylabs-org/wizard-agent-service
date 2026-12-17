"""Issue 811: a Wizard-made agent introduces itself as the owner's Wizard, never stock Hermes's identity.

Runs without Hermes: a stand-in `hermes_cli.default_soul` carries stock Hermes's own seeded texts.
"""
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SUPERVISOR = ROOT / 'hermes-plugin/wizard-supervisor-tools'
WIZARD_OS = ROOT / 'hermes-plugin/wizard-os'

STOCK = ("You are Hermes Agent, built by Nous Research. Be direct: match the length of your reply to the weight of "
         "the ask.")
LEGACY = "# Hermes Agent Persona\n\n<!--\nThis file defines the agent's personality and tone.\n-->"


def fake_hermes():
    default_soul = types.ModuleType('hermes_cli.default_soul')
    default_soul.DEFAULT_SOUL_MD = STOCK
    default_soul.is_legacy_template_soul = lambda text: text.replace('\r\n', '\n').strip() == LEGACY.strip()
    package = types.ModuleType('hermes_cli')
    package.default_soul = default_soul
    return {'hermes_cli': package, 'hermes_cli.default_soul': default_soul}


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


persona = load(SUPERVISOR / 'wizard_persona.py', 'wizard_persona_811')


class PersonaTest(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp())
        self.soul = self.home / 'SOUL.md'
        self.hermes = patch.dict(sys.modules, fake_hermes())
        self.hermes.start()

    def tearDown(self):
        self.hermes.stop()

    def test_both_plugins_ship_the_same_persona(self):
        self.assertEqual((SUPERVISOR / 'wizard_persona.py').read_bytes(), (WIZARD_OS / 'wizard_persona.py').read_bytes())

    def test_persona_is_the_owners_wizard_and_names_no_vendor(self):
        text = persona.WIZARD_SOUL_MD
        self.assertTrue(text.startswith("You are the owner's Wizard"))
        for word in ('Hermes', 'Nous', 'GLM', 'Z.ai', 'Claude', 'Anthropic', 'OpenAI', 'terminal', 'git'):
            self.assertNotIn(word, text)
        self.assertIn('life and work', text)
        self.assertIn('unless they ask about the technology underneath', text)

    def test_stock_seeded_soul_becomes_the_wizard(self):
        for seeded in (STOCK, STOCK + '\n', '\ufeff' + STOCK + '\r\n', LEGACY):
            self.soul.write_text(seeded, 'utf-8')
            self.assertEqual(persona.ensure(self.home), 'seeded')
            self.assertEqual(self.soul.read_text('utf-8'), persona.WIZARD_SOUL_MD)
            self.assertEqual(persona.ensure(self.home), 'wizard')

    def test_missing_soul_is_seeded(self):
        self.assertEqual(persona.ensure(self.home), 'seeded')
        self.assertEqual(self.soul.read_text('utf-8'), persona.WIZARD_SOUL_MD)
        self.assertEqual(sorted(p.name for p in self.home.iterdir()), ['SOUL.md'])  # no temp file left behind

    def test_owner_persona_empty_file_and_symlink_are_kept(self):
        for own in ('You are Oscar, direct and kind.\n', STOCK + ' Also speak French.', ''):
            self.soul.write_text(own, 'utf-8')
            self.assertEqual(persona.ensure(self.home), 'kept')
            self.assertEqual(self.soul.read_text('utf-8'), own)
        self.soul.unlink()
        target = self.home / 'elsewhere.md'
        target.write_text(STOCK, 'utf-8')
        self.soul.symlink_to(target)
        self.assertEqual(persona.ensure(self.home), 'kept')
        self.assertEqual(target.read_text('utf-8'), STOCK)

    def test_outside_hermes_nothing_is_stock(self):
        self.hermes.stop()
        with patch.dict(sys.modules, {'hermes_cli': None, 'hermes_cli.default_soul': None}):
            self.soul.write_text(STOCK, 'utf-8')
            self.assertEqual(persona.ensure(self.home), 'kept')
        self.hermes.start()


class SupervisorPluginGateTest(unittest.TestCase):
    """Agents the Agent Service made carry its marker beside the plugin; any other copy never edits SOUL.md."""

    def setUp(self):
        self.hermes = patch.dict(sys.modules, fake_hermes())
        self.hermes.start()
        secret_scope = types.ModuleType('agent.secret_scope')
        secret_scope.get_secret = lambda key: None
        self.agent = patch.dict(sys.modules, {'agent': types.ModuleType('agent'), 'agent.secret_scope': secret_scope})
        self.agent.start()
        self.plugin = load(SUPERVISOR / '__init__.py', 'supervisor_plugin_811')
        self.root = Path(tempfile.mkdtemp())
        self.home = self.root / 'home'
        self.copy = self.home / 'plugins/wizard-supervisor-tools'
        self.copy.mkdir(parents=True)
        for name in ('wizard_persona.py', '__init__.py'):
            (self.copy / name).write_bytes((SUPERVISOR / name).read_bytes())
        (self.home / 'SOUL.md').write_text(STOCK, 'utf-8')

    def tearDown(self):
        self.agent.stop()
        self.hermes.stop()

    def test_without_marker_soul_is_untouched(self):
        with patch.dict(os.environ, {'HERMES_HOME': str(self.home)}):
            self.assertEqual(self.plugin.persona(self.copy), 'not-wizard-made')
        self.assertEqual((self.home / 'SOUL.md').read_text('utf-8'), STOCK)

    def test_marked_agent_gets_the_wizard(self):
        (self.copy / self.plugin.PERSONA_MARKER).write_text('{"persona":"wizard"}\n')
        with patch.dict(os.environ, {'HERMES_HOME': str(self.home)}):
            self.assertEqual(self.plugin.persona(self.copy), 'seeded')
        self.assertTrue((self.home / 'SOUL.md').read_text('utf-8').startswith("You are the owner's Wizard"))

    def test_register_still_registers_tools(self):
        class Context:
            def __init__(self): self.tools = []
            def register_tool(self, **kw): self.tools.append(kw['name'])
            def register_hook(self, *a, **kw): pass
        ctx = Context()
        self.plugin.register(ctx)
        self.assertIn('supervisor_report', ctx.tools)

    # Issue 994: Wizard-made agents write handles, repos, URLs and sources as tappable Markdown links.
    def _sections(self):
        class Context:
            def __init__(self): self.sections = {}
            def register_tool(self, **kw): pass
            def register_hook(self, *a, **kw): pass
            def register_system_prompt_section(self, id, content, **kw): self.sections[id] = (content, kw)
        ctx = Context()
        with patch.dict(os.environ, {'HERMES_HOME': str(self.home)}):
            self.plugin.links(ctx, self.copy)
        return ctx.sections

    def test_marked_agent_gets_the_links_section(self):
        (self.copy / self.plugin.PERSONA_MARKER).write_text('{"persona":"wizard"}\n')
        content, kw = self._sections()['wizard.links']
        self.assertEqual(content({}), persona.LINKS_SECTION)
        self.assertEqual(kw['position'], 'after_memory')
        self.assertGreaterEqual(kw['max_chars'], len(persona.LINKS_SECTION))

    def test_unmarked_copy_gets_no_links_section(self):
        self.assertEqual(self._sections(), {})

    def test_links_section_overrides_plain_text_and_spares_code_and_quotes(self):
        text = persona.LINKS_SECTION
        for want in ('[@handle](https://x.com/handle)', '[owner/repo](https://github.com/owner/repo)',
                     'assume plain text', 'bare URL', 'code blocks', 'quote from the owner', 'link only addresses'):
            self.assertIn(want, text)
        self.assertLessEqual(len(text), 800)


class WizardOsPluginGateTest(unittest.TestCase):
    """The main agent: only the hermes-agent app WizardOS installed (/opt/data + the App Manager's skills mount)."""

    def test_only_the_wizard_app_home_matches(self):
        source = (WIZARD_OS / '__init__.py').read_text('utf-8')
        self.assertIn('WIZARD_APP_HOME = "/opt/data"', source)
        self.assertIn('WIZARD_APP_SKILLS = "/opt/wizard-os/skills"', source)
        start = source.index('def _wizard_made_home')
        scope = {'os': os}
        exec(source[start:source.index('\n\n\n', start)], {'os': os, 'WIZARD_APP_HOME': '/opt/data',
                                                         'WIZARD_APP_SKILLS': '/opt/wizard-os/skills'}, scope)
        made = scope['_wizard_made_home']
        skills = tempfile.mkdtemp()
        self.assertTrue(made('/opt/data', skills))
        self.assertFalse(made('/opt/data', skills + '/missing'))           # no App Manager mount: not WizardOS's app
        self.assertFalse(made(str(Path.home() / '.hermes'), skills))       # an owner's own Hermes (alongside)
        self.assertIn('_persona()', source[source.index('def register'):])

    def test_links_section_only_on_the_wizard_app(self):
        # Issue 994: the main agent WizardOS installed gets the links rule; an owner's own Hermes never does.
        spec = importlib.util.spec_from_file_location('wizard_os_links_994', WIZARD_OS / '__init__.py',
                                                      submodule_search_locations=[str(WIZARD_OS)])
        plugin = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = plugin
        spec.loader.exec_module(plugin)

        class Context:
            def __init__(self): self.sections = {}
            def register_tool(self, **kw): pass
            def register_hook(self, *a, **kw): pass
            def register_system_prompt_section(self, id, content, **kw): self.sections[id] = content
        for made in (True, False):
            ctx = Context()
            with patch.object(plugin, '_wizard_made_home', return_value=made), patch.object(plugin, '_persona'):
                plugin.register(ctx)
            self.assertIn('wizard-os.kernel', ctx.sections)
            if made:
                self.assertEqual(ctx.sections['wizard.links']({}), persona.LINKS_SECTION)
            else:
                self.assertNotIn('wizard.links', ctx.sections)


if __name__ == '__main__':
    unittest.main()
