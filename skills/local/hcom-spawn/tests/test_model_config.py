"""The host's model settings: reading, falling back, editing one item, and whether a model exists.
The clients are fakes on PATH that refuse any call the real ones would not get."""
import contextlib
import http.server
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
sys.path.insert(0, str(SCRIPTS))
import model_config as config
import routing

# FAKE_SAY: what a trial prints (`hang` never answers); FAKE_CODE its exit code; FAKE_LIST=fail breaks the
# model lists; FAKE_EDIT: a file a trial appends to, as someone editing meanwhile would.
FAKE = r'''#!%s
import json, os, sys, time
tool, args = os.path.basename(sys.argv[0]), sys.argv[1:]
env = os.environ
with open(env['FAKE_LOG'], 'a') as log:
    log.write(json.dumps([tool, *args]) + '\n')
if 'FAKE_ENV_LOG' in env:
    with open(env['FAKE_ENV_LOG'], 'a') as log:
        log.write(json.dumps(sorted(name for name in env if name.startswith('HCOM_'))) + '\n')
def models(*names, **more):
    return [dict(slug=n, visibility='list', supported_reasoning_levels=[dict(effort=e) for e in
            ('low', 'medium', 'high', 'xhigh')], **more) for n in names]
if args in (['debug', 'models'], ['models']):
    if env.get('FAKE_LIST') == 'fail':
        sys.exit(1)
    if tool == 'codex':
        shown = models('gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-9-sol')
        weak, hidden = models('gpt-9-weak', 'gpt-9-hidden')
        weak['supported_reasoning_levels'].pop()
        hidden['visibility'] = 'hide'
        print(json.dumps(dict(models=[*shown, weak, hidden])))
    else:
        print('Fetching available models...\ngemini-4-hydrogen-medium\tGemini Hydrogen (Medium)')
    sys.exit()
def value(flag):
    return args[args.index(flag) + 1]
if env.get('FAKE_EDIT'):
    with open(env['FAKE_EDIT'], 'a') as other:
        other.write('# someone else\n')
say, code = env.get('FAKE_SAY', 'ok'), int(env.get('FAKE_CODE', '0'))
if say == 'hang':
    time.sleep(60)
# codex-cli 0.164.0 against a provider that refuses connections (recorded on 2026-12-25): it never gives up.
RECONNECT = 'Reconnecting... waiting for network (Connection failed: error sending request)'
if say == 'unreachable' and args != ['app-server']:
    print(json.dumps(dict(type='turn.started')), json.dumps(dict(type='error', message=RECONNECT)), sep='\n', flush=True)
    time.sleep(60)
if args == ['app-server']:
    for line in sys.stdin:
        got = json.loads(line)
        if 'id' not in got:
            continue
        print(json.dumps(dict(id=got['id'], result=dict(thread=dict(id='t'), config=dict(mcp_servers=dict(x={}))))))
        if got['method'] == 'thread/start':
            assert got['params']['config'] == {'mcp_servers.x.enabled': False}
        if got['method'] == 'turn/start':
            assert got['params']['threadId'] == 't'
            if say == 'unreachable':
                print(json.dumps(dict(method='error', params=dict(willRetry=True, error=dict(
                    message='Reconnecting... waiting for network', codexErrorInfo=dict(responseStreamDisconnected=dict(httpStatusCode=None)),
                    additionalDetails='Connection failed: error sending request')))), flush=True)
                time.sleep(60)
            turn = dict(status='failed', error=dict(message=say)) if code else dict(status='completed', error=None)
            print(json.dumps(dict(method='turn/completed', params=dict(turn=turn))))
        sys.stdout.flush()
    sys.exit()
json_out = '--json' in args or 'json' in args
args = [one for one in args if one != '--json']
known = {
    'codex': lambda: args == ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '-c',
                              value('-c'), '--model', value('--model'), '-'],
    'claude': lambda: args == (
        ['-p', '--model', value('--model'), *(['--effort', value('--effort')] if '--effort' in args else []),
         '--safe-mode', '--tools', '', '--strict-mcp-config', '--disable-slash-commands',
         '--no-session-persistence', '--output-format', 'json', '--system-prompt', value('--system-prompt')]),
    'agy': lambda: args == ['--model', value('--model'), '-p', value('-p')]}
if not known[tool]() or tool != 'agy' and not sys.stdin.read():
    sys.exit(64)
# What codex-cli 0.164.0 and Claude Code 2.1.358 print for a model they do not know themselves, whatever the
# provider then answers (recorded on 2026-12-25 against a local fake provider).
if tool == 'codex':
    unknown = f'Model metadata for `{value("--model")}` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.'
    if json_out:
        for event in (dict(type='item.completed', item=dict(id='item_0', type='error', message=unknown)), dict(type='turn.started'),
                      *([dict(type='error', message=say), dict(type='turn.failed', error=dict(message=say))] if code else
                        [dict(type='item.completed', item=dict(id='item_1', type='agent_message', text=say)), dict(type='turn.completed')])):
            print(json.dumps(event))
    else:
        print('warning: ' + unknown, file=sys.stderr)
        print(say, file=sys.stderr if code else sys.stdout)
elif tool == 'claude':
    print(f'[claude-code:unrecognized_model] {{"model":"{value("--model")}","query_source":"sdk"}}', file=sys.stderr)
    result = dict(type='result', is_error=bool(code), api_error_status=None, result=say)
    print(json.dumps([dict(type='system'), dict(type='assistant'), result] if env.get('FAKE_VERBOSE') else result))
else:
    print(env.get('FAKE_NOTE', ''), file=sys.stderr)
    print(say)
sys.exit(code)
''' % sys.executable

