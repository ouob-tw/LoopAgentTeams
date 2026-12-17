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
OLD = LAT.parents[1] / 'local/lat-legacy'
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
test "$#" = 9 && test "$1 $2 $3 $4 $5 $6 $7 $8" = "send @orch --from lat-panel --intent inform --json --" || exit 91
case "$9" in "Questions file changed: $HOME/.lat/questions/orch.md."*) ;; *) exit 92 ;; esac
echo '{"delivered_to":["orch"]}'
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
        self.assertEqual(ledger['tickets'][0]['items'], [1])
        row = ledger['items'][0]
        self.assertEqual((row['settings_text'], row['live_actions']), ('sample', 'zero'))
        self.assertIn('zero', row['progress'])
        self.assertIn('one.py', row['progress'])
        log = self.path.with_suffix('.jsonl')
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

    def test_legacy_ticket_display_matches_original_helper(self):
        # Use an original writer for the sealed row, then change only Git and deployment history.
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
        lat = self.root / '.lat'
        path = lat / 'ledgers/old-r1.json'
        (lat / 'sessions').mkdir()
        (lat / 'sessions/old.json').write_text(json.dumps(dict(ledger_path=str(path))))
        opts = [self.opts[0], '--session-id=old', self.opts[2]]
        card = lat / 'card.md'
        card.write_text('- agent：orch\n- model：sample high\n- status：dispatched\n')
        agents = self.root / 'agents-by-name.json'
        agents.write_text('{}')
        self.env.update(LAT_LEDGER_HCOM_AGENTS=str(agents), LAT_LEDGER_NOW='2026-01-01T00:00:00Z')

        def write(*args):
            self.cli(OLD / 'scripts/lat-ledger.py', *args, '--ledger', path, '--by=orch')

        write('init', self.opts[0], '--integration-branch=dev')
        write('add', '--ticket=#894', '--stage=impl', '--evidence=commit', '--branch=topic')
        write('assign', '1', '--agent=orch', '--card', card)
        write('start', '1', '--eta=+30m')
        write('review-result', '--row=1', '--reviewer=peer', '--finding=丙:edge')
        self.env.update(LAT_LEDGER_NOW='2026-01-01T00:15:00Z')
        write('done', '1', '--commit', sha)
        for state in ('done', 'merged', 'deployed'):
            if state == 'merged':
                git('merge', '-q', '--no-ff', '--no-edit', 'topic')
            if state == 'deployed':
                (lat / 'deploy-history.jsonl').write_text(json.dumps(dict(
                    action='deploy-prod', result='succeeded', commit=git('rev-parse', 'HEAD'))))
            def display(helper):
                [result] = self.board('ledger', *opts, helper=helper)['ledgers']
                self.assertEqual(result['status'], 'ok', result)
                return result['ledger']
            expected = display(OLD / 'herdr-panel/lat_panel.py')
            ticket = expected['tickets'][0]
            self.assertEqual(ticket['state'], state)
            self.assertTrue(ticket['settings'] and ticket['times'] and ticket['now'])
            self.assertEqual(display(HELPER), expected)

    def test_legacy_seal_history_reread_and_rollback(self):
        # Adapted from test_lat_panel_board.LedgerTests and LedgerRoundsTests.
        folder = self.root / '.lat/sessions'
        folder.mkdir()
        first, second = [self.root / f'.lat/ledgers/old-r{n}.json' for n in (1, 2)]
        (folder / 'old.json').write_text(json.dumps(dict(
            session_id='old', status='active', workspace=str(self.root), ledger_path=str(second),
            history=[dict(ledger_path=str(first))])))
        opts = [self.opts[0], '--session-id=old', self.opts[2]]
        def legacy(path, *args):
            self.cli(OLD / 'scripts/lat-ledger.py', *args, '--ledger', path, '--by=orch')
        for path in (first, second):
            legacy(path, 'init', self.opts[0])
        [earlier] = self.board('ledger-rounds', *opts)['earlier']
        self.assertEqual((earlier['round'], earlier['status']), (1, 'ok'))
        [current] = self.board('ledger', *opts)['ledgers']
        self.assertEqual(current['ledger']['items'], [])
        legacy(second, 'add', '--ticket=#903', '--stage=impl', '--evidence=commit')
        broken = self.root / 'offline.py'
        broken.write_text('raise SystemExit(1)')
        self.cli(broken, 'board', 'ledger', *opts, code=1)
        for helper in (HELPER, OLD / 'herdr-panel/lat_panel.py'):
            [result] = self.board('ledger', *opts, helper=helper)['ledgers']
            self.assertEqual(result['ledger']['items'][0]['ticket'], '#903')
            [status] = self.board('unattended', *opts, helper=helper)['unattended']
            self.assertEqual(status['state'], 'none', status)
        [unsupported] = self.board('ledger', *self.opts, helper=OLD / 'herdr-panel/lat_panel.py')['ledgers']
        self.assertEqual(unsupported['status'], 'error')
        self.form(opts, 'old', 'create', helper=OLD / 'herdr-panel/lat_panel.py')
        grant = self.root / '.lat/unattended/old-r2.json'
        original = grant.read_bytes()
        refusal = self.board('unattended-grant', *opts, '--', 'close', '--reason=off', code=1)
        self.assertEqual(refusal['status'], 'refused')
        self.assertIn('lat-unattended.py', refusal['reason'])
        for helper in (HELPER, OLD / 'herdr-panel/lat_panel.py'):
            [status] = self.board('unattended', *opts, helper=helper)['unattended']
            self.assertEqual(status['state'], 'active', status)
        self.assertEqual(grant.read_bytes(), original)
        decisions = self.root / '.lat/decisions'
        decisions.mkdir(exist_ok=True)
        (decisions / 'D8.md').write_text('- session: old\n- status: assumed\n- grant: r2 v1\n'
                                        '- advisor: proxy assume-defaults\n- choice: A\n')
        session = folder / 'old.json'
        record = json.loads(session.read_text())
        record.pop('unattended')
        session.write_text(json.dumps(record))
        defaults = self.root / '.lat/preauth.toml'
        defaults.write_text('[unattended]\nmode = "manual"\n')
        [goal] = self.board('review', *opts)['view']['goals']
        self.assertEqual(goal['end_reason'], 'mode-manual')
        self.assertIsNotNone(goal['ended_at'])
        stamps = [self.board('unattended', *opts)['unattended'][0]['review']['stamp']
                  for _ in range(2)]
        self.assertEqual(*stamps)
        self.assertEqual(grant.read_bytes(), original)
        defaults.write_text('[unattended]\nmode = "unattended"\n')
        expired = json.loads(original)
        expired['versions'][0]['started_at'] = '2000-01-01T00:00:00+00:00'
        grant.write_text(json.dumps(expired))
        [status] = self.board('unattended', *opts)['unattended']
        self.assertEqual(status['state'], 'none')
        self.assertEqual(status['review']['delegated'], [])
        self.assertEqual(json.loads(grant.read_text()), expired)
        second.write_text(second.read_text() + ' ')
        [bad] = self.board('ledger', *opts)['ledgers']
        self.assertIn('seal mismatch', bad['reason'])
        first.with_suffix('.json.journal.jsonl').write_text('{}\n')
        [bad] = self.board('ledger-rounds', *opts)['earlier']
        self.assertIn('journal does not end', bad['reason'])

    def test_legacy_grant_writes_use_the_installed_delegate(self):
        session = self.root / '.lat/sessions/old.json'
        session.parent.mkdir()
        install = self.root / '.agents/skills/lat-legacy'
        install.parent.mkdir(parents=True)
        install.symlink_to(OLD, target_is_directory=True)
        session.write_text(json.dumps(dict(session_id='old', status='active', skill_dir=str(install),
                                           workspace=str(self.root), history=[])))
        opts = [self.opts[0], '--session-id=old', self.opts[2]]
        self.form(opts, 'old', 'create')
        self.form(opts, 'old', 'update')
        [active] = self.board('unattended', *opts)['unattended']
        self.assertEqual(active['version']['version'], 2)
        review = self.root / '.lat/unattended/old-r1-review.md'
        self.assertFalse(review.exists())
        self.assertIn(str(review), active['files'])
        ended = self.board('unattended-grant', *opts, '--', 'close', '--reason=off')
        self.assertEqual(ended['ended']['end_reason'], 'off')
        [closed] = self.board('unattended', *opts, helper=OLD / 'herdr-panel/lat_panel.py')['unattended']
        self.assertEqual(closed['state'], 'none')
        self.assertFalse((self.root / '.lat/v2/unattended/old-r1.json').exists())
        review.write_text('# Existing review\n')
        for directory in (install, self.root / 'retired'):
            self.env.update(LAT_BOARD_LAT_DIR=str(directory))
            [status] = self.board('unattended', *opts)['unattended']
            self.assertEqual(status['review']['state'], 'ok', status)
            self.assertEqual(status['files'].count(str(review)), 1)
            self.assertEqual(self.board('review', *opts)['path'], str(review))
        unchanged = (session.read_bytes(), review.read_bytes())
        refusal = self.board('unattended-grant', *opts, '--', 'close', '--reason=off', code=1)
        self.assertIn('lat-unattended.py', refusal['reason'])
        self.assertEqual(unchanged, (session.read_bytes(), review.read_bytes()))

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
        path = json.loads(bound)['binding']['questions_path']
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
        for helper in (HELPER, OLD / 'herdr-panel/lat_panel.py'):
            [question] = self.board('questions', f'--questions={path}', helper=helper)['questions']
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

    def form(self, opts, sid, op, helper=HELPER):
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
        refused = self.board(*args, '--evidence=board-action:missing', helper=helper, code=1)
        self.assertEqual(refused['status'], 'refused')
        self.board(*args, f'--evidence=board-action:{op}', helper=helper)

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

    def test_grant_from_board_form(self):
        deadlines = []
        for op in ('create', 'update'):
            self.form(self.opts, 'sid', op)
            actual = json.loads(self.cli(LAT / 'scripts/lat.py', 'unattended', 'status'))
            self.assertEqual(actual['version']['goal'], op)
            deadlines.append(self.board('unattended', *self.opts)['unattended'][0]['ends_at'])
        self.assertEqual(deadlines[0], deadlines[1])
        self.cli(LAT / 'scripts/lat.py', 'ask', '--subject=spend', '--category=other',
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
        self.assertIsNone(json.loads(self.cli(LAT / 'scripts/lat.py', 'unattended', 'status'))['version'])

    def test_settings_writes_use_the_hash_and_preserve_other_sections(self):
        layer = self.board('preauth-read')['layers']['global']
        args = ['preauth-write', '--layer=global', '--expected-sha256=' + layer['sha256'],
                '--changes={"actions":{"merge":{"allow":true,"branches":["dev"]}}}']
        saved = self.board(*args)
        old = OLD / 'herdr-panel/lat_panel.py'
        self.assertEqual(self.board(*args, code=1), self.board(*args, helper=old, code=1))
        malformed = ['unattended-settings-write', '--layer=global', '--changes={}',
                     '--expected-sha256=' + layer['sha256']]
        self.assertEqual(self.board(*malformed, code=1), self.board(*malformed, helper=old, code=1))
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
            self.assertEqual(invalid, self.board(*command, helper=old, code=1))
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
