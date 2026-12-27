"""Dispatch CLI contracts adapted from local LAT dispatch and review-size tests."""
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

NEXT = Path(__file__).resolve().parents[2]


class Dispatch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='dispatch test ')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.work = self.root / 'work tree'
        self.work.mkdir()
        scripts = self.root / 'lat/scripts'
        scripts.mkdir(parents=True)
        for name in ('lat.py', 'lat_session.py', 'lat_links.py', 'lat_autostart.py', 'lat_duty.py',
                     'lat_ledger.py', '_journal.py', 'lat_dispatch*.py', 'lat_unattended_start.py',
                     'lat_ask.py', 'lat_ask_grants.py', 'lat_preauth.py', '_lat_common.py', 'lat_scope.py'):
            for source in (NEXT / 'lat/scripts').glob(name):
                shutil.copy(source, scripts)
        # The real lookup; only the background process is replaced.
        (scripts / 'lat_watch.py').write_text((NEXT / 'lat/scripts/lat_watch.py').read_text() + """
def ensure_running(record):
    Path(record['workspace'], 'watch').write_text(record['ledger'])
""")
        shutil.copytree(NEXT / 'hcom-spawn/scripts', self.root / 'hcom-spawn/scripts')
        self.cli = scripts / 'lat.py'
        self.env = dict(HOME=tmp.name, XDG_STATE_HOME=tmp.name, TMPDIR=tmp.name,
                        CODEX_THREAD_ID='sid', HCOM_INSTANCE_NAME='boss',
                        PATH=tmp.name + os.pathsep + os.defpath)
        for name, script in [('gh', '''
[ "$#" = 5 ] && [ "$*" = "issue view 897 --json body,state,labels,title" ] || exit 2
cat "$HOME/issue"
'''), ('hcom', r'''
[ "$*" = "list --json" ] && { cat "$HOME/agents"; exit; }
if [ "$1" = send ]; then
    [ -e "$HOME/refuse" ] && { echo "no such agent" >&2; exit 1; }
    printf '%s\n' "$@" >> "$HOME/sent"; exit
fi
[ "$#" = 3 ] && [ "$1" = events ] && [ "$2" = --last ] && [ "$3" = 1 ] && exit 0
[ "$#" = 14 ] && [ "$1" = 1 ] && [ "$3" = --tag ] && [ -n "$4" ] || exit 2
[ "$5 $6 $7 $8" = "--go --name $HCOM_INSTANCE_NAME --model" ] && [ -n "$9" ] || exit 2
[ "${13}" = --hcom-prompt ] && [ -n "${14}" ] || exit 2
case "$2 ${10} ${11} ${12}" in
    'codex -c model_reasoning_effort="medium" --yolo'|'claude --effort medium --dangerously-skip-permissions') ;;
    *) exit 2 ;;
esac
printf '%s\n' "$@" > "$HOME/launch"
echo "$CLAUDE_CONFIG_DIR$CODEX_HOME" > "$HOME/home"
''')]:
            tool = self.root / name
            tool.write_text('#!/bin/sh\n' + script)
            tool.chmod(0o755)
        (self.root / 'issue').write_text('{"body":"- [ ] pass"}')
        self.hcom_list(dict(name='boss', tool='codex', session_id='sid', status='active'))
        self.record = Path(self.run_cli('session', 'activate', '--integration-branch', 'main').strip())
        self.path = self.work / '.lat/v2/ledgers/sid-r1.json'

    def hcom_list(self, *agents):
        (self.root / 'agents').write_text(json.dumps(agents))

    def run_cli(self, *args, fail=False, data=''):
        result = subprocess.run([sys.executable, self.cli, *args], cwd=self.work,
                                env=self.env, input=data, capture_output=True, text=True)
        self.assertEqual(result.returncode == 0, not fail, (result.stdout, result.stderr))
        return result.stderr if fail else result.stdout

    def dispatch(self, *args, stage='qa', **kwargs):
        return self.run_cli('dispatch', '--ticket', '#897', '--stage', stage,
                            '--goal', 'Check delivery', '--skills', 'lat', *args, **kwargs)

    def test_brief_and_start(self):
        out = self.dispatch('--preflight', 'Check log', '--live-actions', 'One run',
                            '--files', 'a.py', '--visual-acceptance', 'mobile')
        row, = json.loads(self.path.read_text())['items']
        self.assertEqual(row['files'], ['a.py'])
        self.assertEqual(row['model'], 'gpt-6.1-terra')
        brief = Path(row['brief'])
        self.assertIn('--hcom-prompt', out)
        self.assertIn(str(brief), out)
        self.assertFalse((self.root / 'launch').exists())
        text = brief.read_text()
        for token in ('Check delivery', 'One run', 'Check log', 'mobile', 'lat',
                      'load-env.py', 'pd run', 'English', 'report --client codex --ledger',
                      'three failed', row['runs'], 'product state files'):
            self.assertIn(token, text)
        self.assertNotIn('only read', text.lower())
        # Counted attempts were spent on setup faults (retro #17, #417): the check comes first and failures count.
        self.assertIn('Run the preflight check before the first live action', text)
        self.assertIn('a failed setup attempt counts as a live action', text)
        for action in ('wait', 'alarm'):
            line, = [x for x in text.splitlines() if f'watch {action}' in x]
            words = shlex.split(line)
            self.assertEqual(words[4], str(self.cli))
            self.assertEqual(words[words.index('--workspace') + 1], str(self.work))
        self.run_cli('ledger', 'start', '1', '--ledger', self.path, '--by', 'worker')
        self.assertEqual(json.loads(self.path.read_text())['items'][0]['agent'], 'worker')

    def send_report(self, brief, name='worker'):
        """Run the report line of a brief exactly as the worker reads it."""
        line, = [x for x in Path(brief).read_text().splitlines() if ' report --client ' in x]
        words = shlex.split(line.replace('"$HCOM_INSTANCE_NAME"', name))
        self.assertEqual(words[:4], ['uv', 'run', '--no-project', 'python'])
        (self.root / 'sent').unlink(missing_ok=True)
        # The worker has its own session, whichever client it runs.
        env = {k: v for k, v in self.env.items() if not k.endswith(('THREAD_ID', 'SESSION_ID', 'CONVERSATION_ID'))}
        return subprocess.run([sys.executable, *words[4:]], cwd=self.root, env=env, capture_output=True, text=True)

    def sent(self):
        path = self.root / 'sent'
        return path.read_text().splitlines() if path.exists() else []

    def as_client(self, client):
        """Activate a controller of this client; return its session ID and hcom's entry for it."""
        sid = f'{client}-sid'
        key = dict(codex='CODEX_THREAD_ID', claude='CLAUDE_CODE_SESSION_ID', agy='ANTIGRAVITY_CONVERSATION_ID')[client]
        for other in ('CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID'):
            self.env.pop(other, None)
        self.env[key] = sid
        self.run_cli('session', 'activate', '--client', client)
        # hcom gives agy no session ID, only the transcript path that holds it.
        own = (dict(tool='antigravity', transcript_path=f'/x/brain/{sid}/log.jsonl') if client == 'agy'
               else dict(tool=client, session_id=sid))
        return sid, dict(own, status='listening')

    def test_reports_reach_a_renamed_controller_and_never_the_agent_that_took_its_name(self):
        for client in ('codex', 'claude', 'agy'):
            with self.subTest(client):
                sid, own = self.as_client(client)
                taker = dict(name='boss', tool=own['tool'], session_id='stranger', status='listening')
                ledger = self.work / f'.lat/v2/ledgers/{sid}-r1.json'
                self.hcom_list(taker, dict(own, name='team-newname', base_name='newname'))
                out = self.dispatch('--client', client)
                brief = Path(json.loads(ledger.read_text())['items'][0]['brief'])
                for name in ('boss', 'newname'):
                    self.assertNotIn(name, brief.read_text())
                line, = [x for x in out.splitlines() if 'spawn.py' in x]
                words = shlex.split(line)
                self.assertEqual(words[words.index('--name') + 1], 'newname')
                self.assertNotIn('boss', out)
                result = self.send_report(brief)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.sent(), ['send', '@team-newname', '--intent', 'inform', '--name', 'worker',
                                               '--', 'Summary and report path'])
                self.assertIn('@team-newname', result.stdout)
                # Renamed again after the brief was written.
                self.hcom_list(taker, dict(own, name='third'))
                self.assertEqual(self.send_report(brief).returncode, 0)
                self.assertEqual(self.sent()[1], '@third')
                for listed in ([taker], [taker, dict(own, name='third', status='inactive')], []):
                    self.hcom_list(*listed)
                    result = self.send_report(brief)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('NOT delivered', result.stderr)
                    self.assertIn(f'{client} session', result.stderr)
                    self.assertEqual(self.sent(), [])
                # Nor does a dispatch go out under the old name.
                self.hcom_list(taker)
                self.assertIn(f'{client} session', self.dispatch('--client', client, fail=True))
                self.assertEqual(len(json.loads(ledger.read_text())['items']), 1)

    def test_a_report_follows_a_handover_and_says_why_hcom_refused_it(self):
        self.dispatch()
        brief = json.loads(self.path.read_text())['items'][0]['brief']
        (self.root / 'refuse').touch()
        result = self.send_report(brief)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('no such agent', result.stderr)
        (self.root / 'refuse').unlink()
        (self.root / 'hcom-spawn/scripts/send.py').unlink()  # hcom-spawn not updated yet on this host
        self.assertEqual(self.send_report(brief).returncode, 0)
        self.assertEqual(self.sent()[1], '@boss')
        old = json.loads(self.record.read_text())
        self.record.write_text(json.dumps(dict(old, status='inactive', successor='heir', successor_session='sid2',
                                               successor_client='claude')))
        self.record.with_name('claude-sid2.json').write_text(json.dumps(
            dict(old, client='claude', session_id='sid2', agent='heir')))
        self.hcom_list(dict(name='boss', tool='codex', session_id='sid', status='listening'),
                       dict(name='heir-now', tool='claude', session_id='sid2', status='listening'))
        self.assertEqual(self.send_report(brief).returncode, 0)
        self.assertEqual(self.sent()[1], '@heir-now')

    def test_spec_review_keeps_its_own_grades(self):
        self.dispatch('--vendor', 'claude', stage='spec-review')
        text = Path(json.loads(self.path.read_text())['items'][-1]['brief']).read_text()
        self.assertIn('Severity calibration', text)
        self.assertNotIn('Scope: deliver', text)

    def test_an_unreadable_tracker_is_reported_once(self):
        (self.root / 'gh').write_text('#!/bin/sh\nexit 1\n')
        result = subprocess.run([sys.executable, self.cli, 'dispatch', '--ticket', '#897', '--stage', 'qa',
                                 '--goal', 'Check delivery', '--skills', 'lat'],
                                cwd=self.work, env=self.env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr.count('tracker unavailable'), 1, result.stderr)

    def test_the_brief_carries_the_ticket_acceptance_criteria_word_for_word(self):
        body = ('## 要做的\n- [ ] add the field\n\n## 驗收條件\n- [ ] updates within 2 seconds\n'
                '- [x] keeps the draft\n\n## 不做\n- [ ] no migration\n')
        (self.root / 'issue').write_text(json.dumps({'body': body}))
        self.dispatch(stage='impl')
        self.dispatch(stage='qa')
        for row in json.loads(self.path.read_text())['items']:
            text = Path(row['brief']).read_text()
            self.assertIn('The ticket decides', text)
            self.assertIn('\n1. updates within 2 seconds\n2. keeps the draft\n', text)
            self.assertNotIn('add the field', text)
            self.assertNotIn('no migration', text)
            self.assertNotIn('criteria', row)
        # A ticket without an acceptance heading: every checkbox counts.
        (self.root / 'issue').write_text(json.dumps({'body': '- [ ] one\n- [ ] two'}))
        self.dispatch(stage='review')
        self.assertIn('\n1. one\n2. two\n', Path(json.loads(self.path.read_text())['items'][-1]['brief']).read_text())

    def test_ui_files_need_visual_acceptance(self):
        for extra in ((), ('--visual-acceptance', 'none'), ('--visual-acceptance', '無')):
            with self.subTest(extra=extra):
                error = self.dispatch('--files', 'board/src/Panel.svelte', 'a.py', *extra, stage='impl', fail=True)
                self.assertIn('Panel.svelte is something the user sees', error)
                self.assertIn("--visual-acceptance '<what to look at>", error)
        self.assertFalse(self.path.exists() and json.loads(self.path.read_text())['items'])
        self.dispatch('--files', 'board/src/Panel.svelte', '--visual-acceptance',
                      '看面板文字列；對照 before.png；底部被切掉算錯', stage='impl')
        self.dispatch('--files', 'app/src/main/res/layout/panel.xml', '--visual-acceptance',
                      'unchanged: only an id attribute is renamed', stage='impl')
        # Reviewers read code; rows without UI files keep the default.
        self.dispatch('--files', 'board/src/Other.svelte', stage='review')
        self.dispatch('--files', 'server.py', stage='impl')

    def test_reactivate_in_original_workspace_and_restore_stop(self):
        self.run_cli('session', 'deactivate')
        self.work = self.root
        out = self.dispatch()
        self.assert_round(out)
        event = dict(session_id='sid', hook_event_name='Stop', last_assistant_message='DONE: done')
        reason = self.run_cli('session', 'hook', data=json.dumps(event))
        self.assertIn('unfinished row', json.loads(reason)['reason'])
        self.assertIn('sid-r2.json', self.dispatch())

    def assert_round(self, out):
        new = self.path.with_name('sid-r2.json')
        self.assertIn(str(new), out)
        self.assertEqual((self.path.parents[3] / 'watch').read_text(), str(new))
        self.assertEqual(json.loads(self.record.read_text())['status'], 'active')
        self.assertEqual(json.loads(self.path.read_text())['items'], [])

    def test_report_separates_observed_from_inferred(self):
        self.dispatch('--files', 'a.py', '--task', 'backend', stage='research')
        self.dispatch('--files', 'b.py', stage='qa')
        row, qa = json.loads(self.path.read_text())['items']
        self.assertIn('`## Observed`', Path(row['brief']).read_text())
        self.assertNotIn('## Observed', Path(qa['brief']).read_text())  # QA reports per requirement instead
        report = Path(row['brief'] + '.report.md')
        done = ('ledger', 'done', '1', '--ledger', self.path, '--by', 'worker', '--file', report)
        self.run_cli('ledger', 'start', '1', '--ledger', self.path, '--by', 'worker')
        report.write_text('The cache is stale, so the page is old.\n')
        self.assertIn("Add a '## Observed' heading", self.run_cli(*done, fail=True))
        report.write_text('## Observed\n- `curl -I /app.js`: 200, no cache header\n')
        self.assertIn("Add a '## Inferred' heading", self.run_cli(*done, fail=True))
        report.write_text('## Observed\n- `curl -I /app.js`: 200, no cache header\n\n## Inferred\nnone\n')
        self.run_cli(*done)
        self.assertEqual(json.loads(self.path.read_text())['items'][0]['status'], 'done')
        results = Path(qa['brief'] + '.report.md')
        results.write_text('| 1 | PASS | screenshot |\n')
        self.run_cli('ledger', 'start', '2', '--ledger', self.path, '--by', 'tester')
        self.run_cli('ledger', 'done', '2', '--ledger', self.path, '--by', 'tester', '--file', results,
                     '--qa-counts', '1', '0', '0')

    def test_direct_spawn_reactivates_but_plan_does_not(self):
        self.run_cli('session', 'deactivate')
        self.cli = self.root / 'hcom-spawn/scripts/spawn.py'
        self.run_cli('plan', 'review')
        self.assertEqual(json.loads(self.record.read_text())['status'], 'inactive')
        out = self.run_cli('spawn', 'review', '--name', 'boss', '--tag', 'boss-review',
                           '--brief', self.root / 'issue')
        self.assert_round(out)
        self.assertIn('--hcom-prompt', (self.root / 'launch').read_text())

    def test_direct_spawn_of_a_renamed_controller_reactivates_it(self):
        self.run_cli('session', 'deactivate')
        self.env['HCOM_INSTANCE_NAME'] = 'renamed'
        self.cli = self.root / 'hcom-spawn/scripts/spawn.py'
        args = ('spawn', 'review', '--name', 'renamed', '--tag', 'renamed-review', '--brief', self.root / 'issue')
        self.run_cli(*args)  # another agent that only inherited this session's variables
        self.assertEqual(json.loads(self.record.read_text())['status'], 'inactive')
        self.hcom_list(dict(name='team-renamed', base_name='renamed', tool='codex', session_id='sid', status='active'))
        self.assert_round(self.run_cli(*args))

    def test_vendor_calibration_isolation_and_runnable_launch(self):
        for vendor, tool in [('claude', 'CLAUDE_CONFIG_DIR'), ('codex', 'CODEX_HOME')]:
            self.env['TMPDIR'] = str(self.work / '.lat')
            out = self.dispatch('--vendor', vendor, '--isolate-home', stage='review')
            row = json.loads(self.path.read_text())['items'][-1]
            home = Path(row['client_home'])
            self.addCleanup(shutil.rmtree, home)
            self.assertNotIn('.lat', home.parts)
            self.assertIn(str(home), row['temp_paths'])
            text = Path(row['brief']).read_text()
            self.assertIn('Grades: 甲', text)
            self.assertNotIn('Severity calibration', text)
            self.assertIn('Scope: deliver', text)
            self.assertNotIn('product state files', text)
            if vendor == 'claude':
                self.assertIs(json.loads((home / 'settings.json').read_text())['promptSuggestionEnabled'], False)
            line, = [x for x in out.splitlines() if 'spawn.py' in x]
            words = shlex.split(line)
            self.assertEqual(words[:3], ['cd', str(self.work), '&&'])
            words = words[3:]
            # The worker keeps its own login: the clean home is named in the brief for its test clients.
            self.assertEqual(words[:4], ['uv', 'run', '--no-project', 'python'])
            self.assertIn(f'test clients you start: {tool}={home}. Set it on their command only', text)
            subprocess.run([sys.executable, *words[4:]], cwd=self.work, check=True,
                           env=self.env, capture_output=True)
            self.assertEqual((self.root / 'home').read_text().strip(), '')
            launch = (self.root / 'launch').read_text().splitlines()
            self.assertEqual(launch[1], vendor)
            self.assertEqual(launch[8], row['model'])
            self.assertIn(row['brief'], launch[-1])

    def test_the_worker_switch_decides_the_recorded_model_and_refuses_codex_before_a_row(self):
        (self.root / '.config/lat').mkdir(parents=True, exist_ok=True)
        (self.root / '.config/lat/codex-use.json').write_text('{"worker": false}')
        refusal = self.dispatch('--vendor', 'codex', stage='review', fail=True)
        self.assertIn('turned off for worker agents', refusal)
        self.assertFalse(self.path.exists() and json.loads(self.path.read_text())['items'])
        out = self.dispatch(stage='review')
        row, = json.loads(self.path.read_text())['items']
        self.assertEqual((row['model'], row['client']), ('claude-opus-5-6', 'claude'))
        line, = [x for x in out.splitlines() if 'spawn.py' in x]
        words = shlex.split(line)
        start = next(i for i, word in enumerate(words) if word.endswith('spawn.py'))
        subprocess.run([sys.executable, *words[start:]], cwd=self.work, check=True, capture_output=True,
                       **{'env': self.env})
        self.assertEqual((self.root / 'launch').read_text().splitlines()[8], row['model'])

    def test_a_dispatched_row_keeps_its_route_when_the_model_settings_change(self):
        settings = self.root / '.config/lat/models.toml'
        settings.parent.mkdir(parents=True, exist_ok=True)

        def launched(out):
            words = shlex.split([x for x in out.splitlines() if 'spawn.py' in x][0])
            start = next(i for i, word in enumerate(words) if word.endswith('spawn.py'))
            subprocess.run([sys.executable, *words[start:]], cwd=self.work, check=True, capture_output=True, env=self.env)
            return (self.root / 'launch').read_text().splitlines()[8:11]

        for vendor, alias, model, flags in (('claude', 'opus', 'claude-opus-5-6', ['--effort', 'medium']),
                                            ('codex', 'astra', 'gpt-6.3-astra', ['-c', 'model_reasoning_effort="medium"'])):
            with self.subTest(vendor):
                settings.unlink(missing_ok=True)
                out = self.dispatch('--skill-model', alias, stage='review')
                route = Path(json.loads(self.path.read_text())['items'][-1]['brief'] + '.route.json')
                self.assertEqual(json.loads(route.read_text())[0], [model, 'medium'])
                self.assertGreater(len(json.loads(route.read_text())), 1)
                newer = model + '-9'
                settings.write_text(f'[models]\n{alias} = "{newer}"\n')
                self.assertEqual(launched(out)[:len(flags) + 1], [model, *flags])
                again = self.dispatch('--skill-model', alias, stage='review')
                self.assertEqual(launched(again)[:len(flags) + 1], [newer, *flags])

    def test_dispatch_repeats_what_is_wrong_with_the_model_settings(self):
        settings = self.root / '.config/lat/models.toml'
        settings.parent.mkdir(parents=True, exist_ok=True)
        settings.write_text('[routes]\nreview = ["nope high"]\n')
        result = subprocess.run([sys.executable, self.cli, 'dispatch', '--ticket', '#897', '--stage', 'review',
                                 '--goal', 'Check', '--skills', 'lat'], cwd=self.work, env=self.env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr.count('[routes] review：沒有代號「nope」'), 1, result.stderr)
        self.assertEqual(json.loads(self.path.read_text())['items'][0]['model'], 'gpt-6.3-astra')

    def test_impl_on_a_branch_needs_its_own_worktree(self):
        refusal = self.dispatch('--branch', 'feature/x', stage='impl', fail=True)
        self.assertIn('`git worktree add PATH feature/x`', refusal)
        self.assertIn('pass --worktree PATH', refusal)
        self.assertIn('or pass the main checkout itself as --worktree', refusal)
        self.assertEqual(json.loads(self.path.read_text())['items'], [])
        self.dispatch('--branch', 'feature/x', '--worktree', self.work, stage='impl')
        self.dispatch('--branch', 'feature/x', stage='qa')

    def test_ports_the_system_hands_out_are_refused_and_ports_in_use_warn(self):
        import socket
        low = int(Path('/proc/sys/net/ipv4/ip_local_port_range').read_text().split()[0])
        refusal = self.dispatch('--owned-resources', f'Compose project x, ports {low + 10}-{low + 19}', fail=True)
        self.assertIn(f'Port {low + 10}-{low + 19} lies in {low}-', refusal)
        self.assertIn("--owned-resources 'ports 18100-18109'", refusal)
        self.assertEqual(json.loads(self.path.read_text())['items'], [])
        with socket.socket() as probe:
            port = next(p for p in range(low - 200, low) if probe.connect_ex(('127.0.0.1', p)))
        with socket.socket() as server:
            server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            server.bind(('127.0.0.1', port))
            server.listen()
            environment = self.env
            result = subprocess.run([sys.executable, self.cli, 'dispatch', '--ticket', '#897', '--stage', 'qa',
                                     '--goal', 'Check', '--skills', 'lat', '--owned-resources',
                                     f'ticket #{low + 5}, port {port - 1}-{port + 1}'],
                                    cwd=self.work, env=environment, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f'Warning: port {port} in {port - 1}-{port + 1} is already listening', result.stderr)
        self.assertEqual(len(json.loads(self.path.read_text())['items']), 1)

    def test_dispatch_reserves_before_launch_and_skips_impl_sizing(self):
        out = self.dispatch('--files', 'a.py', '--base-commit', 'HEAD', stage='impl')
        self.assertNotIn('Recommended reviewers', out)
        self.assertIn('Overlapping', self.dispatch('--files', './a.py', stage='impl', fail=True))
        self.assertEqual(len(json.loads(self.path.read_text())['items']), 1)
        self.run_cli('ledger', 'cancel', '1', '--reason', 'replaced')
        self.dispatch('--files', 'a.py', stage='impl')

    def test_tiny_dispatch_of_a_normal_flow_ticket_leaves_nothing_behind(self):
        self.dispatch()
        runs = self.work / '.lat/runs/issue-897'
        before = json.loads(self.path.read_text()), sorted(runs.iterdir())
        self.assertIn('without --tiny', self.dispatch('--tiny', stage='impl', fail=True))
        self.assertEqual((json.loads(self.path.read_text()), sorted(runs.iterdir())), before)


    def test_refused_dispatch_prints_no_row_number(self):
        self.dispatch('--files', 'a.py', stage='impl')
        result = subprocess.run([sys.executable, self.cli, 'dispatch', '--ticket', '#897', '--stage', 'impl',
                                 '--goal', 'Second', '--skills', 'lat', '--files', 'a.py'],
                                cwd=self.work, env=self.env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn('Overlapping', result.stderr)
        self.assertNotRegex(result.stdout, r'(?m)^\d+$')
        self.assertRegex(self.dispatch('--files', 'b.py', stage='impl'), r'(?m)^2$')

    def test_quota_refusal_of_a_row_prints_a_way_out_that_works(self):
        quota = dict(stale=False, codex=dict(accounts=[dict(windows=[dict(remainingPercent=0)])]),
                     claude=dict(accounts=[dict(windows=[dict(remainingPercent=80)])]))
        (self.root / 'lat-quota').write_text(f"#!/bin/sh\nprintf '%s' '{json.dumps(quota)}'\n")
        (self.root / 'lat-quota').chmod(0o755)

        def run(command):
            words = shlex.split(command)
            self.assertEqual(words[:4], ['uv', 'run', '--no-project', 'python'])
            return subprocess.run([sys.executable, *words[4:]], cwd=self.work, env=self.env,
                                  capture_output=True, text=True)

        def spawn_line(out):
            return out.strip().splitlines()[-1].split(' && ', 1)[1]

        args = ('--files', 'a.py')
        refused = run(spawn_line(self.dispatch(*args, '--model', 'gpt-6.3-astra', stage='impl')))
        self.assertEqual(refused.returncode, 2, refused.stderr)
        self.assertIn('dispatch command again with --vendor claude and without --model, --skill-model or --effort', refused.stderr)
        cancelled = run(re.search(r'`([^`]+ ledger cancel [^`]+)`', refused.stderr)[1])
        self.assertEqual(cancelled.returncode, 0, cancelled.stderr)
        again = run(spawn_line(self.dispatch(*args, '--vendor', 'claude', stage='impl')))
        self.assertEqual(again.returncode, 0, again.stderr)
        first, second = json.loads(self.path.read_text())['items']
        self.assertEqual((first['status'], second['client']), ('cancelled', 'claude'))
        self.assertTrue(second['model'].startswith('claude-'))

    def test_large_impl_ticket_warns_and_complex_needs_reason(self):
        def run(*args, stage='impl'):
            return subprocess.run([sys.executable, self.cli, 'dispatch', '--ticket', '#897',
                                   '--stage', stage, '--goal', 'Build', '--skills', 'lat', *args],
                                  cwd=self.work, env=self.env, capture_output=True, text=True)
        (self.root / 'issue').write_text(json.dumps({'body': '- [ ] a\n' * 7}))
        result = run('--files', 'a.py')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('7 acceptance items', result.stderr)
        self.assertNotIn('acceptance items', run('--files', 'b.py', stage='qa').stderr)
        (self.root / 'issue').write_text(json.dumps({'body': '- [ ] a\n' * 6}))
        self.assertNotIn('acceptance items', run('--files', 'c.py').stderr)
        refused = run('--files', 'd.py', '--task', 'backend-complex')
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn('--complex-reason', refused.stderr)
        self.assertEqual(run('--files', 'e.py', '--task', 'backend-complex',
                             '--complex-reason', 'modules').returncode, 0)

    def test_review_sizing_from_committed_diff(self):
        def git(*args):
            return subprocess.check_output(['git', '-c', 'user.name=t', '-c', 'user.email=t@t',
                                            *args], cwd=self.work, env=self.env, text=True).strip()
        git('init', '-q')
        git('commit', '--allow-empty', '-qm', 'base')
        base = git('rev-parse', 'HEAD')
        for name in ('README.md', 'app.test.ts', 'test_a.py'):
            (self.work / name).write_text('test\n' * 300)
        for count, expected in ((60, 1), (61, 2)):
            (self.work / 'app.py').write_text('pass\n' * count)
            git('add', 'README.md', 'app.test.ts', 'test_a.py', 'app.py')
            git('commit', '-qm', 'feature')
            out = self.dispatch('--base-commit', base, stage='review')
            self.assertIn(f'Recommended reviewers: {expected}', out)
        self.assertIn('base', self.dispatch('--base-commit', 'missing', stage='review', fail=True))
        self.assertEqual(len(json.loads(self.path.read_text())['items']), 2)

    def test_session_card_reopens_and_preserves_integration_branch(self):
        self.run_cli('session', 'deactivate')
        add = ('ledger', 'add', '--ticket', '897', '--stage', 'qa')
        self.run_cli(*add, '--recover', '1', fail=True)
        self.assertEqual(json.loads(self.record.read_text())['status'], 'inactive')
        self.assert_round(self.run_cli(*add))
        doc = json.loads(self.path.with_name('sid-r2.json').read_text())
        self.assertEqual(doc['integration_branch'], 'main')
        self.assertEqual(doc['items'][0]['ticket'], '897')

    def test_tiny_briefs_print_the_confirmation_line_and_normal_briefs_do_not(self):
        self.dispatch('--files', 'a.py', stage='impl')
        self.run_cli('ledger', 'cancel', '1', '--reason', 'replaced')
        self.dispatch(stage='review')
        self.dispatch('--tiny', '--files', 'a.py', stage='impl')
        self.dispatch(stage='review')
        rows = json.loads(self.path.read_text())['items']
        line = (f'ledger review-result --row 3 --ledger {shlex.quote(str(self.path))} '
                '--reviewer "$HCOM_INSTANCE_NAME" --clean --tiny-confirm\n')
        briefs = [Path(row['brief']).read_text() for row in rows]
        self.assertEqual([line in text for text in briefs], [False, False, True, True])
        self.assertIn(f'the controller runs ledger leave-tiny 3 --ledger {shlex.quote(str(self.path))} --reason WHY', briefs[3])

    def test_explicit_ledger_does_not_reactivate(self):
        self.run_cli('session', 'deactivate')
        self.run_cli('ledger', 'add', '--ticket', '897', '--stage', 'qa', '--ledger', self.path)
        self.assertEqual(json.loads(self.record.read_text())['status'], 'inactive')
        self.assertFalse((self.work / 'watch').exists())