FILE = '''# my models
[models]
sol  =  'gpt-6.1-sol'   # keep this one
# terra is next

[routes]
backend = [  # cheap first
  "sol medium",
  "opus high",  # then this
]
[routes.claude]
review = ["opus high"]
'''


class Settings(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        tools = self.home / 'bin'
        tools.mkdir()
        for tool in ('codex', 'claude', 'agy'):
            (tools / tool).write_text(FAKE)
            (tools / tool).chmod(0o755)
        self.log = self.home / 'log'
        env = patch.dict(os.environ, HOME=home.name, XDG_CONFIG_HOME=f'{home.name}/config',
                         XDG_STATE_HOME=f'{home.name}/state', PATH=f'{tools}:/usr/bin:/bin', FAKE_LOG=str(self.log))
        env.start()
        self.addCleanup(env.stop)
        self.path = self.home / 'config/lat/models.toml'
        self.copy = self.home / 'state/lat/models-last-good.toml'

    def write(self, text):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(text)

    def run_cli(self, *args, code=0, **env):
        out = io.StringIO()
        with (patch.dict(os.environ, env), patch.object(sys, 'argv', ['model_config.py', *args]),
              contextlib.redirect_stdout(out)):
            self.assertEqual(config.main(), code, out.getvalue())
        return json.loads(out.getvalue())

    def refused(self, *args, **env):
        result = self.run_cli(*args, code=1, **env)
        self.assertFalse(result['ok'])
        return result['error']

    def trials(self):
        lines = self.log.read_text().splitlines() if self.log.exists() else []
        return [one for one in map(json.loads, lines) if one[1:] not in (['debug', 'models'], ['models'])]

    def route(self, task, **options):
        routing.settings.cache_clear()
        self.addCleanup(routing.settings.cache_clear)
        return [f'{model} {level}' for model, level in routing.route(task, **options)]


class Reading(Settings):
    def test_without_a_file_every_route_is_the_one_from_before_the_settings_existed(self):
        baseline = json.loads(Path(__file__).with_name('routes-baseline.json').read_text())
        self.assertGreater(len(baseline), 40)
        for line, expected in baseline.items():
            with self.subTest(line):
                task, *words = line.split()
                options = dict(zip([w[2:] for w in words if w.startswith('--') and w != '--unavailable'],
                                   [w for w in words if not w.startswith('--')]))
                options.pop('complex-reason', None)
                steps = self.route(task, unavailable='--unavailable' in words, **options)
                names = config.DEFAULTS['models']
                self.assertEqual(steps, [f'{names[a]} {e}' for a, e in map(str.split, expected.split(', '))])
        self.assertEqual((config.load().state, config.load().notices, self.copy.exists()), ('default', [], False))

    def test_the_file_overrides_item_by_item_and_is_kept_as_the_last_good_copy(self):
        self.write(FILE)
        self.assertEqual(self.route('backend'), ['gpt-6.1-sol medium', 'claude-opus-5-6 high'])
        self.assertEqual(self.route('review', vendor='claude'), ['claude-opus-5-6 high'])
        self.assertEqual(config.pairs(config.merge(dict(routes=dict(qa=['sol low low', 'sol low']))), 'qa'), [('sol', 'low')])
        self.assertEqual(self.route('review'), ['gpt-6.3-astra medium', 'gpt-6.3-astra high'])
        self.assertEqual(self.route('review', skill_model='sol')[0], 'gpt-6.1-sol medium')
        self.assertEqual(self.route('review', skill_model='claude-opus-5-6')[0], 'claude-opus-5-6 medium')
        self.assertEqual(self.copy.read_text(), FILE)
        shown = self.run_cli('show')
        self.assertEqual((shown['state'], shown['notices']), ('file', []))
        self.assertEqual(shown['models']['sol'], dict(client='codex', model='gpt-6.1-sol', default='gpt-6.2-sol',
                                                      overridden=True))
        self.assertEqual([shown['routes']['backend'][kind]['overridden'] for kind in ('general', 'claude', 'codex')],
                         [True, False, False])
        self.assertEqual(shown['routes']['review']['claude']['steps'],
                         [dict(alias='opus', model='claude-opus-5-6', effort='high')])
        self.assertEqual(shown['uses']['agy-advisor']['client'], 'agy')

    def test_an_inherited_route_keeps_only_the_steps_of_the_named_client(self):
        self.write('[routes]\nfrontend = ["sol low", "opus high", "astra medium", "sonnet low"]\nqa-sol = ["opus high"]\n')
        self.assertEqual(self.route('backend', vendor='claude'), ['claude-opus-5-6 high', 'claude-sonnet-5-6 low'])
        # No Codex step is left: the built-in order of that client.
        self.assertEqual(self.route('qa-sol', vendor='codex'), ['gpt-6.1-sol medium', 'gpt-6.1-sol high', 'gpt-6.3-astra medium'])

    def test_a_bad_file_falls_back_to_the_copy_whole_and_says_where(self):
        good = '[models]\nopus = "claude-opus-9"\n'
        for bad, line, said in (
                ('[models]\nsol = "gpt-9-sol"\nopus = \n', 3, '第 3 行語法錯誤'),
                ('[models]\nsol = "gpt-9-sol"\nopus = "gpt-9-sol"\n', 3, '[models] opus'),
                ('[routes]\nbackend = ["nope medium"]\n', 2, '[routes] backend：沒有代號「nope」'),
                ('[routes]\nbackend = ["opus max"]\n', 2, '強度'), ('[routes]\nbackend = ["opus"]\n', 2, '強度'),
                ('[routes]\nbackend = []\n', 2, '清單'), ('[routes]\nbackend = "opus high"\n', 2, '清單'),
                ('[routes]\nadvisor-codex = ["opus high"]\n', 2, '只能用 codex 的代號'),
                ('[routes.claude]\nbackend = ["opus high", "sol medium"]\n', 2, '[routes.claude] backend：只能用 claude'),
                ('[routes.codex]\nbackend = ["opus high"]\n', 2, '只能用 codex'),
                ('[routes.unavailable]\nbackend = ["opus high"]\n', 2, '沒有這個區段或項目'),
                ('[routes]\nnope = ["opus high"]\n', 2, '沒有這個區段或項目'),
                ('[models]\nhaiku = "claude-haiku-5-5"\n', 2, '沒有這個區段或項目'),
                ('[model]\nopus = "claude-opus-9"\n', 1, '[model]'), ('models = 3\n', 1, '[models]'),
                ('[uses]\nui-copy = "gpt-9"\n', 2, '[uses] ui-copy'), ('[models]\nopus = 5\n', 2, '[models] opus'),
                ('[models]\nfable = "claude-opus-5-6"\n', 2, '互相補位')):
            with self.subTest(bad):
                self.write(good)
                config.load()
                self.write(bad)
                loaded = config.load()
                self.assertEqual((loaded.state, loaded.table['models']['opus'], loaded.table['models']['sol']),
                                 ('copy', 'claude-opus-9', 'gpt-6.2-sol'))
                self.assertEqual(loaded.problems[0]['line'], line)
                notice, = loaded.notices
                for part in (str(self.path), '沿用上一份正確的設定', said):
                    self.assertIn(part, notice)
                self.assertEqual(self.copy.read_text(), good)
                self.assertFalse(self.run_cli('check', code=1)['ok'])

    def test_no_usable_copy_means_the_defaults_and_so_does_a_deleted_file(self):
        self.write('[models\n')
        for kept in (None, '[models\n', '[models]\nopus = "gpt-9"\n'):
            if kept:
                self.copy.parent.mkdir(parents=True, exist_ok=True)
                self.copy.write_text(kept)
            loaded = config.load()
            self.assertEqual((loaded.state, loaded.table), ('fallback', config.DEFAULTS))
            self.assertIn('改用預設值', loaded.notices[0])
        self.write('[models]\nopus = "claude-opus-9"\n')
        config.load()
        self.path.unlink()
        self.assertEqual(config.load()[:1] + config.load()[2:], (config.DEFAULTS, 'default', 'absent', [], []))

    def test_a_copy_that_cannot_be_written_is_one_notice(self):
        self.write('[models]\nopus = "claude-opus-9"\n')
        (self.home / 'state').write_text('a file, not a folder')
        loaded = config.load()
        self.assertEqual((loaded.state, loaded.table['models']['opus'], len(loaded.notices)), ('file', 'claude-opus-9', 1))


class Editing(Settings):
    def test_one_item_changes_and_every_other_byte_stays(self):
        for args, old, new in (
                (('set', 'models.sol', 'gpt-9-sol'), "'gpt-6.1-sol'   #", '"gpt-9-sol"   #'),
                (('set', 'models.astra', 'gpt-9-sol'), '# keep this one\n', '# keep this one\nastra = "gpt-9-sol"\n'),
                (('set', 'uses.voice-tidy', 'gpt-9-sol'), '["opus high"]\n', '["opus high"]\n\n[uses]\nvoice-tidy = "gpt-9-sol"\n'),
                (('set', 'routes.claude.backend', 'opus low', 'fable high'), 'review = ["opus high"]\n',
                 'review = ["opus high"]\nbackend = ["opus low", "fable high"]\n'),
                (('set', 'routes.backend', 'opus low'), FILE[FILE.index('backend'):FILE.index('[routes.claude]')],
                 '# cheap first\n# then this\nbackend = ["opus low"]\n'),
                (('restore', 'models.sol'), "sol  =  'gpt-6.1-sol'   # keep", '# keep'),
                (('restore', 'routes.claude.review'), 'review = ["opus high"]\n', '')):
            for ending in ('\n', '\r\n'):
                with self.subTest(args=args, ending=ending):
                    self.write('')
                    self.path.write_bytes(FILE.replace('\n', ending).encode())
                    self.assertEqual(FILE.count(old), 1)
                    result = self.run_cli(*args)
                    self.assertTrue(result['changed'])
                    self.assertEqual(self.path.read_bytes().decode(), FILE.replace(old, new).replace('\n', ending))
                    self.assertEqual(result['version'], self.run_cli('show')['version'])

    def test_a_missing_file_is_created_and_restoring_nothing_writes_nothing(self):
        self.assertFalse(self.run_cli('restore', 'models.sol')['changed'])
        self.assertFalse(self.path.exists())
        self.run_cli('set', 'models.sol', 'gpt-9-sol')
        self.assertEqual(self.path.read_text(), '[models]\nsol = "gpt-9-sol"\n')
        self.write('[models]\nsol = "gpt-9-sol"')  # no newline at the end
        self.run_cli('set', 'models.astra', 'gpt-9-sol')
        self.assertEqual(self.path.read_text(), '[models]\nsol = "gpt-9-sol"\nastra = "gpt-9-sol"\n')

    def test_choosing_the_default_removes_the_item_without_a_trial(self):
        self.write(FILE + '[uses]\ntranslate = "gpt-9-sol"\n')
        default = config.DEFAULTS['uses']['translate']['model']
        result = self.run_cli('set', 'uses.translate', default)
        self.assertEqual((result['changed'], result['checked']), (True, 'none'))
        self.assertNotIn('translate', self.path.read_text())
        self.assertFalse(self.run_cli('show')['uses']['translate']['overridden'])
        self.assertFalse(self.run_cli('set', 'models.opus', config.DEFAULTS['models']['opus'])['changed'])
        self.assertEqual(self.trials(), [])

    def test_a_wrong_name_says_whether_the_client_or_the_format_is_wrong(self):
        for item, value, said in (('models.opus', 'gpt-9-sol', '是 codex 的模型，這一項只能用 claude 的模型'),
                                  ('models.sol', 'claude-opus-9', '是 claude 的模型，這一項只能用 codex 的模型'),
                                  ('models.opus', 'opus 9', '格式錯誤'), ('models.opus', '', '格式錯誤')):
            with self.subTest(item=item, value=value):
                error = self.refused('set', item, value)
                self.assertEqual(error['code'], 'invalid')
                self.assertIn(said, error['message'])
        self.assertEqual(self.trials(), [])

    def test_a_file_someone_else_changed_is_not_overwritten(self):
        self.write(FILE)
        version = self.run_cli('show')['version']
        self.assertEqual(self.refused('set', 'models.opus', 'claude-opus-9', FAKE_EDIT=str(self.path))['code'], 'conflict')
        self.assertEqual(self.path.read_text(), FILE + '# someone else\n')
        for args in (('set', 'models.sol', 'gpt-9-sol'), ('restore', 'models.sol')):
            self.assertEqual(self.refused(*args, '--expect', version)['code'], 'conflict')
        self.run_cli('restore', 'models.sol', '--expect', self.run_cli('show')['version'])

    def test_refusals_leave_the_file_alone(self):
        for text, args, code in (
                (FILE, ('set', 'models.opus', 'gpt-9-sol'), 'invalid'),
                (FILE, ('set', 'routes.codex.backend', 'opus high'), 'invalid'),
                (FILE, ('set', 'routes.advisor-claude', 'fable high'), 'invalid'),
                (FILE, ('set', 'models.haiku', 'claude-haiku-5-5'), 'invalid'),
                (FILE, ('restore', 'models'), 'invalid'),
                ('[models]\nsol = \n', ('set', 'models.astra', 'gpt-9-sol'), 'broken'),
                ('[models]\nsol = "x"\n', ('restore', 'models.sol'), 'broken'),
                ('models = {sol = "gpt-9-sol"}\n', ('set', 'models.astra', 'gpt-9-sol'), 'manual')):
            with self.subTest(text=text, args=args):
                self.write(text)
                self.assertEqual(self.refused(*args)['code'], code)
                self.assertEqual(self.path.read_text(), text)
        self.assertEqual(self.trials(), [])


class Existence(Settings):
    def test_background_model_checks_do_not_inherit_the_controllers_identity(self):
        log = self.home / 'client-env'
        for item, model in (('models.opus', 'claude-opus-9'), ('models.sol', 'gpt-9-hidden'),
                            ('uses.ui-copy', 'gemini-9-high'), ('uses.translate', 'gpt-9-new')):
            with self.subTest(item=item):
                log.unlink(missing_ok=True)
                self.assertEqual(self.run_cli(
                    'try', item, model, FAKE_ENV_LOG=str(log),
                    HCOM_DIR=str(self.home / 'hcom'), HCOM_PROCESS_ID='controller',
                    HCOM_INSTANCE_NAME='controller', HCOM_CLAUDE_ACTOR='fake-token',
                )['checked'], 'trial')
                self.assertTrue(log.exists())
                self.assertTrue(all(json.loads(line) == ['HCOM_DIR'] for line in log.read_text().splitlines()))

    def test_a_listed_model_is_not_tried_and_its_efforts_are_checked(self):
        self.assertEqual(self.run_cli('set', 'models.sol', 'gpt-9-sol')['checked'], 'list')
        self.assertEqual(self.run_cli('set', 'uses.ui-copy', 'gemini-4-hydrogen-medium')['checked'], 'list')
        self.assertEqual(self.run_cli('set', 'models.sol', 'gpt-9-weak')['checked'], 'list')
        error = self.refused('set', 'routes.backend', 'sol xhigh')
        self.assertEqual(error['code'], 'unsupported_effort')
        self.assertIn('gpt-9-weak 不支援強度 xhigh', error['message'])
        self.assertEqual(self.trials(), [])

    def test_anything_else_is_tried_the_way_its_work_calls_it(self):
        for item, model, tool, efforts in (
                ('models.opus', 'claude-opus-9', 'claude', 1), ('models.sol', 'gpt-9-hidden', 'codex', 1),
                ('models.qa-sol', 'gpt-9-new', 'codex', 3), ('uses.claude-fallback', 'claude-haiku-9', 'claude', 1),
                ('uses.ui-copy', 'gemini-9-high', 'agy', 1), ('uses.translate', 'gpt-9-new', 'codex', 1)):
            with self.subTest(item):
                self.log.unlink(missing_ok=True)
                self.assertEqual(self.run_cli('try', item, model)['checked'], 'trial')
                calls = self.trials()
                self.assertEqual([one[0] for one in calls], [tool] * efforts)
                self.assertEqual(calls[0][1:] == ['app-server'], item == 'uses.translate')
        self.assertFalse(self.path.exists())
        self.assertEqual(self.run_cli('try', 'models.sol', 'gpt-9-sol', FAKE_LIST='fail')['checked'], 'trial')

    def test_a_failed_trial_saves_nothing_and_only_blames_the_model_when_told_so(self):
        # The Claude line is what the real client printed on 2026-12-25, Codex's the one in test_spawn_watch.py.
        missing = {
            'models.opus': ('claude-nope-9', "There's an issue with the selected model (claude-nope-9). It may not "
                                             'exist or you may not have access to it.'),
            'models.sol': ('gpt-nope-9', "The 'gpt-nope-9' model is not supported when using Codex with a ChatGPT account."),
            'uses.review-codex': ('gpt-nope-9', 'unexpected status 404 Not Found: The model `gpt-nope-9` does not exist or you '
                                                'do not have access to it., url: https://x/v1/responses'),
            'uses.claude-fallback': ('claude-nope-9', "There's an issue with the selected model (claude-nope-9). It may not "
                                                      'exist or you may not have access to it.'),
            'uses.translate': ('gpt-nope-9', "The 'gpt-nope-9' model is not supported when using Codex with a ChatGPT account."),
            'uses.ui-copy': ('gemini-nope-9', 'unknown model gemini-nope-9')}
        for item, (model, said) in missing.items():
            for text, code, reason in (
                    (said, 'not_found', None), ("You've hit your usage limit.", 'unconfirmed', 'quota'),
                    ('Not logged in · Please run /login', 'unconfirmed', 'login'),
                    ('unexpected status 401 Unauthorized: token expired', 'unconfirmed', 'login'),
                    ('Invalid API key', 'unconfirmed', 'key'), ('Connection refused', 'unconfirmed', 'connection'),
                    ('something odd', 'unconfirmed', 'other')):
                with self.subTest(item=item, text=text):
                    error = self.refused('set', item, model, FAKE_SAY=text, FAKE_CODE='1')
                    self.assertEqual((error['code'], error.get('reason')), (code, reason))
                    self.assertEqual('目前無法確認' in error['message'], code == 'unconfirmed')
        # Claude Code may print its limit in place of an answer and still exit 0.
        self.assertEqual(self.refused('set', 'models.opus', 'claude-opus-9', FAKE_SAY="You've hit your limit")['reason'], 'quota')
        # agy answering for another model is neither a yes nor a no.
        self.assertEqual(self.refused('set', 'uses.ui-copy', 'gemini-9-high',
                                      FAKE_NOTE='unknown model gemini-9-high, using the default')['reason'], 'other')
        self.assertFalse(self.path.exists())

    def test_a_client_that_hangs_or_is_missing_is_not_a_missing_model(self):
        self.assertEqual(config.TRIAL_SECONDS, 60)
        with patch.object(config, 'TRIAL_SECONDS', 1):
            for item, model in (('models.opus', 'claude-opus-9'), ('uses.translate', 'gpt-9-new')):
                self.assertEqual(self.refused('set', item, model, FAKE_SAY='hang')['reason'], 'timeout')
        (self.home / 'bin/codex').unlink()
        self.assertEqual(self.refused('set', 'models.sol', 'gpt-9-new')['reason'], 'missing')

    def test_a_codex_provider_out_of_reach_is_a_connection_problem(self):
        with patch.object(config, 'TRIAL_SECONDS', 1):
            for item in ('models.sol', 'uses.translate'):
                error = self.refused('set', item, 'gpt-9-new', FAKE_SAY='unreachable')
                self.assertEqual((error['code'], error['reason']), ('unconfirmed', 'connection'))
                self.assertIn('連線', error['message'])

    def test_claude_code_set_to_verbose_is_understood(self):
        verbose = dict(FAKE_VERBOSE='1')
        self.assertEqual(self.run_cli('try', 'models.opus', 'claude-opus-9', **verbose)['checked'], 'trial')
        error = self.refused('try', 'models.opus', 'claude-nope-9', FAKE_CODE='1', FAKE_SAY='claude-nope-9 may not exist', **verbose)
        self.assertEqual(error['code'], 'not_found')

    def test_the_decision_model_is_asked_over_http(self):
        answer = {}

        class Fake(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                if answer['code'] == 'garbage':
                    self.wfile.write(b'garbage\r\n\r\n')
                    return
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                good = self.headers['Authorization'] == 'Bearer test-key' and set(body) == {'model', 'state', 'questions', 'provider'}
                self.send_response(answer['code'] if good else 400)
                self.end_headers()
                self.wfile.write(answer['body'].encode())

            def log_message(self, *_):
                pass

        server = http.server.HTTPServer(('127.0.0.1', 0), Fake)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        args = ('set', 'uses.decision-model', 'liquid/d9')
        self.assertEqual(self.refused(*args)['reason'], 'key')
        key = self.home / 'config/lat/openrouter.env'
        key.parent.mkdir(parents=True)
        key.write_text('OPENROUTER_API_KEY=test-key\n')
        key.chmod(0o600)
        with patch.object(config, 'DECISION_URL', f'http://127.0.0.1:{server.server_port}/'):
            for code, body, expected in ((400, 'liquid/d9 is not a valid model ID', ('not_found', None)),
                                         (401, 'no', ('unconfirmed', 'key')), (402, 'no', ('unconfirmed', 'quota')),
                                         (503, 'no', ('unconfirmed', 'connection')),
                                         ('garbage', '', ('unconfirmed', 'connection')), (200, '{}', ('unconfirmed', 'other'))):
                with self.subTest(code):
                    answer.update(code=code, body=body)
                    error = self.refused(*args)
                    self.assertEqual((error['code'], error.get('reason')), expected)
            answer.update(code=200, body=json.dumps(dict(answers=dict(q=dict(noul=0.5)))))
            self.assertEqual(self.run_cli(*args)['checked'], 'trial')


if __name__ == '__main__':
    unittest.main()
