"""Session CLI and hook cases. No host hooks."""
from datetime import datetime, timedelta, timezone
import fcntl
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

SKILL = Path(__file__).resolve().parents[1]
CLI = SKILL / 'scripts/lat.py'


class Session(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='lat895-')
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        # Never the host's hcom; this one is from before `hcom scope`.
        tools = self.home / 'tools'
        tools.mkdir()
        (tools / 'hcom').write_text('#!/bin/sh\nexit 1\n')
        (tools / 'hcom').chmod(0o755)
        self.env = dict(HOME=tmp.name, XDG_CONFIG_HOME=str(self.home / '.config'),
                        XDG_STATE_HOME=tmp.name, PATH=f"{tools}:{os.environ['PATH']}",
                        CODEX_THREAD_ID='session1', CLAUDE_CODE_SESSION_ID='session1',
                        ANTIGRAVITY_CONVERSATION_ID='session1',
                        HERDR_PLUGIN_CONFIG_DIR=str(self.home / 'panel-config'))
        self.state = self.home / '.lat/v2'

    def cli(self, *args, data=''):
        return subprocess.run([sys.executable, *getattr(self, 'cli_prefix', ()), CLI, 'session', *args], env=self.env,
                              cwd=self.home, input=data, text=True, capture_output=True,
                              check=True).stdout

    def stop(self, message, client='codex', *, retry=None, **payload):
        if retry is not None:
            payload['stop_hook_active'] = retry
        data = json.dumps(dict(hook_event_name='Stop', session_id='session1',
                               cwd=str(self.home), last_assistant_message=message, **payload))
        return self.cli('hook', '--client', client, data=data)

    def test_the_next_decision_uses_the_host_settings(self):
        code = '''
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import lat_session as session
session.decision_key = lambda: 'test-key'
def answer(request, result):
    print(json.loads(request.data)['model'])
    result.put((0.5, 0, None))
session.request_decision = answer
session.decision_probability('one')
Path(sys.argv[2]).write_text('[uses]\\ndecision-model = "liquid/d9"\\n')
session.decision_probability('two')
'''
        settings = self.home / '.config/lat/models.toml'
        settings.parent.mkdir(parents=True)
        done = subprocess.run([sys.executable, '-c', code, CLI.parent, settings], env=self.env, cwd=self.home,
                              text=True, capture_output=True, check=True)
        self.assertEqual(done.stdout.split(), ['liquid/d1.3-20261210', 'liquid/d9'])
        log = (self.home / 'lat/noreply-decisions.jsonl').read_text().splitlines()
        self.assertEqual([json.loads(line)['model'] for line in log], done.stdout.split())

    def test_bare_decide_requires_ask_and_creates_no_card(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        card = '## 請在終端機登入\n登入後繼續。'
        for marker in ('DECIDE:', 'DECIDE: user', 'DECIDE: row 1', 'DECIDE: none'):
            with self.subTest(marker=marker):
                held = json.loads(self.stop(f'{card}\n\n{marker}'))
                self.assertEqual(held.get('decision'), 'block')
                self.assertIn('L ask', held['reason'])
                self.assertEqual(list((self.home / '.lat/decisions').glob('D*.md')), [])
                self.assertEqual(list((self.home / '.lat/questions').glob('*.md')), [])
                self.assertEqual(list((self.home / 'lat/reports').glob('*.jsonl')), [])

    def test_english_reply_is_sent_back_once(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        english = 'Gate passed. Now writing the retry brief and checking the implementer results.\n\nDONE: 已合併'
        held = json.loads(self.stop(english))
        self.assertEqual(held.get('decision'), 'block')
        self.assertIn('Traditional Chinese', held['reason'])
        # A second Stop of the same turn passes, so the check can never loop.
        again = json.dumps(dict(hook_event_name='Stop', session_id='session1', cwd=str(self.home),
                                last_assistant_message=english, stop_hook_active=True))
        self.assertEqual(self.cli('hook', '--client', 'codex', data=again), '')
        for english in ('Fine. Continue waiting.\n\nNO REPLY: 等待實作者回報',
                        'The gate passed and the retry brief is out; the implementer has not replied to the '
                        'second request.\n\nNO REPLY: 等待實作者回報第二次請求的結果，預計三十分鐘後再檢查一次進度'):
            with self.subTest(english=english):
                self.assertEqual(json.loads(self.stop(english)).get('decision'), 'block')
        for chinese in ('閘門通過，接著寫重試說明並核對實作者的結果。\n\nDONE: 已合併',
                        '已把 `lat_session.py` 的 stop_reason 改好，測試在 skills/local/lat/tests 通過。\n\nDONE: 已合併',
                        '三個測試都通過：test_close_uses_tracker、test_stop_hook、test_english_reply-case。\n\nDONE: 已合併',
                        'DONE: merged and pushed'):
            with self.subTest(chinese=chinese):
                self.assertEqual(self.stop(chinese), '')

    def test_activation_and_deactivation(self):
        self.assertEqual(self.stop('hello'), '')
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        record, = (self.home / 'lat2/sessions').glob('*.json')
        self.assertEqual(json.loads(record.read_text())['version'], 2)
        self.assertEqual(self.stop('DONE: ok'), '')
        self.assertEqual(self.stop('hello', 'claude'), '')
        self.cli('deactivate')
        self.assertEqual(self.stop('hello'), '')

    def fake_notes(self):
        """A copy of this skill and hcom-spawn whose notes are the test's own."""
        notes = {'claude-opus-5-6': 'note for opus', 'claude-sonnet-5-6': 'note for sonnet'}
        for skill in (SKILL, SKILL.parent / 'hcom-spawn'):
            shutil.copytree(skill, self.home / 'skills' / skill.name, ignore=shutil.ignore_patterns('tests'))
        (self.home / 'skills/hcom-spawn/scripts/model-notes.json').write_text(json.dumps(notes))
        return notes

    def activate_under_claude(self, *flags):
        """What `session activate` prints below a client process named claude, started with `flags`."""
        fake = self.home / 'bin/claude'
        if not fake.exists():
            fake.parent.mkdir()
            shutil.copy(shutil.which('bash'), fake)
        script = shlex.join([sys.executable, str(self.home / 'skills/lat/scripts/lat.py'), 'session', 'activate',
                             '--client', 'claude']) + '; true'
        return subprocess.run([fake, '-c', script, 'claude', *flags], env=self.env, cwd=self.home,
                              text=True, capture_output=True, check=True).stdout

    def test_activation_prints_the_controllers_model_note(self):
        notes = self.fake_notes()
        settings = self.home / '.claude/settings.json'
        settings.parent.mkdir()
        transcript = self.home / '.claude/projects/p/session1.jsonl'
        transcript.parent.mkdir(parents=True)

        def reply(model, **extra):
            return json.dumps(dict(type='assistant', message=dict(model=model), **extra)) + '\n'

        def printed(*flags):
            output = self.activate_under_claude(*flags)
            self.assertIn('codex' if 'codex' in flags else 'claude-session1.json', output)  # Activated.
            return [name for name, note in notes.items() if note in output]

        self.assertEqual(printed(), [])
        settings.write_text(json.dumps(dict(model='opus[1m]')))
        self.assertEqual(printed(), ['claude-opus-5-6'])
        self.assertEqual(printed('--model', 'claude-sonnet-5-6[1m]'), ['claude-sonnet-5-6'])
        self.assertEqual(printed('--model=claude-haiku-5-5'), [])  # Known best evidence, no note.
        transcript.write_text(reply('claude-opus-5-6') + reply('claude-sonnet-5-6')
                              + reply('claude-opus-5-6', isSidechain=True) + reply('<synthetic>') + '{cut')
        self.assertEqual(printed('--model', 'claude-opus-5-6'), ['claude-sonnet-5-6'])
        transcript.unlink()
        settings.write_text('{')
        self.assertEqual(printed(), [])
        self.cli('deactivate', '--client', 'claude', '--force-unfinished', '--reason', 't')

    def test_stop_hook_does_not_require_settlement_list(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        decisions = self.home / '.lat/decisions'
        decisions.mkdir(parents=True)
        (decisions / 'D1.md').write_text(
            '# D1 決定\n\n- status: advisor-resolved\n- session: session1\n- question: 決定\n- choice: A 照做\n')
        self.assertEqual(self.stop('DONE: finished'), '')

    def test_deactivate_reports_only_current_round_settlement_count(self):
        self.cli('activate')
        start = json.loads((self.home / 'lat2/sessions/codex-session1.json').read_text())['started_at_utc']
        decisions = self.home / '.lat/decisions'
        decisions.mkdir(parents=True)
        earlier = (datetime.fromisoformat(start) - timedelta(days=1)).isoformat()
        for n, (sid, asked, status) in enumerate([
                ('session1', start, 'advisor-resolved'), ('session1', start, 'assumed'),
                ('session1', earlier, 'advisor-resolved'), ('someone-else', start, 'advisor-resolved'),
                ('session1', start, 'answered')], 1):
            (decisions / f'D{n}.md').write_text(
                f'- status: {status}\n- session: {sid}\n- asked-at: {asked}\n- choice: A 照做\n'
                '- reported: yes\n')
        result = subprocess.run([sys.executable, CLI, 'session', 'deactivate'], env=self.env,
                                cwd=self.home, text=True, capture_output=True, check=True)
        self.assertEqual([line for line in result.stderr.splitlines() if '參謀定案' in line],
                         ['本輪有 2 筆參謀定案，詳見看板「回顧」分頁。'])

    def test_records_of_removed_lat_versions_are_ignored(self):
        """Projects keep `.lat/sessions` files and the old router marker; hooks pass them by (#962)."""
        old = self.home / '.lat/sessions/session1.json'
        old.parent.mkdir(parents=True)
        (self.home / 'lat2').mkdir()
        (self.home / 'lat2/legacy-only').write_text('true')
        for text in ('{"client":"codex","status":"active","session_id":"session1"}', '{', '[]'):
            old.write_text(text)
            for event in ('Stop', 'SessionStart', 'PreToolUse', 'UserPromptSubmit'):
                data = json.dumps(dict(hook_event_name=event, session_id='session1', cwd=str(self.home),
                                       source='resume', prompt='hi', tool_name='Bash', tool_input=dict(command='ls')))
                result = subprocess.run([sys.executable, CLI, 'session', 'hook'], env=self.env, cwd=self.home,
                                        input=data, text=True, capture_output=True)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''), (event, text))
        self.cli('activate')
        self.blocked('hello')
        self.assertEqual(old.read_text(), '[]')

    def test_agy_client(self):
        self.assertEqual(self.stop('hello', 'agy'), '')
        result = subprocess.run([sys.executable, CLI, 'session', 'install', '--client', 'agy'], env=self.env,
                                cwd=self.home, text=True, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('agy', result.stderr)
        self.cli('activate', '--client', 'agy', '--duty-text', '測試', '--duty-expected', '通過')
        record = json.loads((self.home / 'lat2/sessions/agy-session1.json').read_text())
        self.assertEqual((record['version'], record['client'], record['status']), (2, 'agy', 'active'))
        self.assertEqual(json.loads(self.stop('hello', 'agy'))['decision'], 'block')
        self.assertEqual(self.stop('DONE: ok', 'agy'), '')
        env = {k: v for k, v in self.env.items() if k not in ('CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID')}
        sys.path.insert(0, str(CLI.parent))
        try:
            import lat_ask
            import lat_preauth
            from unittest import mock
            with mock.patch.dict(os.environ, env, clear=True):
                workspace, sid, _ = lat_ask.session(type('Args', (), {'client': 'agy'}))
                self.assertEqual((workspace, sid), (self.home, 'session1'))
                self.assertEqual(lat_preauth.session_of(type('Args', (), {'session_id': None})), 'session1')
        finally:
            sys.path.remove(str(CLI.parent))

    def test_agy_resume_is_found_by_its_new_process(self):
        """agy sends no event for a resumed conversation: its first prompt in a new process is one."""
        import fcntl
        import shutil
        agy = self.home / 'bin/agy'
        agy.parent.mkdir()
        shutil.copy(shutil.which('bash'), agy)
        log = self.home / '.gemini/antigravity-cli/brain/session1/.system_generated/logs/transcript.jsonl'
        log.parent.mkdir(parents=True)
        log.touch()
        prompt = json.dumps(dict(hook_event_name='UserPromptSubmit', session_id='session1', cwd=str(self.home),
                                 prompt='next', transcript_path=str(log)))

        def under_agy(*steps):
            """Each step's stdout, all run below one process named agy, as its hooks and tools are."""
            script = ''.join(f'"$PY" "$CLI" session {step} <<<"$PROMPT" >"$OUT/{n}"\n' for n, step in enumerate(steps))
            subprocess.run([agy, '-c', script], cwd=self.home, check=True, capture_output=True,
                           env=dict(self.env, PY=sys.executable, CLI=str(CLI), PROMPT=prompt, OUT=str(self.home)))
            return [(self.home / str(n)).read_text() for n in range(len(steps))]

        hook = 'hook --client agy'
        lock = self.state / 'watch/session1/run.lock'  # A running watcher: recovery starts no second one.
        lock.parent.mkdir(parents=True)
        with lock.open('a') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            self.assertEqual(under_agy('activate --client agy', hook, hook)[1:], ['', ''])
            log.write_text('{"type":"CHECKPOINT","step_index":4,"created_at":"2026-12-26T07:37:02Z"}\n')
            first, second = under_agy(hook, hook)
            context = json.loads(first)['hookSpecificOutput']['additionalContext']
            self.assertIn((SKILL / 'SKILL.md').read_text(), context)
            self.assertIn('session1', context)
            self.assertEqual(second, '')  # The simultaneous checkpoint was consumed by the same reload.
            # Outside agy, and for the other clients, a prompt says nothing about a resume.
            for client in ('agy', 'codex'):
                self.cli('activate', '--client', client)
                self.assertEqual(self.cli('hook', '--client', client, data=prompt), '')
            self.cli('deactivate', '--client', 'agy')
            self.assertEqual(under_agy(hook), [''])

    def test_agy_checkpoint_reloads_once_and_retries_if_the_ledger_cannot_be_read(self):
        log = self.home / '.gemini/antigravity-cli/brain/session1/.system_generated/logs/transcript.jsonl'
        log.parent.mkdir(parents=True)
        full_log = log.with_name('transcript_full.jsonl')
        full_log.touch()

        def checkpoint(step):
            return json.dumps(dict(type='CHECKPOINT', step_index=step,
                                   created_at=f'2026-12-26T07:37:{step:02d}Z'))

        def append(text):
            with log.open('a') as stream:
                stream.write(text)

        def turn(**changes):
            data = dict(hookEventName='PreInvocation', invocationNum=0, conversationId='session1',
                        cwd=str(self.home), transcriptPath=str(full_log), lastUserInput='next')
            adapter = SKILL.parent / 'host-guard/scripts/agy-hook.py'
            out = subprocess.run([sys.executable, adapter, 'run', CLI, 'session', 'hook', '--client', 'agy'],
                                 input=json.dumps(data | changes), cwd=self.home, env=self.env,
                                 text=True, check=True, capture_output=True)
            return json.loads(out.stdout).get('injectSteps', [])

        append(checkpoint(1) + '\n')
        self.assertEqual(turn(), [])
        self.cli('activate', '--client', 'agy')
        lock = self.state / 'watch/session1/run.lock'
        lock.parent.mkdir(parents=True)
        with lock.open('a') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            self.assertEqual(turn(), [])
            append('{"type":"CHECKPOINT"}\n' + checkpoint(2)[:-1])
            self.assertEqual(turn(), [])
            append('}\n')
            self.assertEqual(turn(invocationNum=1), [])
            self.assertEqual(turn(invocationNum=None), [])
            self.assertEqual(turn(transcriptPath=None), [])
            steps = turn()
            self.assertEqual(len(steps), 1)
            context = steps[0]['systemMessage']['systemMessage']
            self.assertIn((SKILL / 'SKILL.md').read_text(), context)
            self.assertIn('"orchestrator": "session1"', context)
            self.assertEqual(turn(), [])
            append(checkpoint(3) + '\n')
            session = self.home / 'lat2/sessions/agy-session1.json'
            record = json.loads(session.read_text())
            session.write_text(json.dumps(dict(record, ledger=str(self.home / 'missing/ledger.json'))))
            self.assertEqual(turn(), [])
            session.write_text(json.dumps(record))
            self.assertEqual(len(turn()), 1)
            self.assertEqual(turn(), [])

    def blocked(self, message):
        self.assertEqual(json.loads(self.stop(message))['decision'], 'block')

    def test_last_nonblank_line_and_pending_revision(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        for text in ('', 'DONE: ok\nmore', 'HELP: D1 r1', 'DECIDE:', 'DECIDE: D1 r1'):
            self.blocked(text)
        self.assertEqual(self.stop('NO REPLY: example\nDONE: ok\n \n'), '')
        decision = self.state / 'decisions/D1.md'
        decision.parent.mkdir(parents=True)
        for status, sid in [('approved', 'session1'), ('pending', 'other'), ('pending', 'session1')]:
            decision.write_text(f'- status: {status}\n- session: {sid}\n- version: r1\n')
            if sid == 'session1' and status == 'pending':
                self.assertEqual(self.stop('DECIDE: D1 r1'), '')
                self.blocked('DECIDE: D1 r2')
                self.blocked('DECIDE: D1 r1, D2 r1')
                self.blocked('DECIDE: D1 r1, D2')
                decision.with_name('D2.md').write_text(decision.read_text())
                self.assertIn('DECIDE: D2 r1', self.stop('DECIDE: D1 r1, D2 r1'))
                self.assertEqual(self.stop('DECIDE: D2 r1'), '')
            else:
                self.blocked('DECIDE: D1 r1')

    def test_no_reply_needs_active_wait_or_alarm(self):
        self.cli('activate')
        wait = self.state / 'watch/waits/codex-session1.json'
        wait.parent.mkdir(parents=True)
        self.blocked('NO REPLY: waiting')
        for extra in [dict(active=False, kind='agent', target='qa'), dict(kind='alarm', due_at=1),
                      dict(), dict(kind='agent', target='qa'), dict(kind='alarm', due_at=9e12)]:
            wait.write_text(json.dumps({'active': True, **extra}))
            if extra.get('due_at') == 9e12 or extra == dict(kind='agent', target='qa'):
                self.assertEqual(self.stop('NO REPLY: waiting'), '')
            else:
                self.blocked('NO REPLY: waiting')

    def test_repeat_stop_can_reannounce_only_this_turns_questions(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        decisions = self.home / '.lat/decisions'
        decisions.mkdir()
        for key in ('D1', 'D2'):
            (decisions / f'{key}.md').write_text('- status: pending\n- session: session1\n- version: r1\n')
        self.assertEqual(self.stop('DECIDE: D1 r1'), '')
        self.assertEqual(self.stop('補上另一個檢查要求的內容。\nDECIDE: D1 r1', retry=True), '')
        reports = self.home / 'lat/reports/session1.jsonl'
        self.assertEqual(len(reports.read_text().splitlines()), 1)
        reason = json.loads(self.stop('DECIDE: D1 r1'))['reason']
        self.assertIn('NO REPLY:', reason)
        self.assertIn('D1', reason)
        self.assertIn('NO REPLY:', json.loads(self.stop('DECIDE: D1 r1', retry=True))['reason'])
        reason = json.loads(self.stop('DECIDE: D1 r1, D2 r1', retry=True))['reason']
        self.assertIn('DECIDE: D2 r1', reason)
        self.assertEqual(self.stop('DECIDE: D2 r1', retry=True), '')
        self.assertEqual(self.stop('NO REPLY: 等待 D1、D2'), '')
        (decisions / 'D1.md').write_text('- status: pending\n- session: session1\n- version: r2\n')
        self.assertEqual(self.stop('DECIDE: D1 r2'), '')
        prompt = json.dumps(dict(hook_event_name='UserPromptSubmit', session_id='session1',
                                 prompt='進度如何？'))
        self.cli('hook', data=prompt)
        self.assertIn('NO REPLY:', self.stop('DECIDE: D1 r2', retry=True))

    def test_a_codex_continuation_for_a_different_turn_cannot_reannounce(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        decisions = self.home / '.lat/decisions'
        decisions.mkdir()
        (decisions / 'D1.md').write_text('- status: pending\n- session: session1\n- version: r1\n')
        self.assertEqual(self.stop('DECIDE: D1 r1', retry=False, turn_id='first'), '')
        self.assertIn('NO REPLY:', self.stop('DECIDE: D1 r1', retry=True, turn_id='different'))
        self.assertEqual(self.stop('DECIDE: D1 r1', retry=True, turn_id='first'), '')
        self.assertEqual(len((self.home / 'lat/reports/session1.jsonl').read_text().splitlines()), 1)

    def test_question_announcement_outlives_board_report_retention(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        decisions = self.home / '.lat/decisions'
        decisions.mkdir()
        (decisions / 'D1.md').write_text('- status: pending\n- session: session1\n- version: r1\n')
        self.assertEqual(self.stop('DECIDE: D1 r1'), '')
        (self.home / 'lat/reports/session1.jsonl').unlink()
        self.assertIn('NO REPLY: 等待 D1', self.stop('DECIDE: D1 r1'))
        self.assertEqual(self.stop('NO REPLY: 等待 D1'), '')

    def test_reopen_keeps_r1_and_accepts_one_new_announcement_in_an_existing_session(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        session = self.home / 'lat2/sessions/codex-session1.json'
        record = json.loads(session.read_text())
        record['announced'] = {'D1': 'r1'}
        session.write_text(json.dumps(record))
        path = self.home / '.lat/decisions/D1.md'
        path.parent.mkdir()
        path.write_text(
            '# D1 選擇\n\n- status: pending\n- advisor: needs-human\n- session: session1\n'
            '- version: r1\n- question: 選擇\n'
            '\n## Card\n\n    "## 選擇\\n\\n- A. 一\\n- B. 二"\n')
        self.assertEqual(self.stop('NO REPLY: 等待 D1'), '')
        self.assertIn('NO REPLY:', self.stop('DECIDE: D1 r1'))
        path.write_text(path.read_text().replace('- status: pending', '- status: advisor-resolved'))
        result = subprocess.run([sys.executable, CLI, 'ask', '--reopen', 'D1'],
                                env=self.env, cwd=self.home, text=True, capture_output=True, check=True)
        self.assertEqual(result.stdout.strip(), 'DECIDE: D1 r1')
        self.assertEqual(self.stop('DECIDE: D1 r1'), '')
        self.assertIn('NO REPLY:', self.stop('DECIDE: D1 r1'))

    def test_done_suggests_the_exact_consensus_and_stages_incompatible_specs(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        decisions = self.home / '.lat/decisions'
        decisions.mkdir()
        for revision in (1, 2):
            (decisions / f'D{revision}.md').write_text(
                f'- status: pending\n- session: session1\n- version: r1\n- category: spec-confirmation\n'
                f'- consensus: v{revision} {"a" * 64}\n- asked-at: 2026-01-0{revision}T00:00:00Z\n')
        for revision, retry in ((1, True), (2, None)):
            reason = json.loads(self.stop('DONE: 已完成'))['reason']
            corrected = '\n'.join(reason.splitlines()[-2:])
            self.assertEqual(corrected, f'共識 v{revision}\nDECIDE: D{revision} r1')
            self.assertEqual(self.stop(corrected, retry=retry), '')
        self.assertIn('NO REPLY:', self.stop('DONE: 已完成', retry=True))

    def test_done_refuses_active_waits_and_allows_finished_or_expired_waits(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        wait = self.state / 'watch/waits/codex-session1.json'
        wait.parent.mkdir(parents=True)
        other = self.home / '.lat/decisions/D1.md'
        other.parent.mkdir()
        other.write_text('- status: pending\n- session: other\n- version: r1\n')
        cases = (
            (True, dict(kind='agent', target='qa', deadline=9e12)),
            (True, dict(kind='decision', target='D1')),
            (True, dict(kind='alarm', due_at=9e12)),
            (False, dict(kind='agent', target='qa', active=False)),
            (False, dict(kind='agent', target='qa', deadline=1)),
            (False, dict(kind='alarm', due_at=1)),
        )
        for blocks, entry in cases:
            with self.subTest(entry=entry):
                wait.write_text(json.dumps({'active': True, **entry}))
                result = self.stop('DONE: 已交付')
                if blocks:
                    self.assertIn('NO REPLY:', result)
                    self.assertEqual(self.stop('NO REPLY: 等待處理'), '')
                else:
                    self.assertEqual(result, '')
        other.write_text('- status: answered\n- session: other\n- version: r1\n')
        wait.write_text(json.dumps(dict(active=True, kind='decision', target='D1')))
        self.assertEqual(self.stop('DONE: 已交付'), '')

    def setup_decision_hook(self, root):
        config = root / '.config'
        test_state = root
        key = config / 'lat/openrouter.env'
        key.parent.mkdir(parents=True, exist_ok=True)
        fake = root / 'fake-decision-http'
        fake.mkdir()
        wrapper = fake / 'fake_http.py'
        wrapper.write_text("""
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import socket
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import OpenerDirector

def no_network(*args, **kwargs):
    raise AssertionError('Network access is forbidden in this test')

def fake_open(self, request, data=None, timeout=None):
    assert request.full_url == 'https://openrouter.ai/api/v1/decisions'
    assert request.get_method() == 'POST'
    assert request.get_header('Authorization') == 'Bearer fixture-key'
    assert request.get_header('Content-type') == 'application/json'
    assert timeout == 2
    body = json.loads(request.data)
    assert set(body) == {'model', 'state', 'questions', 'provider'}
    assert body['model'] == 'liquid/d1.3-20261210'
    assert isinstance(body['state'], str) and 0 < len(body['state']) <= 4000
    assert body['provider'] == {'data_collection': 'deny'}
    # SHA-256 of the question from the final #957 report, with sorted JSON keys.
    question = json.dumps(body['questions'], sort_keys=True).encode()
    work = 'current assignment is still unfinished' in body['questions']['q']['instructions']
    if not work:
        assert hashlib.sha256(question).hexdigest() == '47d3fc33cb0b61ab9af98186176a7a4ad32801bc4d6e99f11bb53e376852298a'
    root = Path(os.environ['DECISION_FIXTURE'])
    with (root / 'requests.jsonl').open('a') as stream:
        stream.write(json.dumps(body) + '\\n')
    response_file = root / 'work-reply' if work else root / 'reply'
    reply = response_file.read_text() if response_file.exists() else '{"answers":{"q":{"noul":0.01}}}'
    if reply == 'stall':
        time.sleep(10)
    if reply == 'http_error':
        raise HTTPError(request.full_url, 503, 'fixture private error', {}, io.BytesIO())
    if reply == 'socket_timeout':
        raise URLError(TimeoutError())
    response = io.BytesIO(reply.encode())
    response.status = 200
    return response

socket.socket.connect = no_network
OpenerDirector.open = fake_open
sys.argv.pop(0)
sys.path[0] = str(Path(sys.argv[0]).parent)
runpy.run_path(sys.argv[0], run_name='__main__')
""")
        self.cli_prefix = (wrapper,)
        env = dict(HOME=str(root), XDG_CONFIG_HOME=str(config), XDG_STATE_HOME=str(test_state),
                   DECISION_FIXTURE=str(fake))
        return env, key, fake, test_state / 'lat/noreply-decisions.jsonl'

    def check_decision_hook(self, key, fake, log, stop, announce, help_hint):
        requests = fake / 'requests.jsonl'
        reply = fake / 'reply'
        rule_message = 'NO REPLY: 請你確認'
        body = 'Password reset: please check your inbox\n請在手機掃碼\nNO REPLY: 處理中'

        self.assertIn(help_hint, stop(rule_message))
        self.assertEqual(stop(body), '')
        self.assertFalse(requests.exists())
        self.assertEqual([json.loads(line)['fallback'] for line in log.read_text().splitlines()],
                         ['missing_key', 'missing_key'])

        key.touch(mode=0o600)
        key.write_text('OPENROUTER_API_KEY=fixture-key\n')
        reply.write_text('{"answers":{"q":{"type":"noul","noul":0.5}},"usage":{"cost":0.00002}}')
        phrase = 'two private words'
        unquoted_phrase = 'open zebra gates'
        demo_value = 'Blue-Finch42!'
        multiline_value = 'Copper-Wren73?'
        bare_value = 'Amber-Owl59!'
        secret_data = (f'password="{phrase}"\n'
                       f'臨時密碼：{unquoted_phrase}\n'
                       f'請使用密碼 `{demo_value}` 登入\n'
                       f'臨時密碼：\n  `{multiline_value}`\n'
                       f'請使用密碼 {bare_value} 登入\n'
                       'Authorization: Bearer abc123\n'
                       'sk-or-v1-demonstrationtoken\n'
                       'fixture-key\n'
                       'contact@example.org\n')
        # Mask before truncating, even when the start of the key is outside the retained tail.
        message = ('discarded\n' + '前' * 600 + '\n-----BEGIN PRIVATE KEY-----\n' + 'q' * 4100
                   + '\n-----END PRIVATE KEY-----\n' + '台' * 3700 + '\n' + secret_data + body)
        self.assertIn(help_hint, stop(message))
        request = json.loads(requests.read_text())
        self.assertEqual(request['model'], 'liquid/d1.3-20261210')
        self.assertEqual(request['questions']['q']['type'], 'noul')
        self.assertEqual(request['provider'], {'data_collection': 'deny'})
        self.assertEqual(len(request['state']), 4000)
        self.assertTrue(request['state'].endswith(body))
        self.assertIn('請使用密碼 [MASKED] 登入', request['state'])
        for secret in ('discarded', phrase, 'zebra gates', demo_value, multiline_value, bare_value,
                       'abc123', 'demonstrationtoken',
                       'fixture-key', 'contact@example.org', 'q' * 20):
            self.assertNotIn(secret, request['state'])
            self.assertNotIn(secret, log.read_text())
        row = json.loads(log.read_text().splitlines()[-1])
        self.assertEqual(set(row), {'ts', 'model', 'probability', 'cost', 'latency_ms'})
        self.assertRegex(row['ts'], r'^20[0-9]{2}-[0-9]{2}-[0-9]{2}T.*Z$')
        self.assertEqual((row['probability'], row['cost']), (0.5, 0.00002))
        self.assertGreaterEqual(row['latency_ms'], 0)

        reply.write_text('{"answers":{"q":{"noul":0.4999}}}')
        self.assertEqual(stop(rule_message), '')
        for response, fallback in [('http_error', 'http_error'), ('bad json', 'invalid_response'),
                                   ('{"answers":{"q":{"noul":true}}}', 'invalid_response'),
                                   ('{"answers":{"q":{"type":"refusal"}}}', 'invalid_response'),
                                   ('socket_timeout', 'timeout'),
                                   ('stall', 'timeout')]:
            with self.subTest(response=response):
                reply.write_text(response)
                self.assertIn(help_hint, stop(rule_message))
                row = json.loads(log.read_text().splitlines()[-1])
                self.assertEqual(row['fallback'], fallback)
                if response == 'stall':
                    self.assertTrue(1900 <= row['latency_ms'] < 2500, row)
                self.assertNotIn('fixture private error', log.read_text())

        reply.write_text('http_error')
        self.assertEqual(stop(body), '')
        self.assertEqual(len(requests.read_text().splitlines()), 9)
        key.chmod(0o644)
        before = requests.read_bytes()
        self.assertIn(help_hint, stop(rule_message))
        self.assertEqual(requests.read_bytes(), before)
        self.assertEqual(json.loads(log.read_text().splitlines()[-1])['fallback'], 'invalid_key')
        key.chmod(0o600)

        announce()
        before = requests.read_bytes()
        previous_log = log.read_bytes()
        self.assertEqual(stop('NO REPLY: 請你確認 D12 r1'), '')
        self.assertEqual(requests.read_bytes(), before)
        self.assertEqual(log.read_bytes(), previous_log)

    def test_no_reply_decision_model_through_stop_hook(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        wait = self.state / 'watch/waits/codex-session1.json'
        wait.parent.mkdir(parents=True, exist_ok=True)
        wait.write_text(json.dumps(dict(active=True, kind='agent', target='qa')))
        env, key, fake, log = self.setup_decision_hook(self.home)
        self.env.update(env)

        def announce():
            question = self.home / '.lat/decisions/D12.md'
            question.parent.mkdir(exist_ok=True)
            question.write_text('- status: pending\n- session: session1\n- version: r1\n')
            self.assertEqual(self.stop('DECIDE: D12 r1'), '')

        self.check_decision_hook(key, fake, log, self.stop, announce, 'Publish a question with L ask')

    def test_done_decision_model_holds_only_at_seven_tenths(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        env, key, fake, log = self.setup_decision_hook(self.home)
        self.env.update(env)
        message = '請你確認\nDONE: 已更新'
        self.assertEqual(self.stop(message), '')
        self.assertEqual([json.loads(line)['fallback'] for line in log.read_text().splitlines()],
                         ['missing_key', 'missing_key'])
        key.touch(mode=0o600)
        key.write_text('OPENROUTER_API_KEY=fixture-key\n')
        (fake / 'reply').write_text('{"answers":{"q":{"noul":0.7}}}')
        held = json.loads(self.stop(message))
        self.assertEqual(held['decision'], 'block')
        self.assertIn('Publish a question with L ask', held['reason'])
        requests = [json.loads(line) for line in (fake / 'requests.jsonl').read_text().splitlines()]
        self.assertEqual([req['state'] for req in requests], [message, message])
        (fake / 'reply').write_text('{"answers":{"q":{"noul":0.6999}}}')
        self.assertEqual(self.stop(message), '')
        for response, fallback in [('http_error', 'http_error'), ('stall', 'timeout')]:
            with self.subTest(response=response):
                (fake / 'reply').write_text(response)
                self.assertEqual(self.stop(message), '')
                self.assertEqual(json.loads(log.read_text().splitlines()[-1])['fallback'], fallback)

    def test_done_with_own_pending_question_gives_an_accepted_ending_without_model(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        decision = self.state / 'decisions/D12.md'
        decision.parent.mkdir(parents=True, exist_ok=True)
        decision.write_text('- status: pending\n- session: session1\n- version: r1\n')
        env, key, fake, log = self.setup_decision_hook(self.home)
        self.env.update(env)
        key.touch(mode=0o600)
        key.write_text('OPENROUTER_API_KEY=fixture-key\n')
        (fake / 'reply').write_text('{"answers":{"q":{"noul":1.0}}}')
        message = '等你回覆 D12 r1\nDONE: 已更新'
        self.assertIn('DECIDE: D12 r1', self.stop(message))
        self.assertEqual(self.stop('DECIDE: D12 r1'), '')
        self.assertIn('NO REPLY: 等待 D12', self.stop(message))
        self.assertIn('NO REPLY: 等待 D12', self.stop(message, retry=True))
        self.assertEqual(self.stop('NO REPLY: 等待 D12'), '')
        self.assertFalse((fake / 'requests.jsonl').exists())
        self.assertFalse(log.exists())

    def test_done_work_check_allows_retry_and_shares_timeout_with_user_action_check(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        env, key, fake, log = self.setup_decision_hook(self.home)
        self.env.update(env)
        key.touch(mode=0o600)
        key.write_text('OPENROUTER_API_KEY=fixture-key\n')
        work = fake / 'work-reply'
        message = '臨時密碼：fixture-only\nDONE: 評測仍在跑'
        work.write_text('{"answers":{"q":{"noul":0.6}}}')
        for retry in (True, None):
            reason = json.loads(self.stop(message))['reason']
            self.assertIn('NO REPLY:', reason)
            self.assertIn('send DONE:', reason)
            self.assertEqual(self.stop('DONE: 全部完成', retry=retry), '')
        requests = [json.loads(line) for line in (fake / 'requests.jsonl').read_text().splitlines()]
        self.assertEqual(len(requests), 4)
        self.assertTrue(all('fixture-only' not in req['state'] for req in requests))
        work.write_text('{"answers":{"q":{"noul":0.5999}}}')
        self.assertEqual(self.stop('DONE: 這批已完成，下一批另排'), '')
        work.write_text('stall')
        (fake / 'reply').write_text('stall')
        self.assertEqual(self.stop(message), '')
        outcomes = [json.loads(line) for line in log.read_text().splitlines()[-2:]]
        self.assertEqual([row['fallback'] for row in outcomes], ['timeout', 'timeout'])
        self.assertTrue(all(1900 <= row['latency_ms'] < 2500 for row in outcomes))

    def test_other_stop_warning_does_not_release_unfinished_done(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        env, key, fake, log = self.setup_decision_hook(self.home)
        self.env.update(env)
        key.touch(mode=0o600)
        key.write_text('OPENROUTER_API_KEY=fixture-key\n')
        (fake / 'work-reply').write_text('{"answers":{"q":{"noul":0.9}}}')

        self.assertIn('Declare an active', self.stop('NO REPLY: 評測仍在跑', turn_id='first'))
        self.assertIn('send DONE:', self.stop('DONE: 評測仍在跑', retry=True, turn_id='first'))
        self.assertIn('send DONE:', self.stop('DONE: 評測仍在跑', retry=True, turn_id='second'))
        self.assertEqual(self.stop('DONE: 全部完成', retry=True, turn_id='second'), '')
        checks = [json.loads(line)['check'] for line in log.read_text().splitlines()]
        self.assertEqual(checks, ['unfinished-work', 'unfinished-work'])

    def test_stop_ignores_unreadable_retry_and_boundary_files(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        env, key, fake, log = self.setup_decision_hook(self.home)
        self.env.update(env)
        key.touch(mode=0o600)
        key.write_text('OPENROUTER_API_KEY=fixture-key\n')
        (fake / 'work-reply').write_text('{"answers":{"q":{"noul":0.9}}}')
        retry = self.home / 'lat2/work-retries/codex-session1.json'
        retry.parent.mkdir()
        retry.write_bytes(b'\xff')
        self.assertIn('send DONE:', self.stop('DONE: 評測仍在跑', retry=True))
        self.assertEqual(self.stop('DONE: 全部完成', retry=True), '')
        self.assertEqual([json.loads(line)['check'] for line in log.read_text().splitlines()], ['unfinished-work'])

        decision = self.home / '.lat/decisions/D1.md'
        decision.parent.mkdir()
        decision.write_text('- status: pending\n- session: session1\n- version: r1\n')
        self.assertEqual(self.stop('DECIDE: D1 r1'), '')
        boundary = self.home / 'lat2/stop-boundaries/codex-session1.json'
        boundary.parent.mkdir(exist_ok=True)
        boundary.write_text('"malformed boundary"')
        self.assertEqual(self.stop('DECIDE: D1 r1', retry=True), '')
        self.assertIn('NO REPLY: 等待 D1', self.stop('DECIDE: D1 r1'))

    def test_install_migrates_once_and_preserves_other_handlers(self):
        for client, config in [('claude', '.claude/settings.json'), ('codex', '.codex/hooks.json')]:
            path = self.home / config
            path.parent.mkdir()
            other = dict(type='command', command='echo third-party')
            legacy = f'uv run --no-project python {self.home}/lat-session.py hook'
            if client == 'claude':
                legacy += ' --client claude'
            group = dict(hooks=[dict(type='command', command=legacy), other])
            path.write_text(json.dumps(dict(keep=True, hooks=dict(Stop=[group]))))
            self.cli('install', '--client', client)
            first = path.read_bytes()
            self.cli('install', '--client', client)
            self.assertEqual(first, path.read_bytes())
            config = json.loads(first)
            self.assertTrue(config['keep'])
            self.assertEqual(len(config['hooks']), 5)
            stop, = config['hooks']['Stop']
            router, preserved = stop['hooks']
            self.assertEqual(preserved, other)
            self.assertIn(f'{CLI} session hook --client {client}', router['command'])

    def test_board_duty(self):
        path = self.home / 'lat/reports/session1.duty.json'
        with self.assertRaises(subprocess.CalledProcessError):
            self.cli('activate', '--duty-text', 'X')
        self.assertFalse((self.home / 'lat2/sessions/codex-session1.json').exists())
        self.cli('activate', '--duty-text', ' 整理名冊 ', '--duty-expected', '顯示職責')
        duty = json.loads(path.read_text())
        self.assertEqual((duty['text'], duty['expected']), ('整理名冊', '顯示職責'))
        self.assertTrue(duty['time'].endswith('Z'))
        text = '[修票](https://github.com/org/repo/issues/123)' + '職' * 38
        self.cli('duty', '--text', text, '--expected', '已修好')
        for invalid in (' ', '兩行\n職責', text + 'X'):
            with self.assertRaises(subprocess.CalledProcessError):
                self.cli('duty', '--text', invalid, '--expected', '結果')
        self.assertEqual(json.loads(path.read_text())['text'], text)

    def test_stop_reports_allowed_tags_but_not_blocked_replies(self):
        self.env['LAT_REPORTS_DIR'] = str(self.home / 'reports')
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        reports = self.home / 'reports/session1.jsonl'

        self.assertEqual(self.stop('DONE: finished'), '')
        decision = self.state / 'decisions/D1.md'
        decision.parent.mkdir(parents=True)
        decision.write_text('- status: pending\n- session: session1\n- version: r1\n')
        self.assertEqual(self.stop('DECIDE: D1 r1'), '')
        wait = self.state / 'watch/waits/codex-session1.json'
        wait.parent.mkdir(parents=True, exist_ok=True)
        wait.write_text(json.dumps({'active': True, 'kind': 'agent', 'target': 'qa'}))
        self.assertEqual(self.stop('NO REPLY: waiting'), '')

        self.blocked('unfinished')
        rows = [json.loads(line) for line in reports.read_text().splitlines()]
        self.assertEqual([row['tag'] for row in rows], ['DONE', 'DECIDE', 'NO REPLY'])
        self.assertEqual([row['round'] for row in rows], [1, 2, 3])
        self.assertTrue(all(row['session_id'] == 'session1' for row in rows))


    def test_announcement_revision_help_and_consensus(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        wait = self.state / 'watch/waits/codex-session1.json'
        wait.parent.mkdir(parents=True)
        wait.write_text(json.dumps(dict(active=True, kind='agent', target='qa')))
        first = self.home / '.lat/decisions/D1.md'
        first.parent.mkdir()
        base = '- status: pending\n- session: session1\n- version: r1\n'
        first.write_text(base + '- kind: help\n- tried:   \n')
        second = first.with_name('D2.md')
        spec = base + '- category: spec-confirmation\n'
        second.write_text(spec)
        self.blocked('DECIDE: D1 r1')
        self.blocked('NO REPLY: D1 r1')
        self.blocked('NO REPLY: 請你確認')
        self.assertEqual(self.stop('請你確認\nNO REPLY: waiting'), '')
        first.write_text(base + '- kind: help\n- tried: checked login\n')
        self.assertEqual(self.stop('DECIDE: D1 r1'), '')
        self.assertEqual(self.stop('NO REPLY: 請你確認 D1'), '')
        self.blocked('NO REPLY: D1 r1, D2 r1')
        self.blocked('NO REPLY: D1 r2')
        self.blocked('共識 v2\nDECIDE: D2 r1')
        second.write_text(spec + '- consensus: v2 ' + 'a' * 64 + '\n')
        for prefix in ('', '共識 v1', '共識 v2 and 共識 v3', '共識 v20'):
            self.blocked(prefix + '\nDECIDE: D2 r1')
        self.assertEqual(self.stop('共識 v2\nDECIDE: D2 r1'), '')
        self.assertEqual(self.stop('NO REPLY: D1 r1、D2 r1'), '')
        first.write_text(base.replace('pending', 'answered'))
        self.assertEqual(self.stop('NO REPLY: D1 r1 answered, waiting for QA'), '')
        self.blocked('NO REPLY: 請你確認 D1 r1')
        self.assertEqual(self.stop('NO REPLY: D1 r1 已答覆，請你確認 D2 r1'), '')
        first.write_text(base.replace('r1', 'r2'))
        self.blocked('NO REPLY: D1')

    def test_close_uses_tracker_and_cited_revision(self):
        self.cli('activate')
        self.env['PATH'] = str(self.home) + ':' + self.env['PATH']
        gh = self.home / 'gh'
        gh.write_text('''#!/bin/sh
[ "$1" = issue ] && [ "$2" = view ] && [ "$3" = 5 ] &&
[ "$4" = --json ] && [ "$5" = body ] && [ "$6" = -q ] && [ "$7" = .body ] || exit 99
[ "$#" = 7 ] || { [ "$#" = 9 ] && [ "$8" = -R ] && [ "$9" = o/r ]; } || exit 99
echo "$*" >> gh.log
cat body
''')
        gh.chmod(0o755)
        body = self.home / 'body'
        body.write_text('- [ ] untested\n')
        def close(command):
            data = dict(hook_event_name='PreToolUse', session_id='session1', cwd=str(self.home),
                        tool_name='Bash', tool_input=dict(command=command))
            return subprocess.run([sys.executable, CLI, 'session', 'hook'], cwd=self.home, env=self.env,
                                  text=True, input=json.dumps(data), capture_output=True)
        self.assertEqual(close('gh issue view 5').returncode, 0)
        self.assertFalse((self.home / 'gh.log').exists())
        result = close('gh issue --repo=o/r close 5')
        self.assertEqual(result.returncode, 2)
        self.assertIn('untested', result.stderr)
        self.assertIn('-R o/r', (self.home / 'gh.log').read_text())
        answer = self.home / '.lat/decisions/D1.md'
        answer.parent.mkdir()
        answer.write_text('- status: pending\n- version: r1\n')
        cmd = 'gh issue close 5 -c "per D1 r1"'
        self.assertEqual(close(cmd).returncode, 2)
        answer.write_text('- status: answered\n- version: r1\n## 答覆\n- 答覆：A\n- 來源：聊天\n')
        self.assertEqual(close(cmd).returncode, 2)  # the answer must be about this ticket
        answer.write_text('- status: answered\n- version: r1\n#5 少一項可以關嗎？\n## 答覆\n- 答覆：A\n- 來源：聊天\n')
        self.assertEqual(close(cmd).returncode, 0)
        self.assertEqual(close(cmd.replace('r1', 'r2')).returncode, 2)
        self.assertEqual(close('gh issue close 5\n' + cmd).returncode, 2)
        self.assertEqual(close("gh issue edit 5 -b '- [x] done' && gh issue close 5").returncode, 0)
        body.write_text('```\n- [ ] example\n```\n- [x] done\n')
        self.assertEqual(close('gh issue close 5').returncode, 0)
        self.assertEqual(close("gh issue edit 5 -b '- [ ] new' && gh issue close 5").returncode, 2)
        self.assertEqual(close("gh issue edit 5 -b '- [ ] new' && echo updated && gh issue close 5").returncode, 2)
        self.assertEqual(close("gh issue edit https://github.com/o/r/issues/5 -b '- [ ] verify' "
                               "&& gh issue close 5 -R o/r").returncode, 2)
        gh.write_text('#!/bin/sh\nexit 1\n')
        self.assertIn('systemMessage', json.loads(close('gh issue close 5').stdout))

    def test_git_command_reminds_once_when_the_main_checkout_leaves_the_integration_branch(self):
        # #938: another controller switched the main checkout and a merge landed there.
        git = ['git', '-c', 'user.email=t@example.com', '-c', 'user.name=T', '-C', str(self.home)]
        subprocess.run([*git, 'init', '-q', '-b', 'dev'], check=True)
        subprocess.run([*git, 'commit', '-q', '--allow-empty', '-m', 'init'], check=True)
        (self.home / '.lat').mkdir(exist_ok=True)
        (self.home / '.lat/preauth.toml').write_text('integration_branch = "dev"\n')
        self.cli('activate')

        def reminder(command='git status'):
            data = dict(hook_event_name='PreToolUse', session_id='session1', cwd=str(self.home),
                        tool_name='Bash', tool_input=dict(command=command))
            out = self.cli('hook', data=json.dumps(data))
            return json.loads(out)['hookSpecificOutput']['additionalContext'] if out.strip() else None

        self.assertIsNone(reminder())
        subprocess.run([*git, 'switch', '-q', '-c', 'fix/other'], check=True)
        self.assertIsNone(reminder('ls'))
        text = reminder()
        self.assertIn('on `fix/other`', text)
        self.assertIn('integration branch `dev`', text)
        self.assertIsNone(reminder())  # once per drift, not on every git command
        subprocess.run([*git, 'switch', '-q', 'dev'], check=True)
        self.assertIsNone(reminder())
        subprocess.run([*git, 'switch', '-q', 'fix/other'], check=True)
        self.assertIn('on `fix/other`', reminder())

    def test_direct_merge_into_the_integration_branch_is_refused(self):
        # A refused merge check was followed by `; git merge`, which moved dev anyway.
        git = ['git', '-c', 'user.email=t@example.com', '-c', 'user.name=T', '-C', str(self.home)]
        subprocess.run([*git, 'init', '-q', '-b', 'dev'], check=True)
        subprocess.run([*git, 'commit', '-q', '--allow-empty', '-m', 'init'], check=True)
        subprocess.run([*git, 'branch', 'fix/1'], check=True)
        subprocess.run([*git, 'branch', 'fix/2'], check=True)
        subprocess.run([*git, 'worktree', 'add', '-q', str(self.home / 'wt'), 'fix/1'], check=True)
        (self.home / '.lat').mkdir(exist_ok=True)
        (self.home / '.lat/preauth.toml').write_text('integration_branch = "dev"\n')
        self.cli('activate')

        def merge(command, cwd=self.home):
            data = dict(hook_event_name='PreToolUse', session_id='session1', cwd=str(cwd),
                        tool_name='Bash', tool_input=dict(command=command))
            return subprocess.run([sys.executable, CLI, 'session', 'hook'], cwd=self.home, env=self.env,
                                  text=True, input=json.dumps(data), capture_output=True)
        do = 'uv run --no-project python lat.py preauth do --action merge --branch dev --commit abc -- git merge fix/1'
        other = self.home.parent / (self.home.name + '-other')  # an unrelated repository, also on dev
        subprocess.run(['git', 'init', '-q', '-b', 'dev', str(other)], check=True)
        self.addCleanup(shutil.rmtree, other, True)
        for command in ('git merge fix/1', f'{do} | tail -3; git merge --ff-only fix/1',
                        'GIT_EDITOR=true git merge fix/1',
                        f'git -C {self.home} merge fix/1', f'cd {self.home} && git merge fix/1'):
            result = merge(command, cwd='/' if str(self.home) in command and ';' not in command else self.home)
            self.assertEqual(result.returncode, 2, command)
            self.assertIn('preauth do --action merge --branch dev --commit <commit being merged> -- git ',
                          result.stderr)
            self.assertIn(' fix/1\n', result.stderr)
            self.assertIn("preauth check --action merge --branch dev --commit <commit> --cannot-fix '<why>'", result.stderr)
            self.assertIn("--action 'merge dev <commit>' --confirm-option <LETTER>` with the card on stdin, and add --question <decision ID> to the first command", result.stderr)
        # `~` and `$HOME` name the folder the shell would expand them to (self.home is HOME here).
        for command in ('cd ~ && git merge fix/1', 'git -C ~ merge fix/1', 'cd "$HOME" && git merge fix/1',
                        'git -C "${HOME}" merge fix/1'):
            self.assertEqual(merge(command, cwd='/').returncode, 2, command)
        printed = merge('git -C ~ merge fix/1', cwd='/').stderr
        self.assertIn(f'-- git -C {shlex.quote(str(self.home))} merge fix/1\n', printed)
        for command in ('git merge fix/1 2>&1 | tail -3', 'git merge fix/1 2> err.log', 'git merge fix/1 >log 2>&1'):
            result = merge(command)
            self.assertEqual(result.returncode, 2, command)
            self.assertIn('-- git merge fix/1\n', result.stderr, command)
        # The branch read before the line runs is not the one a later merge sees.
        for command, cwd in (('git switch fix/2; git merge dev', self.home),
                             ('git checkout -q fix/2 && git merge dev', self.home),
                             ('git switch -c new && git merge fix/1', self.home),
                             (f'cd {self.home / "wt"} && git switch dev && git merge fix/1', self.home)):
            result = merge(command, cwd)
            self.assertEqual(result.returncode, 2, command)
            self.assertIn('two separate commands', result.stderr, command)
            self.assertNotIn('preauth do', result.stderr, command)
        # While the settings disagree on the integration branch, each one they name is guarded.
        (self.home / '.suite-gate.json').write_text('{"integration_branch": "main"}')
        self.assertEqual(merge('git merge fix/1').returncode, 2)
        self.assertEqual(merge('git merge dev', self.home / 'wt').returncode, 0)
        (self.home / '.suite-gate.json').unlink()
        for command, cwd in (('git checkout -- file && git merge dev', self.home / 'wt'),
                             ('git checkout -q fix/2 && git merge fix/1', self.home / 'wt')):
            self.assertEqual(merge(command, cwd).returncode, 0, command)
        # Other places a merge hides; a subshell's `cd` ends with it.
        for command in ('timeout 60 git merge fix/1', 'timeout -k 5 60s git merge fix/1', 'env A=1 git merge fix/1',
                        'if git merge fix/1; then echo ok; fi', 'nohup nice -n 5 git merge fix/1',
                        'git --git-dir .git --work-tree . merge fix/1',
                        f'(cd {self.home / "wt"} && git status); git merge fix/1', 'bash <<EOF\ngit merge fix/1\nEOF'):
            self.assertEqual(merge(command).returncode, 2, command)
        self.assertEqual(merge(f'(cd {self.home} && git merge fix/1)', '/').returncode, 2)
        # Text that only mentions a merge.
        for command in ("cat > x.md <<'EOF'\ngit merge fix/1\nEOF", "cat <<EOF > x.md\nit's:\ngit merge fix/1\nEOF",
                        'git commit -m "note\ngit merge fix/1"'):
            self.assertEqual(merge(command).returncode, 0, command)
        # Catching up with the branch's own upstream brings nothing unchecked; anything else still does.
        for args in (('remote', 'add', 'origin', str(other)), ('update-ref', 'refs/remotes/origin/dev', 'HEAD'),
                     ('update-ref', 'refs/remotes/origin/topic', 'HEAD')):
            subprocess.run([*git, *args], check=True)
        self.assertIn('git branch -u origin/dev dev', merge('git merge --ff-only origin/dev').stderr)
        self.assertNotIn('git branch -u', merge('git merge --ff-only origin/topic').stderr)
        subprocess.run([*git, 'branch', '-q', '-u', 'origin/dev', 'dev'], check=True)
        for command in ('git merge --ff-only origin/dev', 'git fetch -q; git merge --ff-only -q @{u}',
                        'git merge --ff-only'):
            self.assertEqual(merge(command).returncode, 0, command)
        for command in ('git merge origin/dev', 'git merge --ff-only origin/topic', 'git merge --ff-only fix/1',
                        'git merge --ff-only origin/dev fix/1'):
            self.assertEqual(merge(command).returncode, 2, command)
        for command, cwd in ((do, self.home), ('git merge --abort', self.home), ('git merge dev', self.home / 'wt'),
                             (f'git -C {other} merge topic', self.home),
                             ('git log --merges', self.home), ('hcom send @x -- "then git merge fix/1"', self.home),
                             (f'cd {self.home / "wt"} && git merge dev', self.home)):
            self.assertEqual(merge(command, cwd).returncode, 0, command)

    def test_resume_compact_and_running_monitor(self):
        import fcntl
        import shutil
        self.cli('activate')
        cli = self.home / 'lat/scripts/lat.py'
        shutil.copytree(CLI.parent, cli.parent, ignore=shutil.ignore_patterns('__pycache__'))
        shutil.copy(SKILL / 'SKILL.md', cli.parents[1])
        with (cli.parent / 'lat_watch.py').open('a') as script:
            script.write("\ndef ensure_running(record):\n    with open('starts', 'a') as f: print(record['ledger'], file=f)\n")
        def recover(source):
            data = dict(hook_event_name='SessionStart', source=source, session_id='session1')
            return subprocess.check_output([sys.executable, cli, 'session', 'hook'], cwd=self.home,
                                           env=self.env, text=True, input=json.dumps(data))
        self.assertEqual(recover('startup'), '')
        ledger = self.state / 'ledgers/session1-r1.json'
        show = subprocess.check_output([sys.executable, CLI, 'ledger', 'show', '--ledger', ledger],
                                       env=self.env, cwd=self.home, text=True)
        for source in ('resume', 'compact'):
            context = json.loads(recover(source))['hookSpecificOutput']
            self.assertEqual(context['hookEventName'], 'SessionStart')
            self.assertIn((SKILL / 'SKILL.md').read_text(), context['additionalContext'])
            self.assertIn(show, context['additionalContext'])
        lock = self.state / 'watch/session1/run.lock'
        lock.parent.mkdir(parents=True, exist_ok=True)
        with lock.open('a') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            self.assertIn(show, json.loads(recover('resume'))['hookSpecificOutput']['additionalContext'])
        self.assertEqual((self.home / 'starts').read_text().splitlines(), [str(ledger)] * 2)

    def test_help_and_spec_from_ask_through_stop(self):
        self.cli('activate')
        self.assertIn('session duty', self.stop('DONE: ok'))
        def ask(*args, card='## 請確認'):
            command = [sys.executable, CLI, 'ask', '--subject', 'spend', '--confirm-option', 'A', '--category', *args]
            if args and args[0] == 'help':
                command.append('--action-only')
            return subprocess.run(command,
                                  env=self.env, cwd=self.home, text=True, capture_output=True, input=card)
        self.assertIn('--tried', ask('help').stderr)
        self.assertIn('DECIDE: D1 r1', ask('help', '--tried', '已檢查').stdout)
        self.assertIn('- tried: 已檢查', (self.home / '.lat/decisions/D1.md').read_text())
        self.assertIn('session duty', self.stop('DECIDE: D1 r1'))
        self.assertIn('DECIDE: D1 r1', self.stop('DONE: ok'))
        self.cli('duty', '--text', '確認', '--expected', '回覆')
        self.assertEqual(self.stop('DECIDE: D1 r1'), '')
        spec = self.home / 'spec.md'
        spec.write_text('# Spec\n- skip-review: small\n')
        confirm = '## 請確認\n\n- A. 照規格做\n- B. 暫停'
        self.assertIn('共識', ask('spec-confirmation', '--spec', spec, card=confirm).stderr)
        spec.write_text('**共識 v3**\n- **範圍**：測試。\n' + spec.read_text())
        self.assertIn('DECIDE: D2 r1', ask('spec-confirmation', '--spec', spec, card=confirm).stdout)
        self.blocked('共識 v2\nDECIDE: D2 r1')
        self.assertEqual(self.stop('共識 v3\nDECIDE: D2 r1'), '')

    def test_stop_help_commands_publish_cards(self):
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')
        wait = self.state / 'watch/waits/codex-session1.json'
        wait.parent.mkdir(parents=True, exist_ok=True)
        wait.write_text(json.dumps(dict(active=True, kind='agent', target='qa')))
        env, key, fake, _ = self.setup_decision_hook(self.home)
        self.env.update(env)
        key.touch(mode=0o600)
        key.write_text('OPENROUTER_API_KEY=fixture-key\n')
        (fake / 'reply').write_text('{"answers":{"q":{"noul":0.9}}}')
        cases = (('請你登入\nNO REPLY: 請登入', '--action-only', '## 請登入', 'A 已完成'),
                 ('請你試用\nDONE: 已準備', None,
                  '## 頁面打得開嗎？\n\n- A. 打得開\n- B. 打不開', 'A 打得開 / B 打不開'),
                 ('請提供帳號\nDONE: 已檢查', '--free-text', '## 帳號叫什麼？', '自由作答'))
        for number, (message, mode, card, options) in enumerate(cases, 1):
            with self.subTest(mode=mode):
                held = json.loads(self.stop(message))
                self.assertEqual(held['decision'], 'block')
                command = re.search(r'L ask \((--category \w+ --tried) TEXT.*?\)', held['reason'])
                self.assertIsNotNone(command, held['reason'])
                argv = [sys.executable, CLI, 'ask', '--subject', 'spend', '--confirm-option', 'A', *command[1].split(), '已檢查']
                if mode:
                    self.assertIn(mode, command[0])
                    argv.append(mode)
                result = subprocess.run(argv, env=self.env, cwd=self.home, input=card, text=True,
                                        capture_output=True, timeout=10)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f'DECIDE: D{number} r1', result.stdout)
                decision = (self.home / f'.lat/decisions/D{number}.md').read_text()
                self.assertIn(f'- options: {options}\n', decision)
                subprocess.run([sys.executable, CLI, 'ask', '--withdraw', f'D{number}', '--reason', '測試結束',
                                '--source', '測試'], env=self.env, cwd=self.home, check=True, capture_output=True)
                if number == 1:
                    wait.write_text('{"active": false}')

class Skill(unittest.TestCase):
    def test_offline_character_budget(self):
        text = (SKILL / 'SKILL.md').read_text()
        self.assertIn('\nname: lat\n', text)
        self.assertLessEqual(len(text), 4000)

    def test_skill_names_and_rule_budget(self):
        lines = 0
        for name in ('lat', 'lat-handover', 'three-tier-testing', 'hcom-spawn', 'retro-log'):
            folder = SKILL.parent / name
            self.assertEqual((folder / 'SKILL.md').read_text().splitlines()[1], 'name: ' + name)
            for path in [folder / 'SKILL.md', *(folder / 'references').rglob('*')]:
                if path.is_file():
                    lines += len(path.read_text().splitlines())
        self.assertLessEqual(lines, 775)

    def test_help_lists_session_actions(self):
        for args in [[], ['session']]:
            help_text = subprocess.check_output([sys.executable, CLI, *args, '--help'], text=True)
            for name in ('activate', 'deactivate', 'install', 'hook'):
                self.assertIn(name, help_text)

class BoardBinding(unittest.TestCase):
    """#932: activate registers the controller on the board; deactivate removes it."""
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='lat932-')
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        # Never the host's hcom; this one is from before `hcom scope`.
        tools = self.home / 'tools'
        tools.mkdir()
        (tools / 'hcom').write_text('#!/bin/sh\nexit 1\n')
        (tools / 'hcom').chmod(0o755)
        self.env = dict(HOME=tmp.name, XDG_STATE_HOME=tmp.name, PATH=f"{tools}:{os.environ['PATH']}",
                        CODEX_THREAD_ID='session1')
        self.config = self.home / 'panel-config'
        self.env.update(HERDR_PLUGIN_CONFIG_DIR=str(self.config), HCOM_INSTANCE_NAME='ctl')

    def cli_full(self, *args):
        return subprocess.run([sys.executable, CLI, 'session', *args], env=self.env, cwd=self.home,
                              text=True, capture_output=True, check=True)

    def bound(self):
        file = self.config / 'bindings.json'
        return json.loads(file.read_text())['bindings'] if file.exists() else {}

    def in_herdr(self):
        self.env.update(HERDR_WORKSPACE_ID='w1', HERDR_TAB_ID='t1', HERDR_PANE_ID='p1')
        # Activation starts a real watcher here. It exits at once while its lock is held.
        for owner in ('ctl', 'ctl2', 'session1', 'session2'):
            folder = self.home / '.lat/v2/watch' / owner
            folder.mkdir(parents=True, exist_ok=True)
            lock = (folder / 'run.lock').open('a')
            self.addCleanup(lock.close)
            fcntl.flock(lock, fcntl.LOCK_EX)

    def names(self):
        out = subprocess.run([sys.executable, SKILL / 'herdr-panel/lat_panel.py', 'board', 'list'],
                             env=self.env, cwd=self.home, text=True, capture_output=True, check=True).stdout
        data = json.loads(out)
        items = data if isinstance(data, list) else next(v for v in data.values() if isinstance(v, list))
        return [item.get('hcom_name') or item.get('name') for item in items]

    def test_activation_warns_when_another_controller_has_the_name(self):
        self.in_herdr()
        self.assertNotIn('警告', self.cli_full('activate').stderr)
        self.env['CODEX_THREAD_ID'] = 'session2'
        result = self.cli_full('activate')
        self.assertIn('session session1 在這個工作區也以 ctl 啟用中', result.stderr)
        self.assertEqual(json.loads(Path(result.stdout.split()[-1]).read_text())['agent'], 'ctl')

    def test_inside_herdr_activate_keeps_binding_after_deactivate_until_board_close(self):
        self.in_herdr()
        self.cli_full('activate')
        self.assertEqual(self.names(), ['ctl'])
        self.cli_full('activate')
        binding = self.bound()['session1']
        self.assertEqual(self.names(), ['ctl'])
        self.assertEqual((binding['hcom_name'], binding['client'], binding['workspace'],
                          binding['herdr_workspace'], binding['herdr_tab'], binding['herdr_pane']),
                         ('ctl', 'codex', str(self.home.resolve()), 'w1', 't1', 'p1'))
        self.cli_full('deactivate')
        self.assertEqual(self.names(), ['ctl'])
        self.assertEqual(json.loads(Path(self.cli_full('deactivate').stdout.strip()).read_text())['status'], 'inactive')
        close = subprocess.run(
            [sys.executable, SKILL / 'herdr-panel/lat_panel.py', 'board', 'close-controller',
             '--session-id=session1'], env=self.env, cwd=self.home, text=True,
            capture_output=True, check=True,
        )
        self.assertEqual(json.loads(close.stdout)['status'], 'unbound')
        self.assertEqual(self.names(), [])

    def test_board_close_ends_an_active_session_as_user_close(self):
        self.in_herdr()
        self.cli_full('activate')
        close = subprocess.run(
            [sys.executable, SKILL / 'herdr-panel/lat_panel.py', 'board', 'close-controller',
             '--session-id=session1'], env=self.env, cwd=self.home, text=True,
            capture_output=True, check=True,
        )
        self.assertEqual(json.loads(close.stdout)['status'], 'closed')
        record = json.loads((self.home / 'lat2/sessions/codex-session1.json').read_text())
        self.assertEqual((record['status'], record['force_reason']), ('inactive', 'user-close'))
        self.assertEqual(self.names(), [])

    def test_tagged_controller_binds_the_name_its_questions_file_uses(self):
        # #934: lat ask names the questions file by HCOM_INSTANCE_NAME (the short name), so the
        # binding the board reads keeps that name, as does the session record.
        self.in_herdr()
        self.env['HCOM_TAG'] = 'auto-t-run'
        record = json.loads(Path(self.cli_full('activate').stdout.strip()).read_text())
        self.assertEqual(record['agent'], 'ctl')
        self.assertEqual(self.names(), ['ctl'])
        self.assertTrue(self.bound()['session1']['questions_path'].endswith('/ctl.md'))

    def launch_choice(self, mode, name='ctl', age=0, board='board', launch='launch-one'):
        log = self.home / f'lat/{board}/sent-log.jsonl'
        log.parent.mkdir(parents=True, exist_ok=True)
        with log.open('a') as stream:
            stream.write(json.dumps(dict(kind='launch-mode', mode=mode, hcomName=name,
                                        launchId=launch,
                                        time=(datetime.now(timezone.utc)
                                              - timedelta(minutes=age)).isoformat())) + '\n')

    def defaults(self, *, project='', global_=''):
        self.env['XDG_CONFIG_HOME'] = str(self.home / 'config')
        for path, content in ((self.home / '.lat/preauth.toml', project),
                              (self.home / 'config/lat/preauth.toml', global_)):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)

    def grant_path(self, round_=1):
        return self.home / f'.lat/v2/unattended/session1-r{round_}.json'

    def grant(self):
        return json.loads(self.grant_path().read_text())['versions'][0]

    def unattended(self, *args):
        output = subprocess.check_output([sys.executable, CLI, 'unattended', *args],
                                         env=self.env, cwd=self.home, text=True)
        return json.loads(output) if output else None

    def test_board_unattended_starts_pending_then_uses_duty_and_selected_settings(self):
        self.in_herdr()
        self.env['HCOM_TAG'] = 'test-launch'
        self.defaults(project='[unattended]\nmode = "manual"\nmax_hours = 3\n',
                      global_='[unattended]\nassume_defaults = false\n')
        self.launch_choice('unattended', name='test-launch-ctl')
        result = self.cli_full('activate')
        self.assertIn('尚待目標', result.stderr)
        self.assertFalse(self.grant_path().exists())
        self.cli_full('duty', '--text', 'Verify launch', '--expected', 'Check both modes')
        grant = self.grant()
        self.assertEqual((grant['goal'], grant['done']), ('Verify launch', ['Check both modes']))
        self.assertEqual(grant['source'], 'settings-default')
        self.assertEqual(grant['evidence'], 'board-launch:launch-one')
        self.assertEqual(grant['scope'], dict(ticket_confirmation=True, assume_defaults=False,
                                              prototype_decide=True))
        self.assertEqual(grant['stop'], dict(quota=True, max_hours=3))
        self.cli_full('duty', '--text', 'New board label', '--expected', 'Another result')
        self.cli_full('activate', '--duty-text', 'Try again', '--duty-expected', 'Keep the grant')
        self.assertEqual(json.loads(self.grant_path().read_text())['versions'], [grant])

    def test_global_default_follows_project_inheritance_and_accepts_activation_duty(self):
        self.defaults(project='[unattended]\nmode = "follow-global"\nprototype_decide = false\n',
                      global_='[unattended]\nmode = "unattended"\nmax_hours = 4\n')
        self.cli_full('activate', '--duty-text', 'Verify launch', '--duty-expected', 'Start granted')
        grant = self.grant()
        self.assertEqual(grant['evidence'], str(self.home / 'config/lat/preauth.toml'))
        self.assertEqual(grant['stop']['max_hours'], 4)
        self.assertFalse(grant['scope']['prototype_decide'])

    def test_project_unattended_overrides_global_manual(self):
        self.defaults(project='[unattended]\nmode = "unattended"\n',
                      global_='[unattended]\nmode = "manual"\n')
        self.cli_full('activate', '--duty-text', 'Verify launch', '--duty-expected', 'Start granted')
        self.assertEqual(self.grant()['evidence'], str(self.home / '.lat/preauth.toml'))
        self.assertEqual(self.grant()['stop']['max_hours'], 12)

    def test_board_manual_overrides_unattended_default(self):
        self.defaults(global_='[unattended]\nmode = "unattended"\n')
        self.launch_choice('manual')
        self.cli_full('activate', '--duty-text', 'Verify launch', '--duty-expected', 'Stay manual')
        self.assertFalse(self.grant_path().exists())

    def test_preview_boards_manual_choice_overrides_unattended_defaults(self):
        # #1041: the preview board writes the choice to its own folder, beside the live one.
        cases = (('session1', dict(global_='[unattended]\nmode = "unattended"\n')),
                 ('session2', dict(project='[unattended]\nmode = "unattended"\n')))
        for session, defaults in cases:
            with self.subTest(session):
                self.env['CODEX_THREAD_ID'] = session
                self.defaults(**defaults)
                self.launch_choice('manual', board='board-preview', launch=session)
                record = json.loads(Path(self.cli_full(
                    'activate', '--duty-text', 'Verify launch', '--duty-expected', 'Stay manual'
                ).stdout.strip()).read_text())
                self.assertNotIn('unattended_start', record)
                self.cli_full('deactivate')
                (self.home / 'lat/board-preview/sent-log.jsonl').unlink()

    def test_unreadable_preview_record_starts_manual(self):
        self.defaults(global_='[unattended]\nmode = "unattended"\n')
        (self.home / 'lat/board-preview/sent-log.jsonl').mkdir(parents=True)
        for session in ('session1', 'session2'):
            self.env['CODEX_THREAD_ID'] = session
            record = json.loads(Path(self.cli_full(
                'activate', '--duty-text', 'Verify launch', '--duty-expected', 'Stay manual'
            ).stdout.strip()).read_text())
            self.assertNotIn('unattended_start', record)
            self.cli_full('deactivate')

    def test_stale_or_other_controllers_launch_leaves_default_manual(self):
        self.launch_choice('unattended', age=61)
        self.launch_choice('unattended', name='unrelated')
        self.cli_full('activate', '--duty-text', 'Verify launch', '--duty-expected', 'Stay manual')
        self.assertFalse(self.grant_path().exists())

    def test_automation_duty_leaves_grant_to_board_task_command(self):
        self.env['HCOM_TAG'] = 'auto-test-abcdef'
        self.defaults(global_='[unattended]\nmode = "unattended"\n')
        self.cli_full('activate', '--duty-text', 'Scheduled work', '--duty-expected', 'Finish work')
        self.cli_full('duty', '--text', 'Scheduled work', '--expected', 'Finish work')
        self.assertFalse(self.grant_path().exists())

    def test_board_launch_applies_to_one_session_and_its_first_round_only(self):
        self.launch_choice('unattended')
        duty = ('--duty-text', 'Verify launch', '--duty-expected', 'Check the grant')
        self.cli_full('activate', *duty)
        self.assertEqual(self.grant()['version'], 1)
        self.cli_full('deactivate')
        self.cli_full('activate', *duty)
        self.assertFalse(self.grant_path(2).exists())
        self.env['CODEX_THREAD_ID'] = 'session2'
        self.cli_full('activate', *duty)
        self.assertFalse(self.grant_path().with_name('session2-r1.json').exists())

    def test_invalid_settings_remain_manual_even_with_board_selection(self):
        self.defaults(global_='[unattended]\nmax_hours = 0\n')
        self.launch_choice('unattended')
        result = self.cli_full('activate', '--duty-text', 'Verify launch', '--duty-expected', 'Stay manual')
        self.assertIn('max_hours', result.stderr)
        self.assertFalse(self.grant_path().exists())

    def test_closing_pending_start_keeps_later_duty_manual(self):
        self.defaults(global_='[unattended]\nmode = "unattended"\n')
        for sid, from_board in (('session1', True), ('session2', False)):
            with self.subTest(from_board=from_board):
                self.env.update(CODEX_THREAD_ID=sid, HCOM_INSTANCE_NAME=sid)
                if from_board:
                    self.launch_choice('unattended', name=sid)
                self.cli_full('activate')
                self.assertEqual(self.unattended('status')['state'], 'pending-goal')
                self.unattended('close', '--reason', 'off')
                self.cli_full('duty', '--text', 'Verify launch', '--expected', 'Stay manual')
                self.assertEqual(self.unattended('status')['state'], 'manual')
                path = self.grant_path().with_name(f'{sid}-r1.json')
                self.assertEqual(json.loads(path.read_text())['versions'], [])

    def test_older_lat2_record_without_round_can_read_and_close_grant(self):
        state = self.home / 'lat2/sessions/codex-session1.json'
        state.parent.mkdir(parents=True)
        state.write_text(json.dumps(dict(version=2, status='active', session_id='session1',
                                        client='codex', workspace=str(self.home))))
        path = self.grant_path()
        path.parent.mkdir(parents=True)
        version = dict(version=1, ended_at=None, started_at=datetime.now(timezone.utc).isoformat(),
                       stop=dict(max_hours=1))
        path.write_text(json.dumps(dict(session='session1', round=1, versions=[version])))
        self.assertEqual(self.unattended('status')['state'], 'active')
        self.unattended('close', '--reason', 'off')
        self.assertEqual(self.unattended('status')['state'], 'manual')
        self.assertEqual(self.grant()['end_reason'], 'off')

    def test_new_round_binds_new_agent_name(self):
        self.in_herdr()
        self.cli_full('activate')
        self.cli_full('deactivate')
        self.env['HCOM_INSTANCE_NAME'] = 'ctl2'
        self.cli_full('activate')
        self.assertEqual(self.names(), ['ctl2'])
        self.assertIn('ctl2', self.bound()['session1']['questions_path'])

    def test_damaged_bindings_do_not_fail_activation(self):
        self.in_herdr()
        self.cli_full('activate')
        file = self.config / 'bindings.json'
        data = json.loads(file.read_text())
        good = data['bindings']['session1']
        for broken in ('text', {k: v for k, v in good.items() if k != 'questions_path'}):
            data['bindings']['session1'] = broken
            file.write_text(json.dumps(data))
            self.cli_full('activate')
            self.assertEqual(self.bound()['session1'], good)
        file.write_text('[]')
        self.assertIn('board binding failed', self.cli_full('activate').stderr)

    def test_resume_in_new_pane_refreshes_binding(self):
        self.in_herdr()
        self.cli_full('activate')
        self.env['HERDR_PANE_ID'] = 'p2'
        payload = json.dumps(dict(hook_event_name='SessionStart', source='resume',
                                  session_id='session1', cwd=str(self.home)))
        subprocess.run([sys.executable, CLI, 'session', 'hook', '--client', 'codex'], env=self.env,
                       cwd=self.home, input=payload, text=True, capture_output=True, check=True)
        self.assertEqual(self.bound()['session1']['herdr_pane'], 'p2')

    def test_compact_or_resume_in_the_launch_pane_keeps_a_refreshed_location(self):
        self.in_herdr()
        self.cli_full('activate')
        file = self.config / 'bindings.json'
        moved = dict(herdr_workspace='w9', herdr_tab='w9:t9', herdr_pane='w9:p9',
                     pane_confirmed_at='2026-12-22T00:00:00Z')
        def hook(source):
            payload = json.dumps(dict(hook_event_name='SessionStart', source=source,
                                      session_id='session1', cwd=str(self.home)))
            subprocess.run([sys.executable, CLI, 'session', 'hook', '--client', 'codex'], env=self.env,
                           cwd=self.home, input=payload, text=True, capture_output=True, check=True)
        data = json.loads(file.read_text())
        data['bindings']['session1'].update(moved)
        file.write_text(json.dumps(data))
        for refresh in (lambda: hook('compact'), lambda: hook('resume'), lambda: self.cli_full('activate')):
            refresh()
            self.assertEqual(self.bound()['session1'], data['bindings']['session1'])
        # A binding from before launch panes were stored: a compaction is never a new launch.
        del data['bindings']['session1']['launch_pane']
        file.write_text(json.dumps(data))
        hook('compact')
        self.assertEqual(self.bound()['session1']['herdr_pane'], 'w9:p9')
        self.env.update(HERDR_WORKSPACE_ID='w3', HERDR_TAB_ID='w3:t3', HERDR_PANE_ID='w3:p3')
        hook('resume')
        bound = self.bound()['session1']
        self.assertEqual((bound['herdr_workspace'], bound['herdr_pane']), ('w3', 'w3:p3'))
        self.assertNotIn('pane_confirmed_at', bound)

    def test_confirmed_move_of_an_older_binding_survives_reactivation_in_the_same_launch(self):
        self.in_herdr()
        for client, variable in (('codex', 'CODEX_THREAD_ID'), ('claude', 'CLAUDE_CODE_SESSION_ID'),
                                 ('agy', 'ANTIGRAVITY_CONVERSATION_ID')):
            with self.subTest(client=client):
                sid = client + '-old'
                self.env[variable] = sid
                self.cli_full('activate', '--client', client)
                file = self.config / 'bindings.json'
                data = json.loads(file.read_text())
                del data['bindings'][sid]['launch_pane']  # Written by an earlier version.
                file.write_text(json.dumps(data))
                pane = dict(workspace_id='w9', tab_id='w9:t9', pane_id='w9:p9')
                subprocess.run([sys.executable, '-c', '''
import json, sys
sys.path.insert(0, sys.argv[1])
import bindings
before = bindings.resolve_session_binding(sys.argv[2])
assert bindings.record_pane(sys.argv[2], json.loads(sys.argv[3]), expected=before) == "recorded"
''', str(SKILL / 'herdr-panel'), sid, json.dumps(pane)], env=self.env, check=True)
                self.cli_full('activate', '--client', client)
                bound = self.bound()[sid]
                self.assertEqual((bound['herdr_workspace'], bound['herdr_pane']), ('w9', 'w9:p9'))
                self.assertIn('pane_confirmed_at', bound)

    def test_activation_inside_herdr_starts_the_watcher_for_every_client(self):
        import shutil
        cli = self.home / 'copy/lat/scripts/lat.py'
        shutil.copytree(CLI.parent, cli.parent, ignore=shutil.ignore_patterns('__pycache__'))
        shutil.copytree(SKILL / 'herdr-panel', self.home / 'copy/lat/herdr-panel',
                        ignore=shutil.ignore_patterns('__pycache__'))
        with (cli.parent / 'lat_watch.py').open('a') as script:
            script.write("\ndef ensure_running(record):\n    with open('starts', 'a') as f: print(record['client'], file=f)\n")
        def activate(client, sid):
            self.env.update({'codex': dict(CODEX_THREAD_ID=sid), 'claude': dict(CLAUDE_CODE_SESSION_ID=sid),
                             'agy': dict(ANTIGRAVITY_CONVERSATION_ID=sid)}[client])
            subprocess.run([sys.executable, cli, 'session', 'activate', '--client', client], env=self.env,
                           cwd=self.home, text=True, capture_output=True, check=True)
        activate('codex', 'outside')
        self.assertFalse((self.home / 'starts').exists())
        self.in_herdr()
        for client in ('codex', 'claude', 'agy'):
            activate(client, client + '1')
        self.assertEqual((self.home / 'starts').read_text().split(), ['codex', 'claude', 'agy'])

    def test_outside_herdr_activate_succeeds_with_hint(self):
        result = self.cli_full('activate')
        self.assertEqual(self.names(), [])
        self.assertIn('Not inside Herdr', result.stderr)
        self.assertIn('lat_panel.py bind', result.stderr)
        self.assertEqual(self.cli_full('deactivate').returncode, 0)
