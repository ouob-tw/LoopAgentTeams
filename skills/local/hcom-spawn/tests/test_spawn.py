import itertools
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'


class Dispatch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = dict(PATH=tmp.name, HOME=tmp.name, XDG_STATE_HOME=tmp.name)
        for tool in ('hcom', 'herdr'):
            fake = self.root / tool
            fake.write_text(r'''#!/bin/sh
case "$1" in
    events)
        [ "$*" = 'events --last 1' ] && exit 0
        [ "$2" = --sql ] && [ -n "$3" ] && [ "$4 $5 $6 $7 $8" = "--type life --action stopped --full" ] || exit 2
        [ "$#" = 12 ] && [ "$9 ${10} ${11} ${12}" = '--last 1 --name me' ] || exit 2
        printf "%s" "$EVENT"
        exit ;;
    1) if [ "$2" = antigravity ]; then
           [ "$3 $5 $6 $7 $8 ${10}" = "--tag --go --name me --model --effort" ] || exit 2
           [ "$4" = me-job ] && [ -n "$9" ] && [ -n "${11}" ] || exit 2
           case "$# ${12} ${13}" in
               '13 --hcom-prompt '?*) ;;
               '14 --dangerously-skip-permissions --hcom-prompt') [ -n "${14}" ] || exit 2 ;;
               *) exit 2 ;;
           esac
           printf "%s\n" "$@"
           exit
       fi
       [ "$#" = 14 ] && [ "$3 $4" = "--tag me-job" -o "$3 $4" = "--tag me-review" ] || exit 2
       [ "$5 $6 $7 $8" = "--go --name me --model" ] && [ -n "$9" ] || exit 2
       [ "${13}" = --hcom-prompt ] && [ -n "${14}" ] && [ -n "${11}" ] || exit 2
       case "$2 ${10} ${12}" in
           'codex -c --yolo'|'claude --effort --dangerously-skip-permissions') ;;
           *) exit 2 ;;
       esac ;;
    r) [ "$#" = 6 ] && [ -n "$2" ] && [ "$3 $4 $5 $6" = "--go --name me --tag=" ] || exit 2 ;;
    *) exit 2 ;;
esac
printf "%s\n" "$@"
''')
            fake.chmod(0o700)

    def cli(self, *args, script='spawn.py', payload=None, code=0):
        result = subprocess.run([sys.executable, str(SCRIPTS / script), *args],
                                env=self.env, input=json.dumps(payload), text=True,
                                capture_output=True, cwd=self.root)
        self.assertEqual(result.returncode, code, result.stderr)
        return result.stdout.splitlines()

    def test_review_dispatch_records_route_and_passes_exact_flags(self):
        brief = self.root / 'job.md'
        brief.write_text('Review')
        lines = self.cli('spawn', 'review', '--name', 'me', '--tag', 'me-review',
                         '--brief', str(brief))
        self.assertEqual(lines[:12], ['1', 'codex', '--tag', 'me-review', '--go', '--name',
                                     'me', '--model', 'gpt-6.3-astra', '-c',
                                     'model_reasoning_effort="medium"', '--yolo'])
        self.assertIn(str(brief), lines[-1])
        self.assertEqual(json.loads((self.root / 'job.md.route.json').read_text()),
                         [['gpt-6.3-astra', 'medium'], ['gpt-6.3-astra', 'high']])

    def test_model_note_follows_the_launched_model_not_the_brief(self):
        notes = {'claude-opus-5-6': 'note for opus', 'claude-sonnet-5-6': 'note for sonnet'}
        scripts = self.root / 'skill/scripts'
        shutil.copytree(SCRIPTS, scripts)
        (scripts / 'model-notes.json').write_text(json.dumps(notes))
        brief = self.root / 'job.md'
        brief.write_text('task\n')
        plain = f'Your task from me is in {brief}. Read that file and follow it.'
        for model, note in [('claude-opus-5-6', notes['claude-opus-5-6']),
                            ('claude-sonnet-5-6', notes['claude-sonnet-5-6']),
                            ('claude-haiku-5-5', None), ('gpt-6.2-sol', None)]:
            with self.subTest(model=model):
                lines = self.cli('spawn', 'review', '--model', model, '--name', 'me', '--tag', 'me-job',
                                 '--brief', str(brief), script=scripts / 'spawn.py')
                self.assertEqual(lines[-1], f'{plain} {note}' if note else plain)
                self.assertEqual(brief.read_text(), 'task\n')

    def switch(self, **values):
        path = self.root / '.config/lat/codex-use.json'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(values))

    def plan(self, *args):
        if args[0] == 'backend-complex':
            args = (*args, '--complex-reason', 'modules')
        return json.loads(self.cli('plan', *args)[0])

    def refused(self, *args):
        result = subprocess.run([sys.executable, str(SCRIPTS / 'spawn.py'), 'plan', *args], env=self.env,
                                text=True, capture_output=True, cwd=self.root)
        self.assertEqual(result.returncode, 2, result.stdout)
        return ' '.join(result.stderr.split())

    def test_worker_switch_off_moves_codex_work_to_claude_and_leaves_advisors(self):
        tasks = ('backend', 'backend-complex', 'review', 'qa')
        both = {task: self.plan(task) for task in [*tasks, 'frontend', 'advisor-codex']}
        claude = {task: self.plan(task, '--vendor', 'claude') for task in tasks}
        self.switch(worker=False, advisor=True)
        for task in tasks:
            with self.subTest(task=task):
                self.assertEqual(self.plan(task), claude[task])
        self.assertEqual(self.plan('frontend'), both['frontend'])
        self.assertEqual(self.plan('advisor-codex'), both['advisor-codex'])
        for explicit in (['--vendor', 'codex'], ['--model', 'gpt-6.2-sol'], ['--skill-model', 'gpt-6.2-sol']):
            with self.subTest(explicit=explicit):
                error = self.refused('review', *explicit)
                self.assertIn('turned off for worker agents', error)
                self.assertIn('--vendor claude', error)

    def test_advisor_switch_off_refuses_advisor_routes_only(self):
        backend = self.plan('backend')
        self.switch(advisor=False)
        self.assertEqual(self.plan('backend'), backend)
        self.assertTrue(self.plan('analyst'))
        for args in (['advisor-codex'], ['analyst', '--unavailable'], ['analyst', '--vendor', 'codex']):
            with self.subTest(args=args):
                error = self.refused(*args)
                self.assertIn('turned off for advisors', error)
                self.assertIn('--vendor claude', error)
        self.assertTrue(self.plan('advisor-codex', '--vendor', 'claude')[0][0].startswith('claude-'))

    def test_a_switch_that_is_not_clearly_off_is_on(self):
        backend, advisor = self.plan('backend'), self.plan('advisor-codex')
        for text in ('', 'not json', '[]', '{"worker": "false", "advisor": 0}', '{"worker": null}'):
            with self.subTest(text=text):
                self.switch()
                (self.root / '.config/lat/codex-use.json').write_text(text)
                self.assertEqual((self.plan('backend'), self.plan('advisor-codex')), (backend, advisor))

    def test_a_row_recorded_for_another_client_than_the_switch_now_gives_is_refused(self):
        brief = self.root / 'row-1-x.brief.md'
        brief.write_text('- model: gpt-6.2-sol\ncli ledger start 1 --ledger /l --by "$HCOM_INSTANCE_NAME"\n')
        self.switch(worker=False)
        args = ('spawn', 'backend', '--name', 'me', '--tag', 'me-job', '--brief', str(brief))
        self.cli(*args, code=2)
        brief.write_text('- model: claude-sonnet-5-6\n')
        self.assertIn('claude', self.cli(*args))

    def models(self, text):
        path = self.root / '.config/lat/models.toml'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def test_the_host_settings_reach_the_plan_the_launch_and_the_hook(self):
        self.models('[models]\nastra = "gpt-9-astra"\n[routes]\nreview = ["astra high"]\n')
        self.assertEqual(self.plan('review'), [['gpt-9-astra', 'high']])
        self.assertEqual(self.plan('review', '--skill-model', 'opus')[0], ['claude-opus-5-6', 'medium'])
        self.assertIn('--skill-model takes sonnet, opus', self.refused('review', '--skill-model', 'gpt-6.3-astra'))
        brief = self.root / 'job.md'
        brief.write_text('task\n')
        lines = self.cli('spawn', 'review', '--name', 'me', '--tag', 'me-review', '--brief', str(brief))
        self.assertEqual(lines[8:11], ['gpt-9-astra', '-c', 'model_reasoning_effort="high"'])
        self.cli(script='spawn-guard.py', payload={'tool_input': {'command': ['HCOM_TASK=review', 'hcom', *lines]}})
        self.models('[models]\nastra = \n')
        result = subprocess.run([sys.executable, str(SCRIPTS / 'spawn.py'), 'plan', 'review'], env=self.env,
                                text=True, capture_output=True, cwd=self.root)
        self.assertEqual(json.loads(result.stdout), [['gpt-9-astra', 'high']])
        self.assertIn('第 2 行語法錯誤', result.stderr)

    def test_a_recorded_route_is_launched_whatever_the_settings_say_now(self):
        brief = self.root / 'row-1-x.brief.md'
        brief.write_text('- model: gpt-6.2-sol\n')
        saved = Path(f'{brief}.route.json')
        args = ('spawn', 'backend', '--recorded', '--name', 'me', '--tag', 'me-job', '--brief', str(brief))
        self.cli(*args, code=2)
        record = '[["gpt-6.2-sol", "high"], ["claude-opus-5-6", "low"]]'
        saved.write_text(record)
        for settings in ('[models]\nsol = "gpt-9-sol"\n', '[routes]\nbackend = ["opus high"]\n', 'broken'):
            self.models(settings)
            self.assertEqual(self.cli(*args)[8:11], ['gpt-6.2-sol', '-c', 'model_reasoning_effort="high"'])
            self.assertEqual(saved.read_text(), record)
        self.assertTrue(self.cli(*args, '--model', 'gpt-6.2-sol', '--effort', 'high', '--cap', 'high'))
        for other in (('--model', 'gpt-6.3-astra'), ('--effort', 'low'), ('--cap', 'medium')):
            with self.subTest(other):
                self.cli(*args, *other, code=2)
        self.switch(worker=False)
        self.cli(*args, code=2)
        saved.write_text('[["claude-opus-5-6", "low"], ["gpt-6.2-sol", "high"]]')
        self.assertIn('claude-opus-5-6', self.cli(*args))

    def test_empty_brief_is_refused_before_anything_launches(self):
        brief = self.root / 'empty.md'
        brief.write_text('')
        result = subprocess.run([sys.executable, str(SCRIPTS / 'spawn.py'), 'spawn', 'review', '--name', 'me',
                                 '--tag', 'me-review', '--brief', str(brief)],
                                env=self.env, text=True, capture_output=True, cwd=self.root)
        self.assertEqual((result.returncode, result.stdout), (2, ''))
        self.assertIn('empty.md is empty or not a file; write the task there before launching', result.stderr)
        self.assertFalse(Path(str(brief) + '.route.json').exists())

    def test_selection(self):
        for options, expected in [
            ('qa', 'gpt-6.1-terra medium'),
            ('advisor-codex', 'gpt-6.3-astra medium'),
            ('advisor-claude', 'claude-opus-5-6 high'),
            ('advisor-claude-unattended', 'claude-fable-5-2 medium'),
            ('backend --vendor claude --skill-model gpt-6.3-astra', 'claude-sonnet-5-6 medium'),
            ('backend-complex --vendor claude --complex-reason modules', 'claude-opus-5-6 medium'),
            ('review --vendor codex', 'gpt-6.3-astra medium'),
            ('review --vendor claude', 'claude-opus-5-6 medium'),
            ('security --vendor codex', 'gpt-6.1-sol medium'),
            ('mechanical --vendor claude', 'claude-sonnet-5-6 low'),
            ('review --skill-model gpt-6.2-sol', 'gpt-6.2-sol medium'),
            ('review --model gpt-special --skill-model gpt-6.2-sol', 'gpt-special medium'),
            ('analyst --unavailable', 'gpt-6.3-astra medium'),
            ('security --cap medium', 'claude-opus-5-6 medium'),
        ]:
            with self.subTest(options=options):
                self.assertEqual(json.loads(self.cli('plan', *options.split())[0])[0], expected.split())
        for options, expected in [
            ('backend', [['gpt-6.2-sol', 'medium'], ['claude-opus-5-6', 'medium'],
                         ['claude-opus-5-6', 'high'], ['gpt-6.3-astra', 'high'],
                         ['claude-fable-5-2', 'medium'], ['claude-fable-5-2', 'high']]),
            ('backend-complex --complex-reason interface', [['claude-opus-5-6', 'medium'], ['claude-opus-5-6', 'high'],
                                 ['gpt-6.3-astra', 'high'], ['claude-fable-5-2', 'medium'],
                                 ['claude-fable-5-2', 'high']]),
            ('backend --vendor codex', [['gpt-6.2-sol', 'medium'], ['gpt-6.3-astra', 'high']]),
            ('backend-complex --vendor codex --complex-reason unknown-cause', [['gpt-6.3-astra', 'high']]),
        ]:
            with self.subTest(options=options):
                self.assertEqual(json.loads(self.cli('plan', *options.split())[0]), expected)
        self.cli('plan', 'backend-complex', code=2)
        self.cli('plan', 'backend-complex', '--complex-reason', 'big', code=2)
        for reason in ['passkey', 'virtual-authenticator', 'expiry', 'revocation', 'unauthenticated']:
            self.assertEqual(json.loads(self.cli('plan', 'qa', '--qa', reason, '--vendor', 'codex')[0]),
                             [['gpt-6.1-sol', 'medium'], ['gpt-6.1-sol', 'high'], ['gpt-6.3-astra', 'medium']])
        self.cli('plan', 'review', '--skill-model', 'gpt-special', code=2)
        self.cli('plan', 'qa', '--vendor', 'claude', '--model', 'gpt-6.2-sol', code=2)

    def test_vendor_and_model_selection_reach_both_clients(self):
        for options, tool, model, level in [
            ('backend --skill-model gpt-6.3-astra --vendor claude', 'claude', 'claude-sonnet-5-6', 'medium'),
            ('security --cap low', 'claude', 'claude-opus-5-6', 'low'),
            ('qa --qa passkey', 'codex', 'gpt-6.1-sol', 'medium'),
            ('review --model gpt-custom --skill-model gpt-6.2-sol', 'codex', 'gpt-custom', 'medium'),
        ]:
            brief = self.root / (model + '.md')
            brief.write_text('task\n')
            lines = self.cli('spawn', *options.split(), '--name', 'me', '--tag', 'me-job',
                             '--brief', str(brief))
            self.assertEqual(lines[1], tool)
            flags = (['--effort', level, '--dangerously-skip-permissions'] if tool == 'claude'
                     else ['-c', f'model_reasoning_effort="{level}"', '--yolo'])
            self.assertEqual(lines[7:12], ['--model', model, *flags])
            task, *args = options.split()
            names = {'--vendor': 'VENDOR', '--cap': 'CAP', '--model': 'USER_MODEL',
                     '--qa': 'QA', '--skill-model': 'SKILL_MODEL'}
            prefix = [f'HCOM_TASK={task}', *(f'HCOM_{names[k]}={v}' for k, v in zip(args[::2], args[1::2]))]
            self.cli(script='spawn-guard.py', payload={'tool_input': {'command': [*prefix, 'hcom', *lines]}})

    def test_agy_gets_its_flag_only_when_host_guard_watches_it(self):
        brief = self.root / 'job.md'
        brief.write_text('task\n')
        launch = ['spawn', 'backend', '--vendor', 'agy', '--model', 'claude-opus-5-5',
                  '--name', 'me', '--tag', 'me-job', '--brief', str(brief)]
        head = ['1', 'antigravity', '--tag', 'me-job', '--go', '--name', 'me', '--model',
                'claude-opus-5-5', '--effort', 'medium']
        self.assertEqual(self.cli(*launch)[:12], [*head, '--hcom-prompt'])
        flags = ['--model', 'gemini-4-neon', '--dangerously-skip-permissions']
        self.env['EVENT'] = json.dumps({'data': {'snapshot': {'tool': 'antigravity',
                                                              'launch_args': flags}}})
        self.cli('resume', 'old', '--name', 'me', code=2)
        subprocess.run([sys.executable, str(SCRIPTS.parents[1] / 'host-guard/scripts/agy-hook.py'),
                        'install', '--config-dir', str(self.root / '.gemini/config')],
                       check=True, capture_output=True, env=self.env)
        self.assertEqual(self.cli(*launch)[:13],
                         [*head, '--dangerously-skip-permissions', '--hcom-prompt'])
        self.assertEqual(self.cli('resume', 'old', '--name', 'me'),
                         ['r', 'old', '--go', '--name', 'me', '--tag='])

    def test_agy_is_never_picked_without_a_model(self):
        sys.path.insert(0, str(SCRIPTS))
        self.addCleanup(sys.path.remove, str(SCRIPTS))
        from routing import ROUTES, TABLE, VENDORS, client, route, settings
        settings.cache_clear()
        self.addCleanup(settings.cache_clear)
        for task in ROUTES:
            with patch.dict(os.environ, self.env, clear=True):
                steps = route(task)
            for model, _ in steps:
                self.assertIn(client(model), VENDORS)
            self.cli('plan', task, '--vendor', 'agy', code=2)
        self.cli('plan', 'review', '--vendor', 'antigravity', '--skill-model', 'gpt-6.2-sol', code=2)
        self.assertNotIn('antigravity', TABLE)

    def test_hook(self):
        launch = """hcom 1 codex --model gpt-6.3-astra -c 'model_reasoning_effort="medium"' --yolo"""
        explicit = 'HCOM_USER_MODEL=gpt-6.3-astra ' + launch.replace('medium', 'low')
        self.cli(script='spawn-guard.py', payload={'tool_input': {'command': explicit}})
        for prefix, model, code in [
            ('HCOM_TASK=review ', 'gpt-6.3-astra', 0),
            ('HCOM_TASK=review ', 'gpt-6.2-sol', 2),
            ('', 'claude-opus-5-5', 2),
            ('', 'gpt-unlisted', 2),
            ('HCOM_USER_MODEL=gpt-unlisted ', 'gpt-unlisted', 0),
            ('HCOM_USER_MODEL=gpt-other ', 'gpt-unlisted', 2),
            ('HCOM_TASK=qa HCOM_QA=passkey ', 'gpt-6.1-terra', 2),
        ]:
            command = prefix + launch.replace('gpt-6.3-astra', model)
            self.cli(script='spawn-guard.py', payload={'tool_input': {'command': command}}, code=code)

    def test_resume_replays_saved_options_once_without_adding_permissions(self):
        for tool, flags in [
            ('codex', ['--model', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="medium"', '--yolo']),
            ('codex', ['--model', 'gpt-6.3-astra', '--sandbox', 'read-only']),
            ('claude', ['--model', 'claude-opus-5-5', '--effort', 'medium']),
            ('claude', ['--model', 'claude-opus-5-5', '--dangerously-skip-permissions']),
        ]:
            snapshot = dict(tool=tool, launch_args=json.dumps(flags))
            self.env['EVENT'] = json.dumps({'data': {'snapshot': snapshot}})
            self.assertEqual(self.cli('resume', 'old', '--name', 'me'),
                             ['r', 'old', '--go', '--name', 'me', '--tag='])
        self.env['EVENT'] = '{}'
        self.cli('resume', 'old', '--name', 'me', code=2)

    def quota(self, text):
        fake = self.root / 'lat-quota'
        fake.write_text('#!/bin/sh\n[ "$*" = --json ] || exit 2\nprintf "%s\\n" \'' + text + '\'\n')
        fake.chmod(0o700)

    def launch(self, *extra, tag='me-review'):
        brief = self.root / 'job.md'
        brief.write_text('Review')
        return subprocess.run([sys.executable, str(SCRIPTS / 'spawn.py'), 'spawn', 'review', '--name', 'me',
                               '--tag', tag, '--brief', str(brief), *extra],
                              env=self.env, text=True, capture_output=True, cwd=self.root)

    def accounts(self, *left, **vendors):
        return json.dumps(dict(stale=False, codex=dict(accounts=[
            dict(windows=[dict(remainingPercent=x)]) if isinstance(x, int) else x for x in left]),
            **{name: dict(accounts=[dict(windows=[dict(remainingPercent=x)])]) for name, x in vendors.items()}))

    def test_launch_on_a_vendor_nearly_out_of_quota_is_refused_with_a_way_out_that_has_room(self):
        low = dict(windows=[dict(remainingPercent=4), dict(remainingPercent=60)])
        self.quota(self.accounts(low, 7, claude=88))
        refused = self.launch()
        self.assertEqual((refused.returncode, refused.stdout), (2, ''))
        self.assertIn('codex has 7% of its quota left', refused.stderr)
        self.assertIn('Claude has 88% left', refused.stderr)
        self.assertIn('with --low-quota-ok', refused.stderr)
        self.assertEqual(self.launch('--low-quota-ok').returncode, 0)
        self.quota(self.accounts(0, claude=3))
        refused = self.launch()
        self.assertIn('Run the same command with --low-quota-ok', refused.stderr)
        self.assertNotIn('--vendor', refused.stderr)

    def test_the_account_in_use_decides_and_a_disabled_account_never_counts(self):
        spare = dict(state='disabled', windows=[dict(remainingPercent=37)])
        cooling = dict(state='cooling', windows=[dict(remainingPercent=100), dict(remainingPercent=0)])
        self.quota(self.accounts(cooling, cooling, cooling, spare, claude=84))  # every usable account spent, one disabled
        self.assertIn('codex has 0% of its quota left', self.launch().stderr)
        self.quota(self.accounts(dict(current=True, windows=[dict(remainingPercent=5)]), 90))
        self.assertIn('codex has 5% of its quota left', self.launch().stderr)
        self.quota(self.accounts(dict(current=True, windows=[dict(remainingPercent=50)]), 0))
        allowed = self.launch()
        # The tests run outside Herdr, which the launch says on a line of its own (#1049).
        said = allowed.stderr.replace('hcom-spawn: not inside Herdr; launching as before\n', '')
        self.assertEqual((allowed.returncode, said), (0, ''))

    def test_quota_never_blocks_when_an_account_has_room_or_the_reading_is_unusable(self):
        self.quota(self.accounts(0, dict(unreadable=True, windows=[]), 34))
        mixed = self.launch()
        self.assertEqual(mixed.returncode, 0)
        self.assertIn('Warning: 1 of 2 codex accounts are under 10%', mixed.stderr)
        stale = json.dumps(dict(stale=True, codex=dict(accounts=[dict(windows=[dict(remainingPercent=0)])])))
        for text in (stale, 'not json', '{}'):
            with self.subTest(text=text[:30]):
                self.quota(text)
                self.assertEqual(self.launch().returncode, 0)

    def test_only_codex_launches_check_quota(self):
        self.quota(self.accounts(90, claude=0, agy=0))
        fake = self.root / 'lat-quota'
        fake.write_text(fake.read_text().replace('\n', '\ntouch "$HOME/asked"\n', 1))
        for tag, extra in (('me-review', ('--vendor', 'claude')),
                           ('me-job', ('--vendor', 'antigravity', '--model', 'gemini-test'))):
            with self.subTest(extra[1]):
                allowed = self.launch(*extra, tag=tag)
                self.assertEqual(allowed.returncode, 0, allowed.stderr)
                self.assertNotIn('quota', allowed.stderr)
        self.assertFalse((self.root / 'asked').exists())

    def test_the_printed_claude_command_launches(self):
        self.quota(self.accounts(0, claude=88))
        for extra in (('--model', 'gpt-6.3-astra'), ('--skill-model', 'gpt-6.3-astra', '--effort', 'medium'), ()):
            with self.subTest(extra):
                refused = self.launch(*extra)
                self.assertEqual(refused.returncode, 2, refused.stderr)
                command = shlex.split(re.search(r'`([^`]+)`', refused.stderr)[1])
                self.assertEqual(command[:4], ['uv', 'run', '--no-project', 'python'])
                self.assertNotIn('--model', command)
                self.assertNotIn('--skill-model', command)
                again = subprocess.run([sys.executable, *command[4:]], env=self.env, text=True,
                                       capture_output=True, cwd=self.root)
                self.assertEqual(again.returncode, 0, again.stderr)
                self.assertEqual(again.stdout.split()[1], 'claude')

    def test_the_way_out_works_for_every_codex_route_and_effort(self):
        self.quota(self.accounts(0, claude=88))
        brief = self.root / 'job.md'
        brief.write_text('Review')
        table = json.loads((SCRIPTS / 'models.json').read_text())
        choices = [(task,) for task in table['routes'] if task not in ('qa-sol', 'backend-complex')]
        choices += [('backend-complex', '--complex-reason', table['complex_reasons'][0])]
        choices += [('qa', '--qa', scenario) for scenario in table['qa_sol']]
        tried = set()
        limits = [(), ('--cap', table['efforts'][0]), *(('--effort', level) for level in table['efforts'])]
        for choice, vendor, limit in itertools.product(choices, ((), ('--vendor', 'codex')), limits):
            extra = [*choice, *vendor, *limit]
            refused = subprocess.run([sys.executable, str(SCRIPTS / 'spawn.py'), 'spawn', *extra, '--name', 'me',
                                      '--tag', 'me-review', '--brief', str(brief)],
                                     env=self.env, text=True, capture_output=True, cwd=self.root)
            if 'codex has 0% of its quota left' not in refused.stderr:
                continue  # not a Codex route, or an effort it does not have
            with self.subTest(extra):
                words = shlex.split(re.search(r'`([^`]+)`', refused.stderr)[1])[5:]
                self.assertEqual(words[0], 'spawn')
                for key in ('--name', '--tag', '--brief'):
                    del words[words.index(key):words.index(key) + 2]
                self.assertEqual(self.cli('plan', *words[1:])[0][:10], '[["claude-')
                tried.add((choice[0], limit))
        self.assertGreater(len(tried), 15, tried)
