"""Run the board's configured command against disposable sessions and a stub HCOM."""
import json
import os
import shlex
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timezone

LAT = Path(__file__).resolve().parents[1]
HELPER = LAT / 'herdr-panel/lat_panel.py'


class Board(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = dict(HOME=tmp.name, XDG_STATE_HOME=tmp.name, XDG_CONFIG_HOME=tmp.name,
                        CODEX_THREAD_ID='sid', HCOM_INSTANCE_NAME='orch',
                        HERDR_PLUGIN_CONFIG_DIR=str(self.root / 'plugin'),
                        HERDR_PLUGIN_STATE_DIR=str(self.root / 'state'),
                        PATH=tmp.name + os.pathsep + os.defpath)
        shim = self.root / 'hcom'
        shim.write_text("""#!/bin/sh
if test "$#" = 2 && test "$1 $2" = "list --json"; then cat "$HOME/hcom-list.json"; exit; fi
test "$#" = 9 && test "$1 $3 $4 $5 $6 $7 $8" = "send --from lat-panel --intent inform --json --" || exit 91
name="${2#@}"
grep -q "\\"name\\": \\"$name\\"" "$HOME/hcom-list.json" || { echo "No active agent for $2" >&2; exit 1; }
case "$9" in "Questions file changed: $HOME/.lat/questions/orch.md."*) ;; *) exit 92 ;; esac
echo "{\\"delivered_to\\":[\\"$name\\"]}"
""")
        shim.chmod(0o755)
        listing = self.root / "agents.json"
        listing.write_text('[{"name":"orch"}]')
        self.env["LAT_LEDGER_HCOM_LIST"] = str(listing)
        self.opts = [f'--workspace={self.root}', '--session-id=sid', '--seconds=7.5']
        self.cli(LAT / 'scripts/lat.py', 'session', 'activate')
        self.path = self.root / '.lat/v2/ledgers/sid-r1.json'

    def cli(self, entry, *args, data='', code=0):
        result = subprocess.run([sys.executable, entry, *args], env=self.env, cwd=self.root,
                                input=data, text=True, capture_output=True)
        self.assertEqual(result.returncode, code, (args, result.stderr, result.stdout))
        return result.stdout

    def board(self, *args, helper=HELPER, code=0):
        return json.loads(self.cli(helper, 'board', *args, code=code))

    def test_chain_and_embedded_card(self):
        self.cli(LAT / 'scripts/lat.py', 'ledger', 'add', '--ticket=903', '--stage=impl',
                 '--model=sample', '--live-actions=zero', '--files', 'one.py')
        self.path.write_text('{}')
        [result] = self.board('ledger', *self.opts)['ledgers']
        self.assertEqual(result['status'], 'ok', result)
        ledger = result['ledger']
        # What the board watches holds every file a write renews.
        renewed = {str(self.path.with_suffix(suffix)) for suffix in ('.json', '.delta', '.delta-tip')}
        self.assertLessEqual({*renewed, str(self.path.with_suffix('.delta-recovery'))}, set(result['files']))
        self.assertTrue(all(map(os.path.exists, renewed)))
        self.assertEqual(ledger['tickets'][0]['items'], [1])
        row = ledger['items'][0]
        self.assertEqual((row['settings_text'], row['live_actions']), ('sample', 'zero'))
        self.assertIn('zero', row['progress'])
        self.assertIn('one.py', row['progress'])
        log = self.path.with_suffix('.delta')
        log.write_text(log.read_text().replace('sample', 'forged'))
        [bad] = self.board('ledger', *self.opts)['ledgers']
        self.assertEqual(bad['status'], 'error')
        self.assertNotIn('ledger', bad)

    def test_rounds_and_reread(self):
        self.cli(LAT / 'scripts/lat.py', 'session', 'deactivate')
        self.cli(LAT / 'scripts/lat.py', 'session', 'activate')
        rounds = self.board('ledger-rounds', *self.opts)
        self.assertEqual(rounds['current']['round'], 2)
        [first] = rounds['earlier']
        self.assertEqual((first['ledger_path'], first['status']), (str(self.path), 'ok'))
        known = self.board('ledger-rounds', *self.opts, f'--known={self.path}')
        self.assertEqual(known['earlier'][0]['status'], 'known')
        self.cli(LAT / 'scripts/lat.py', 'ledger', 'add', '--ticket=903', '--stage=impl')
        self.cli(LAT / 'scripts/lat.py', 'ledger', 'start', '1', '--eta=+5m')
        [current] = self.board('ledger', *self.opts)['ledgers']
        self.assertEqual(current['ledger']['items'][0]['status'], 'in_progress')
        self.cli(LAT / 'scripts/lat.py', 'ledger', 'review-result', '--row=1',
                 '--reviewer=peer', '--finding=甲:problem')
        [updated] = self.board('ledger', *self.opts)['ledgers']
        self.assertEqual(updated['ledger']['problems'][0]['description'], 'problem')
        self.cli(LAT / 'scripts/lat.py', 'ledger', 'problem', '--row=1', '--finding=乙:data')
        [updated] = self.board('ledger', *self.opts)['ledgers']
        stages = updated['ledger']['tickets'][0]['findings']['stages']
        for counts in (stages, updated['ledger']['finding_summary']):
            self.assertEqual({v['stage']: v['count'] for v in counts}, {'review': 1, 'impl': 1})

    def test_ticket_state_follows_git_and_deploy_history(self):
        def git(*args):
            return subprocess.check_output(['git', *args], cwd=self.root, env=self.env, text=True).strip()

        git('init', '-q', '-b', 'dev')
        git('config', 'user.name', 'Fixture')
        git('config', 'user.email', 'fixture@example.invalid')
        git('commit', '-qm', 'base', '--allow-empty')
        git('switch', '-qc', 'topic')
        git('commit', '-qm', 'delivery', '--allow-empty')
        sha = git('rev-parse', 'HEAD')
        git('switch', '-q', 'dev')
        self.cli(LAT / 'scripts/lat.py', 'session', 'deactivate')
        self.cli(LAT / 'scripts/lat.py', 'session', 'activate', '--integration-branch=dev')
        for args in (['add', '--ticket=#894', '--stage=impl', '--evidence=commit', '--branch=topic', '--model=sample'],
                     ['start', '1', '--eta=+30m'],
                     ['review-result', '--row=1', '--reviewer=peer', '--finding=丙:edge', '--final'],
                     ['done', '1', '--commit', sha]):
            self.cli(LAT / 'scripts/lat.py', 'ledger', *args)
        for state in ('done', 'merged', 'deployed'):
            if state == 'merged':
                git('merge', '-q', '--no-ff', '--no-edit', 'topic')
            if state == 'deployed':
                (self.root / '.lat/deploy-history.jsonl').write_text(json.dumps(dict(
                    action='deploy-prod', result='succeeded', commit=git('rev-parse', 'HEAD'))))
            [result] = self.board('ledger', *self.opts)['ledgers']
            self.assertEqual(result['status'], 'ok', result)
            [ticket] = result['ledger']['tickets']
            self.assertEqual(ticket['state'], state)
            self.assertTrue(ticket['times'] and ticket['now'])

    def test_data_of_removed_lat_versions_is_passed_by(self):
        """A v1 session record, ledger, grant and binding stay on disk and show nothing (#962)."""
        files = {'sessions/old.json': dict(session_id='old', client='codex', status='active', hcom_name='gone',
                                           workspace=str(self.root), ledger_path=str(self.root / '.lat/ledgers/old-r1.json'),
                                           decisions_path=str(self.root / '.lat/decisions'), history=[]),
                 'ledgers/old-r1.json': dict(version=1, items=[]), 'unattended/old-r1.json': dict(versions=[])}
        for name, value in files.items():
            path = self.root / '.lat' / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(value))
        (self.root / '.lat/questions-gone.md').write_text('## Old\nD0 · r1 · 待答\n\n答覆：\n\n- [ ] 送出\n')
        for sid, name in (('old', 'gone'), ('sid', 'orch')):
            self.cli(HELPER, 'bind', '--hcom-name', name, '--client=codex', self.opts[0], f'--session-id={sid}',
                     '--herdr-workspace=w', '--herdr-tab=t', '--herdr-pane=p')
        self.assertEqual([c['hcom_name'] for c in self.board('list')['controllers']], ['orch'])
        opts = [self.opts[0], '--session-id=old', self.opts[2]]
        self.assertEqual(self.board('ledger', *opts)['ledgers'], [dict(session_id='old', status='none')])
        rounds = self.board('ledger-rounds', *opts)
        self.assertEqual((rounds['status'], rounds['earlier']), ('ok', []))
        [status] = self.board('unattended', *opts)['unattended']
        self.assertEqual((status['status'], status['state']), ('ok', 'none'))
        self.assertEqual(self.board('review', *opts)['path'], None)
        [entry] = self.board('answered', self.opts[0], '--hcom-name=gone')['files']
        self.assertEqual((entry['questions'], entry['error']), ([], None))
        self.assertEqual(self.board('unattended-grant', *opts, '--', 'close', '--reason=off', code=1)['status'], 'refused')
        bindings = self.root / 'plugin/bindings.json'
        bindings.write_text(json.dumps(dict(bindings={'/work': dict(hcom_name='gone')})))
        self.assertEqual(self.board('list')['controllers'], [])

    def test_worktree_uses_its_own_repository_for_merge_and_deploy(self):
        self.check_worktree_repository()

    def test_worktree_repository_with_git_before_path_format(self):
        # Git 2.30 (Debian 11) prints an unknown --path-format option back on stdout.
        shim = self.root / 'git'
        shim.write_text(f"""#!/bin/sh
for arg; do
  shift
  if [ "$arg" = --path-format=absolute ]; then echo "$arg"; else set -- "$@" "$arg"; fi
done
exec {shlex.quote(shutil.which('git'))} "$@"
""")
        shim.chmod(0o755)
        self.check_worktree_repository()

    def check_worktree_repository(self):
        repo = self.root / 'other'
        repo.mkdir()
        def git(*args):
            return subprocess.check_output(['git', *args], cwd=repo, env=self.env, text=True).strip()
        git('init', '-q', '-b', 'main')
        git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
            'commit', '-qm', 'delivery', '--allow-empty')
        sha = git('rev-parse', 'HEAD')
        entry = LAT / 'scripts/lat.py'
        self.cli(entry, 'ledger', 'add', '--ticket=903', '--stage=impl', '--worktree', repo,
                 '--evidence=commit')
        self.cli(entry, 'ledger', 'start', '1')
        self.cli(entry, 'ledger', 'review-result', '--row=1', '--reviewer=peer', '--clean', '--final')
        self.cli(entry, 'ledger', 'done', '1', '--commit', sha)
        (repo / '.lat').mkdir()
        (repo / '.lat/deploy-history.jsonl').write_text(json.dumps(
            dict(action='deploy-prod', result='succeeded', commit=sha)))
        [result] = self.board('ledger', *self.opts)['ledgers']
        self.assertEqual(result['ledger']['tickets'][0]['state'], 'deployed')

    def test_ask_answer_and_grant(self):
        bound = self.cli(HELPER, 'bind', '--hcom-name=orch', '--client=codex', *self.opts[:2],
                         '--herdr-workspace=w', '--herdr-tab=t', '--herdr-pane=p')
        bound = json.loads(bound)['binding']
        (self.root / 'hcom-list.json').write_text(json.dumps(
            [dict(name='orch', tool='codex', session_id=bound['session_id'], status='listening')]))
        path = bound['questions_path']
        decisions = self.root / '.lat/decisions'
        self.cli(LAT / 'scripts/lat.py', 'ask', '--subject=delete-user-data', '--category=other',
                 data='## 繼續嗎？\n\nA. 好\nB. 不要\n')
        def answer():
            [controller] = self.board('list')['controllers']
            question = next(q for q in controller['questions'] if q['id'] == key)
            reply = self.board('answer', f'--questions={path}', f'--id={key}', '--revision=1',
                               '--expected-section-sha256=' + question['section_sha256'], '--select=1')
            self.assertTrue(reply['notified'], reply)
            self.assertIn('- status: answered', (decisions / f'{key}.md').read_text())
        key = 'D1'
        answer()
        [question] = self.board('questions', f'--questions={path}')['questions']
        self.assertEqual(question['status'], 'recorded')
        [manual] = self.board('unattended', *self.opts)['unattended']
        self.assertEqual(manual['state'], 'none')
        entry = LAT / 'scripts/lat.py'
        self.cli(entry, 'unattended', 'request', '--goal=test', '--done=ok',
                 '--scope=sample', '--max-hours=1')
        key = 'D2'
        answer()
        self.cli(entry, 'unattended', 'create', '--evidence=D2')
        [active] = self.board('unattended', *self.opts)['unattended']
        self.assertEqual(active['version']['goal'], 'test')
        self.assertEqual(active['state'], 'active')
        self.assertEqual(active['settings']['max_hours']['value'], 1)
        self.board('unattended-grant', *self.opts, '--', 'close', '--reason=off')
        self.assertEqual(self.board('unattended', *self.opts)['unattended'][0]['state'], 'none')

    def form(self, opts, sid, op):
        log = self.root / 'lat/board/sent-log.jsonl'
        log.parent.mkdir(parents=True, exist_ok=True)
        request = dict(kind='unattended-request', id=op, controllerId=sid, op=op,
                       time=datetime.now(timezone.utc).isoformat(), goal=op, done=['ok'],
                       scope=dict(ticket_confirmation=False, assume_defaults=False,
                                  prototype_decide=True), maxHours=2)
        log.write_text(json.dumps(request) + '\n')
        source = 'board-form' if op == 'create' else 'user-edit'
        args = ['unattended-grant', *opts, '--', op, f'--goal={op}', '--done=ok',
                '--scope', 'prototype', '--max-hours=2', f'--source={source}']
        refused = self.board(*args, '--evidence=board-action:missing', code=1)
        self.assertEqual(refused['status'], 'refused')
        self.board(*args, f'--evidence=board-action:{op}')

    def test_scheduled_grant_uses_active_version_and_board_evidence(self):
        main = self.root / 'main'
        main.mkdir()
        for args in (['init', '-q'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
                                      'commit', '-qm', 'init', '--allow-empty'],
                     ['worktree', 'add', '-q', '--detach', str(self.root / 'linked')]):
            subprocess.run(['git', *args], cwd=main, env=self.env, check=True)
        self.root = self.root / 'linked'
        self.env.update(LAT_BOARD_STATE_DIR=str(self.root / 'board'), HCOM_INSTANCE_NAME='auto-t-run-boss',
                        CODEX_THREAD_ID='scheduled')
        (Path(self.env['HOME']) / 'hcom-list.json').write_text(
            json.dumps([dict(name='auto-t-run-boss', session_id='scheduled')]))
        self.cli(LAT / 'scripts/lat.py', 'session', 'activate')
        tool = LAT / 'scripts/lat-unattended.py'
        cmd = ('create', '--source', 'board-task', '--evidence', 'board-task:run')
        board = self.root / 'board'
        (board / 'automation').mkdir(parents=True)
        task = dict(goal='Check', done=['Done'], scope=dict(ticket_confirmation=True))
        settings = dict(task, maxHours=2)
        save = dict(kind='automation-task-save', id='saved', taskId='t', unattended=settings)
        run = dict(settings, kind='unattended-task-run', id='run', taskId='t', tag='auto-t-run',
                   save='saved', time=datetime.now(timezone.utc).isoformat())
        (board / 'sent-log.jsonl').write_text(json.dumps(save) + '\n' + json.dumps(run) + '\n')
        file = board / 'automation/t.json'
        file.write_text(json.dumps(dict(limitMinutes=180, agent=dict(unattended=task))))
        self.cli(tool, *cmd, code=1)
        file.write_text(json.dumps(dict(limitMinutes=90, agent=dict(unattended=task))))
        self.cli(tool, *cmd)
        result = json.loads(self.cli(LAT / 'scripts/lat.py', 'unattended', 'status'))
        self.assertEqual(result['version']['stop']['max_hours'], 2)
        self.assertEqual(result['version']['source'], 'board-task')
        self.cli(tool, *cmd, code=1)
        self.assertFalse((self.root / '.lat/unattended').exists())
        self.cli(LAT / 'scripts/lat.py', 'session', 'deactivate')
        self.cli(LAT / 'scripts/lat.py', 'session', 'activate')
        self.cli(tool, *cmd, code=1)
        self.assertIsNone(json.loads(self.cli(LAT / 'scripts/lat.py', 'unattended', 'status'))['version'])
        self.cli(LAT / 'scripts/lat.py', 'session', 'deactivate')
        self.root = main
        self.cli(LAT / 'scripts/lat.py', 'session', 'activate')
        self.cli(tool, *cmd, code=1)
        self.assertIsNone(json.loads(self.cli(LAT / 'scripts/lat.py', 'unattended', 'status'))['version'])

    def test_board_task_grant_reads_flat_and_versioned_schedules(self):
        board = self.root / 'board'
        (board / 'automation').mkdir(parents=True)
        self.env['LAT_BOARD_STATE_DIR'] = str(board)
        tool = LAT / 'scripts/lat-unattended.py'
        cases = (
            ('daily-capped', dict(type='daily'), 2),
            ('hourly', dict(type='hourly', minute=5), None),
            ('hourly-capped', dict(type='hourly', minute=5), 2),
            ('unknown-version', dict(type='daily'), 3),
        )
        for task_id, schedule, version in cases:
            with self.subTest(task=task_id):
                self.env['CODEX_THREAD_ID'] = task_id
                tag = f'auto-{task_id}-run'
                (self.root / 'hcom-list.json').write_text(json.dumps([
                    dict(name=f'{tag}-orch', base_name='orch', session_id=task_id)
                ]))
                self.cli(LAT / 'scripts/lat.py', 'session', 'activate')
                grant = dict(goal='Check', done=['Done'], scope=dict(ticket_confirmation=True))
                fields = dict(grant, maxHours=2)
                save = dict(kind='automation-task-save', id='saved', taskId=task_id, unattended=fields)
                run = dict(fields, kind='unattended-task-run', id=task_id, taskId=task_id, tag=tag,
                           save='saved', time=datetime.now(timezone.utc).isoformat())
                (board / 'sent-log.jsonl').write_text(json.dumps(save) + '\n' + json.dumps(run) + '\n')
                file = board / f'automation/{task_id}.json'
                cmd = ('create', '--source', 'board-task', '--evidence', f'board-task:{task_id}')
                task = dict(id=task_id, schedule=schedule, limitMinutes=90, agent=dict(unattended=grant))
                if schedule['type'] == 'daily':
                    task['time'] = '10:05'
                if version is not None:
                    task.update(maxRuns=3, runLimit=dict(cycle='one', since=0, used=1))
                if version == 3:
                    # The outer fields match too, so ignoring the version would grant authorization.
                    file.write_text(json.dumps(dict(task, version=version, task=task)))
                    self.assertIn('has no readable unattended grant', self.run_failing(tool, *cmd))
                    continue

                for minutes in (180, 90):
                    saved_task = dict(task, limitMinutes=minutes)
                    payload = saved_task if version is None else dict(version=version, task=saved_task)
                    file.write_text(json.dumps(payload))
                    if minutes == 180:
                        self.assertIn('changed after the board save', self.run_failing(tool, *cmd))
                    else:
                        self.cli(tool, *cmd)
                result = json.loads(self.cli(LAT / 'scripts/lat.py', 'unattended', 'status'))['version']
                self.assertEqual(result['source'], 'board-task')
                self.assertEqual(result['goal'], grant['goal'])
                self.assertEqual(result['stop']['max_hours'], 2)

    def test_board_task_grant_accepts_the_short_name_of_a_tagged_controller(self):
        # #934: HCOM gives a tagged controller HCOM_INSTANCE_NAME=livaro; the session record keeps
        # the short name while the board run names the tag. The full name comes from HCOM's list
        # entry of this session, whatever HCOM_TAG the caller sets.
        self.env.update(LAT_BOARD_STATE_DIR=str(self.root / 'board'), HCOM_INSTANCE_NAME='livaro',
                        HCOM_TAG='auto-t-run', CODEX_THREAD_ID='tagged')
        listed = self.root / 'hcom-list.json'
        entry = lambda tag, sid='tagged': dict(name=f'{tag}-livaro', base_name='livaro', tag=tag,
                                               session_id=sid)
        self.cli(LAT / 'scripts/lat.py', 'session', 'activate')
        board = self.root / 'board'
        (board / 'automation').mkdir(parents=True)
        task = dict(goal='Check', done=['Done'], scope=dict(ticket_confirmation=True))
        settings = dict(task, maxHours=2)
        save = dict(kind='automation-task-save', id='saved', taskId='t', unattended=settings)
        run = dict(settings, kind='unattended-task-run', id='run', taskId='t', tag='auto-t-run',
                   save='saved', time=datetime.now(timezone.utc).isoformat())
        (board / 'sent-log.jsonl').write_text(json.dumps(save) + '\n' + json.dumps(run) + '\n')
        (board / 'automation/t.json').write_text(
            json.dumps(dict(limitMinutes=90, agent=dict(unattended=task))))
        tool = LAT / 'scripts/lat-unattended.py'
        cmd = ('create', '--source', 'board-task', '--evidence', 'board-task:run')
        listed.write_text(json.dumps([entry('auto-other'), entry('auto-t-run', sid='someone-else')]))
        self.assertIn('tagged auto-t-run', self.run_failing(tool, *cmd))
        listed.write_text(json.dumps([entry('auto-t-run', sid='someone-else')]))
        self.assertIn('no single agent livaro', self.run_failing(tool, *cmd))
        listed.write_text(json.dumps([entry('auto-t-run')]))
        self.env['HCOM_TAG'] = 'auto-other'
        self.cli(tool, *cmd)
        result = json.loads(self.cli(LAT / 'scripts/lat.py', 'unattended', 'status'))
        self.assertEqual(result['version']['source'], 'board-task')

    def run_failing(self, entry, *args):
        result = subprocess.run([sys.executable, entry, *args], env=self.env, cwd=self.root,
                                text=True, capture_output=True)
        self.assertEqual(result.returncode, 1, result.stdout)
        return result.stderr

    def test_advisor_settlements_are_listed_without_a_grant(self):
        self.assertIsNone(self.board('review', *self.opts)['path'])
        (self.root / '.lat/decisions').mkdir(parents=True, exist_ok=True)
        (self.root / '.lat/decisions/D1.md').write_text(
            '# D1 欄位命名\n- session: sid\n- status: advisor-resolved\n- question: 欄位要叫什麼？\n'
            '- choice: A 叫 name\n- settled-by: 參謀 2:1 定案\n'
            '\n## 參謀意見\n\n- codex（投 A），gpt-6：沿用既有欄位\n- claude（投 B），opus：改用 title\n')
        (self.root / '.lat/decisions/D2.md').write_text(
            '- session: sid\n- status: advisor-resolved\n- asked-at: 2000-01-01T00:00:00+00:00\n- choice: A\n')
        read = self.board('review', *self.opts)
        [item] = read['view']['settlements']
        self.assertEqual((item['id'], item['title'], item['kind'], item['question']), ('D1', '欄位命名', 'advisor-resolved', '欄位要叫什麼？'))
        self.assertEqual(item['decision'], 'A 叫 name')
        self.assertEqual([(o['who'], o['stance']) for o in item['opinions']],
                         [('codex（投 A），gpt-6', 'agree'), ('claude（投 B），opus', 'disagree')])
        # Records with the ballot log: every advisor's last vote, dissent and a failed ballot included,
        # free-text answers compared whole.
        (self.root / '.lat/decisions/D4.md').write_text(
            '# D4 主色\n- session: sid\n- status: advisor-resolved\n- question: 主色要哪個？\n'
            '- choice: dark blue \n- settled-by: 參謀 2:1 定案\n'
            '\n## Ballots\n- 0 codex gpt-6 light blue must_ask=none — 先投淺色\n- 0 claude opus dark blue must_ask=none — 深色\n'
            '- 0 agy gemini failed must_ask=invalid — TimeoutExpired\n'
            '- 1 codex gpt-6 dark blue must_ask=none — 改投深色\n- 1 claude opus dark blue must_ask=none — 深色對比好\n'
            '- 1 agy gemini failed must_ask=invalid — TimeoutExpired\n')
        read = self.board('review', *self.opts)
        card = next(c for c in read['view']['settlements'] if c['id'] == 'D4')
        self.assertEqual([(o['who'], o['stance'], o['vote']) for o in card['opinions']],
                         [('codex（codex gpt-6）', 'agree', 'dark blue'), ('claude（claude opus）', 'agree', 'dark blue'),
                          ('agy（agy gemini）', 'missing', None)])
        self.assertTrue(read['path'])
        self.assertEqual(self.board('unattended', *self.opts)['unattended'][0]['review']['settlements'][0]['id'], 'D1')

    def test_grant_from_board_form(self):
        deadlines = []
        for op in ('create', 'update'):
            self.form(self.opts, 'sid', op)
            actual = json.loads(self.cli(LAT / 'scripts/lat.py', 'unattended', 'status'))
            self.assertEqual(actual['version']['goal'], op)
            deadlines.append(self.board('unattended', *self.opts)['unattended'][0]['ends_at'])
        self.assertEqual(deadlines[0], deadlines[1])
        self.cli(LAT / 'scripts/lat.py', 'ask', '--subject=spend', '--category=other', '--confirm-option=A',
                 data='## Continue?\n\nA. Yes\nB. No\n')
        review = self.board('review', *self.opts)['view']
        self.assertEqual(review['asked'][0]['id'], 'D1')
        (self.root / '.lat/decisions/D2.md').write_text(
            '- session: sid\n- grant: r1 v2\n- status: advisor-resolved\n- choice: A\n')
        self.assertEqual(self.board('review', *self.opts)['view']['asked'], review['asked'])
        first, second = review['goals']
        self.assertEqual([first['source_label'], second['source_label']], ['你在看板開啟', '你修改'])
        (self.root / '.lat/decisions/D3.md').write_text(
            '# D3 示意頁\n- session: sid\n- grant: r1 v2\n- status: prototype-decided\n'
            '- advisor: proxy prototype\n- question: 要用哪一頁？\n- choice: A\n'
            '\n## 參謀意見\n\n- peer（peer model）：agree；符合需求\n')
        [item] = self.board('review', *self.opts)['view']['items']
        self.assertEqual((item['title'], item['question']), ('示意頁', '要用哪一頁？'))
        self.assertEqual(item['state_label'], '照這樣做了')
        self.assertEqual(item['opinions'][0]['who'], 'peer（peer model）')
        self.assertEqual(first['ended_at'], second['started_at'])
        self.assertGreater(second['started_at'], first['started_at'])
        status = self.board('unattended', *self.opts)['unattended'][0]
        self.assertEqual(status['version']['started_at'], second['started_at'])
        self.board('unattended-grant', *self.opts, '--', 'close', '--reason=off')
        # A grant ending takes the 代決 off the page's strip, but the review tab still counts and marks them.
        summary = self.board('unattended', *self.opts)['unattended'][0]['review']
        self.assertEqual(summary['delegated'], [])
        self.assertEqual([c['id'] for c in summary['round_delegated']], ['D3'])
        self.assertIsNone(json.loads(self.cli(LAT / 'scripts/lat.py', 'unattended', 'status'))['version'])

    def test_settings_writes_use_the_hash_and_preserve_other_sections(self):
        layer = self.board('preauth-read')['layers']['global']
        args = ['preauth-write', '--layer=global', '--expected-sha256=' + layer['sha256'],
                '--changes={"actions":{"merge":{"allow":true,"branches":["dev"]}}}']
        saved = self.board(*args)
        self.assertEqual(self.board(*args, code=1)['status'], 'conflict')
        malformed = ['unattended-settings-write', '--layer=global', '--changes={}',
                     '--expected-sha256=' + layer['sha256']]
        self.assertEqual(self.board(*malformed, code=1)['status'], 'refused')
        self.assertTrue(saved['settings']['layers']['global']['actions']['merge']['allow'])
        settings = self.board('unattended-settings')['global']
        self.board('unattended-settings-write', '--layer=global',
                   '--expected-sha256=' + settings['sha256'], '--changes={"max_hours":6}')
        self.assertEqual(self.board('unattended-settings')['global']['values']['max_hours'], 6)
        [status] = self.board('unattended', *self.opts)['unattended']
        self.assertEqual(status['settings']['max_hours']['value'], 6)
        self.assertTrue(status['settings']['ticket_confirmation']['value'])
        self.assertEqual(status['state'], 'none')
        self.assertIn(settings['path'], status['files'])
        self.assertTrue(self.board('preauth-read')['layers']['global']['actions']['merge']['allow'])
        config = Path(settings['path'])
        config.write_text('[broken')
        for command in (args, ['unattended-settings-write', '--layer=global',
                               '--expected-sha256=' + settings['sha256'], '--changes={"max_hours":7}']):
            invalid = self.board(*command, code=1)
            self.assertEqual(invalid['status'], 'invalid')
            self.assertIn('malformed TOML', invalid['problems'][0])
            self.assertEqual(config.read_text(), '[broken')

    def test_installed_without_local_skills(self):
        isolated = self.root / 'installed/lat'
        for folder in ('scripts', 'herdr-panel'):
            shutil.copytree(LAT / folder, isolated / folder, ignore=shutil.ignore_patterns('__pycache__'))
        helper = isolated / 'herdr-panel/lat_panel.py'
        for args in [('ledger', *self.opts), ('unattended', *self.opts), ('list',),
                     ('preauth-read',), ('unattended-settings',)]:
            result = self.board(*args, helper=helper)
            if args[0] == 'ledger':
                self.assertEqual(result['ledgers'][0]['status'], 'ok')
            else:
                self.assertEqual(result, self.board(*args))
