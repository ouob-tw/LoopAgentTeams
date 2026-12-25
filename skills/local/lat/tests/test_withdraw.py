"""Withdrawing a question, and the reminders that it may be out of date (#1065). Fake model, disposable folders."""
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

SKILL = Path(__file__).resolve().parents[1]
CLI, PANEL = SKILL / 'scripts/lat.py', SKILL / 'herdr-panel/lat_panel.py'
sys.path[:0] = [str(SKILL / 'scripts'), str(SKILL / 'herdr-panel')]
import questions  # noqa: E402

CLIENTS = {'codex': 'CODEX_THREAD_ID', 'claude': 'CLAUDE_CODE_SESSION_ID', 'agy': 'ANTIGRAVITY_CONVERSATION_ID'}
# Answers the Decision endpoint from `replies` ({text in the card: score or fault}); no other network.
FAKE = r"""
import io, json, os, runpy, socket, sys, time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import OpenerDirector

def no_network(*args, **kwargs):
    raise AssertionError('Network access is forbidden in this test')

def fake_open(self, request, data=None, timeout=None):
    body = json.loads(request.data)
    assert request.full_url == 'https://openrouter.ai/api/v1/decisions' and timeout == 2
    root = Path(os.environ['DECISION_FIXTURE'])
    with (root / 'requests.jsonl').open('a') as stream:
        stream.write(json.dumps(body) + '\n')
    replies = json.loads((root / 'replies').read_text())
    if not body['state'].startswith('<card>'):
        reply = replies.get('no-reply', 0)
    else:
        reply = next((score for text, score in replies.items()
                      if text in body['state'].split('</card>')[0]), 0)
    if isinstance(reply, str) and reply.startswith('after '):
        time.sleep(float(reply.split()[1]))
        reply = 0.9
    if reply == 'refused':
        raise URLError(ConnectionRefusedError())
    if isinstance(reply, str) and reply.startswith('http '):
        raise HTTPError(request.full_url, int(reply.split()[1]), 'private', {}, io.BytesIO())
    text = reply[4:] if isinstance(reply, str) else json.dumps({'answers': {'q': {'noul': reply}}})
    response = io.BytesIO(text.encode())
    response.status = 200
    return response

socket.socket.connect = no_network
OpenerDirector.open = fake_open
sys.argv.pop(0)
sys.path[0] = str(Path(sys.argv[0]).parent)
runpy.run_path(sys.argv[0], run_name='__main__')
"""


class Withdraw(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='lat1065-')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.lat = self.root / '.lat'
        self.env = dict(HOME=tmp.name, XDG_CONFIG_HOME=str(self.root / 'config'), XDG_STATE_HOME=str(self.root / 'state'),
                        HERDR_PLUGIN_CONFIG_DIR=str(self.root / 'panel-config'), PATH='/usr/bin:/bin',
                        HERDR_PLUGIN_STATE_DIR=str(self.root / 'panel-state'), DECISION_FIXTURE=tmp.name)
        (self.root / 'fake.py').write_text(FAKE)
        self.model({})
        self.key = self.root / 'config/lat/openrouter.env'
        self.key.parent.mkdir(parents=True)
        self.key.touch(mode=0o600)
        self.key.write_text('OPENROUTER_API_KEY=fixture-key\n')
        self.start('codex', 'one')

    def run_cli(self, *args, sid='one', client='codex', stdin='', script=CLI):
        env = dict(self.env, HCOM_INSTANCE_NAME=f'boss-{sid}', **{CLIENTS[client]: sid})
        return subprocess.run([sys.executable, self.root / 'fake.py', script, *map(str, args)], env=env, cwd=self.root,
                              input=stdin, text=True, capture_output=True, timeout=60)

    def cli(self, *args, fail=False, **kwargs):
        result = self.run_cli(*args, **kwargs)
        self.assertEqual(result.returncode != 0, fail, (args, result.stdout, result.stderr))
        return result.stdout + result.stderr

    def start(self, client, sid):
        self.cli('session', 'activate', '--client', client, '--duty-text', '測試', '--duty-expected', '通過',
                 client=client, sid=sid)

    def ask(self, title, *extra, **kwargs):
        card = f'## {title}\n\n- A. 做這個\n- B. 做那個'
        out = self.cli('ask', '--client', kwargs.get('client', 'codex'), '--category', 'help', '--tried', '試過',
                       '--subject', 'none', *extra, stdin=card, **kwargs)
        return re.search(r'DECIDE: (\S+)', out)[1]

    def withdraw(self, key, reason='已不需要', source='commit abc', **kwargs):
        return self.cli('ask', '--client', kwargs.get('client', 'codex'), '--withdraw', key, '--reason', reason,
                        '--source', source, **kwargs)

    def model(self, replies):
        (self.root / 'replies').write_text(json.dumps(replies))

    def asked_model(self):
        path = self.root / 'requests.jsonl'
        found = [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
        path.unlink(missing_ok=True)
        return [body for body in found if body['state'].startswith('<card>')]

    def hook(self, event, client='codex', sid='one', **payload):
        out = self.run_cli('session', 'hook', '--client', client, client=client, sid=sid, stdin=json.dumps(
            dict(hook_event_name=event, session_id=sid, cwd=str(self.root), **payload)))
        self.assertEqual(out.returncode, 0, out.stderr)
        return json.loads(out.stdout) if out.stdout else {}

    def stop(self, message='進度回報。\n\nDONE: 已完成', **payload):
        return self.hook('Stop', last_assistant_message=message, **payload).get('reason', '')

    def record(self, key):
        return (self.lat / f'decisions/{key}.md').read_text()

    def panel(self, sid='one'):
        path = self.lat / f'questions/boss-{sid}.md'
        return path.read_text() if path.exists() else ''

    def files(self):
        return {path: path.read_bytes() for path in self.lat.rglob('*') if path.is_file() and path.suffix != '.lock'}

    def board(self, sid='one'):
        out = self.cli('board', 'questions', '--questions', self.lat / f'questions/boss-{sid}.md', script=PANEL)
        return [item['id'] for item in json.loads(out)['questions']]

    def processed(self, sid='one'):
        out = self.cli('board', 'answered', '--questions', self.lat / f'questions/boss-{sid}.md', script=PANEL)
        return {item['id']: item['answer'] for item in json.loads(out)['files'][0]['questions']}

    def waiting(self, sid='one'):
        import bindings
        return bindings.waiting_count(self.lat / f'questions/boss-{sid}.md', self.lat / 'decisions')

    def submit(self, key, path=None):
        path = path or self.lat / 'questions/boss-one.md'
        section = questions._question_section(path.read_text(), key)
        saved = questions.write_question_answer(path, key, 1, questions._section_sha256(section),
                                                questions.QuestionAnswer('single', ('A. 做這個',), '', ''))
        return questions.submit_question_answers(path, {key: (1, saved['section_sha256'])})

    # --- the command

    def test_withdrawal_is_recorded_and_leaves_the_board(self):
        first, second = self.ask('要換資料庫嗎？'), self.ask('要改版面嗎？')
        other = self.record(second)
        self.withdraw(first, '改用\n## D2\n- status: answered', '使用者 | 訊息')
        text = self.record(first)
        self.assertIn('- status: withdrawn\n', text.split('\n## ')[0])
        self.assertRegex(text, r'\n## 撤回\n\n- 原因：改用\n  ## D2\n  - status: answered\n- 依據：使用者 \| 訊息\n'
                               r'- 時間：\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00\n\Z')
        self.assertNotIn('\n## 答覆', text)
        self.assertEqual((self.board(), self.waiting(), self.record(second)), ([second], 1, other))
        self.assertEqual(self.processed(), {first: '已撤回，沒有答覆。原因：改用，## D2，- status: answered'})
        before = self.files()
        self.assertIn('not pending', self.withdraw(first, fail=True))
        self.assertEqual(self.files(), before)

    def test_an_interrupted_withdrawal_finishes_with_its_first_reason(self):
        key = self.ask('要換資料庫嗎？')
        path, record = self.lat / 'questions/boss-one.md', self.lat / f'decisions/{key}.md'
        real = questions._replace_locked, questions._append_archive
        for broken in ('_append_archive', '_replace_locked'):
            with self.subTest(broken=broken):
                panel, text, archive = path.read_text(), record.read_text(), questions._archive_path(path)

                def fail(target, *args, **kwargs):
                    if broken == '_append_archive' or Path(target) == path:
                        raise OSError('interrupted')
                    return real[0](target, *args, **kwargs)
                setattr(questions, broken, fail)
                try:
                    with self.assertRaisesRegex(OSError, 'interrupted'):
                        questions.withdraw_question([path], record, '第一個原因', '依據', now=None)
                finally:
                    questions._replace_locked, questions._append_archive = real
                time_line = re.search(r'- 時間：.*', record.read_text())[0]
                self.assertEqual(self.waiting(), 0)
                self.withdraw(key, '第二個原因')
                self.assertEqual(self.board(), [])
                self.assertIn('第一個原因', self.processed()[key])
                self.assertNotIn('第二個原因', record.read_text())
                self.assertIn(time_line, record.read_text())
                self.assertEqual(archive.read_text().count(f'\n{key} · r1'), 1)
                path.write_text(panel), record.write_text(text), archive.unlink()

    def test_refusals_change_nothing(self):
        key, sent = self.ask('要換資料庫嗎？'), self.ask('要改版面嗎？')
        self.submit(sent)
        self.start('claude', 'two')
        foreign = self.ask('別人的題目？', client='claude', sid='two')
        voting = self.ask('投票中？')
        path = self.lat / f'decisions/{voting}.md'
        path.write_text(path.read_text().replace('- advisor: needs-human', '- advisor: voting'))
        for status in ('answered', 'approved', 'advisor-resolved', 'withdrawn', 'proxy-confirmed', 'assumed'):
            (self.lat / f'decisions/S-{status}.md').write_text(f'# S x\n\n- status: {status}\n- session: one\n- version: r1\n')
        before = self.files()
        for blank in ('', '  ', '\t\n', '\u3000'):
            self.assertIn('blank', self.withdraw(key, blank, fail=True))
            self.assertIn('blank', self.withdraw(key, source=blank, fail=True))
        self.assertIn('Record that answer first', self.withdraw(sent, fail=True))
        self.assertIn('not a question of this session', self.withdraw(foreign, fail=True))
        self.assertIn('not a question of this session', self.withdraw('D99', fail=True))
        self.assertIn('vote', self.withdraw(voting, fail=True))
        for status in ('answered', 'approved', 'advisor-resolved', 'withdrawn', 'proxy-confirmed', 'assumed'):
            self.assertIn(f'status: {status}', self.withdraw(f'S-{status}', fail=True))
        self.assertEqual(self.files(), before)

    def draft(self, key, text, note=''):
        path = self.lat / 'questions/boss-one.md'
        digest = questions._section_sha256(questions._question_section(path.read_text(), key))
        questions.write_question_answer(path, key, 1, digest, questions.QuestionAnswer('other', (), text, note))

    def test_text_typed_but_not_sent_is_kept_and_is_no_answer(self):
        first, second, third = (self.ask(title) for title in ('甲題？', '乙題？', '丙題？'))
        self.draft(first, '先等等\n### 小標\n- status: answered', '第二行\n備註：還有')
        out = self.withdraw(first)
        kept = '其他：先等等，### 小標，- status: answered，備註：第二行，備註：還有'
        self.assertIn(kept, out)
        self.assertIn('without sending it', out)
        path = self.lat / 'questions/boss-one.md'
        # A hand edit below the box, and an answer area without its box.
        text = path.read_text().replace('- [ ] 送出', '- [ ] 送出\n寫在框下面', 1)
        path.write_text(text[:text.rindex('答覆：')] + '答覆：沒有框\n')
        out = self.cli('session', 'deactivate', '--client', 'codex', '--force-unfinished', '--reason', '取消')
        self.assertIn('寫在框下面', out)
        self.assertIn('沒有框', out)
        shown = self.cli('board', 'answered', '--questions', path, script=PANEL)
        notes = {}
        for item in json.loads(shown)['files'][0]['questions']:
            self.assertTrue(item['answer'].startswith('已撤回，沒有答覆。'), item)
            notes[item['id']] = item['note']
        self.assertEqual(set(notes), {first, second, third})
        self.assertEqual(notes[first], '使用者打了字但沒有送出，不是答覆：' + kept)
        self.assertIn('寫在框下面', notes[second])
        self.assertIn('沒有框', notes[third])
        import lat_ask
        import lat_preauth
        for key in notes:
            self.assertNotIn('\n## 答覆', self.record(key))
            self.assertEqual(lat_preauth.latest_answer(self.record(key))[0], '')
            self.assertFalse(lat_ask.answered(self.root, 'one', key))

    def test_an_answer_sent_from_an_old_page_is_refused(self):
        key = self.ask('要換資料庫嗎？')
        path = self.lat / 'questions/boss-one.md'
        digest = questions._section_sha256(questions._question_section(path.read_text(), key))
        self.withdraw(key)
        late = questions.submit_question_answers(path, {key: (1, digest)})
        self.assertEqual(late['status'], 'question_changed')
        self.assertNotIn('\n## 答覆', self.record(key))

    def test_a_blocked_row_stays_blocked(self):
        for ticket, extra in (('1', ()), ('2', ('--depends', '1'))):
            self.cli('ledger', 'add', '--client', 'codex', '--ticket', ticket, '--stage', 'impl', '--agent', 'dev', *extra)
        key = self.ask('要換資料庫嗎？', '--row', '1')
        self.assertIn('--replaces ' + key, self.withdraw(key))
        self.assertIn('withdrawn', self.cli('ledger', 'unblock', '--client', 'codex', '1', fail=True))
        import lat_ledger
        rows = lat_ledger.read(lat_ledger.current(self.root, 'one'))['items']
        self.assertEqual([(row['status'], row['blocked_reason']) for row in rows], [('blocked', key)] * 2)
        new = self.ask('那改用哪個？', '--row', '1', '--replaces', key)
        self.assertIn(f'Wait for a human answer to {new}', self.cli('ledger', 'unblock', '--client', 'codex', '1', fail=True))

    def rows(self, sid):
        import lat_ledger
        return [(row['ticket'], row['status']) for row in lat_ledger.read(lat_ledger.current(self.root, sid))['items']]

    def test_a_row_of_an_earlier_controller_is_cancelled_in_its_own_ledger(self):
        two = dict(client='claude', sid='two')
        self.cli('ledger', 'add', '--client', 'codex', '--ticket', '1', '--stage', 'impl', '--agent', 'dev')
        key = self.ask('要換資料庫嗎？', '--row', '1')
        self.start('claude', 'two')
        self.cli('ledger', 'add', '--client', 'claude', '--ticket', '9', '--stage', 'impl', '--agent', 'dev', **two)
        self.retire('one', 'two')
        old = self.lat / 'v2/ledgers/one-r1.json'
        card = '## 改用哪個？\n\n- A. 做這個\n- B. 做那個'
        messages = [self.withdraw(key, **two),
                    self.cli('ask', '--client', 'claude', '--category', 'help', '--tried', 'x', '--subject', 'none',
                             '--row', '1', '--replaces', key, stdin=card, fail=True, **two),
                    self.cli('ledger', 'unblock', '1', '--ledger', old, fail=True, **two),
                    self.cli('ledger', 'check', '--ledger', old, fail=True, **two)]
        for out in messages:
            self.assertIn(f'--ledger {old}', out)
            self.assertIn('add the work again', out)
            self.assertNotIn(f'--replaces {key}', out)
        self.assertEqual((self.rows('one'), self.rows('two')), ([('1', 'blocked')], [('9', 'assigned')]))
        # Run the printed command, as the controller would.
        words = shlex.split(re.search(r'`uv run --no-project python (.+?)`', messages[0])[1])
        self.assertEqual(Path(words[0]).resolve(), CLI)
        self.cli(*words[1:], **two)
        self.assertEqual((self.rows('one'), self.rows('two')), ([('1', 'cancelled')], [('9', 'assigned')]))

    # --- the list on a user message

    def test_each_client_lists_every_waiting_question_on_a_user_message(self):
        for client in CLIENTS:
            with self.subTest(client=client):
                sid = f'list-{client}'
                self.start(client, sid)
                self.assertEqual(self.hook('UserPromptSubmit', client, sid, prompt='進度如何？'), {})
                keys = [self.ask(title, client=client, sid=sid) for title in ('第一題？', '第二題？', '第三題？')]
                path = self.lat / f'decisions/{keys[0]}.md'
                path.write_text(re.sub(r'- asked-at: .*', '- asked-at: 2026-12-23T17:30:00+00:00', path.read_text()))
                for prompt in ('<hcom>', '<hcom><hcom>', '<hcom>[inform #12] a → b: hi</hcom>', '[lat-watch] Read unread',
                               '[request #12] a → b: 做這個', '<task-notification>\n<task-id>x</task-id></task-notification>'):
                    self.assertEqual(self.hook('UserPromptSubmit', client, sid, prompt=prompt), {}, prompt)
                for prompt in ('進度如何？', '改用 hcom 嗎', '<hcom>[inform #12] a → b: hi</hcom>\n改做別的'):
                    text = self.hook('UserPromptSubmit', client, sid, prompt=prompt)['hookSpecificOutput']['additionalContext']
                    self.assertEqual(re.findall(r'^- (\S+) r1 「', text, re.M), keys)
                    self.assertIn(f'- {keys[0]} r1 「第一題？」, asked 2026-12-24 01:30 (Asia/Taipei)', text)
                    self.assertIn(f'ask --client {client} --withdraw ID', text)
        self.assertEqual(self.asked_model(), [])

    def test_a_broken_question_folder_does_not_hold_the_users_message(self):
        self.ask('要換資料庫嗎？')
        (self.lat / 'questions/broken.md').write_bytes(b'\xff\xfe')
        self.assertEqual(self.hook('UserPromptSubmit', prompt='進度如何？'), {})

    # --- the model at the end of a turn

    def test_a_question_at_seven_tenths_is_named_once(self):
        keys = [self.ask(title) for title in ('甲題？', '乙題？', '丙題？')]
        self.model({'甲題': 0.9, '乙題': 0.7, '丙題': 0.6999})
        before = self.files()
        # Below the threshold passes, and one block carries the other checks' messages too.
        reason = self.stop('已把乙題做完。token=abcdefgh\n\nNO REPLY: 處理中')
        self.assertIn('DECIDE:', reason)
        self.assertEqual(re.findall(r'^- (\S+) r1 「', reason, re.M), keys[:2])
        sent = self.asked_model()
        self.assertEqual(len(sent), 3)
        for body in sent:
            self.assertEqual((body['model'], body['provider']), ('liquid/d1.3-20261210', {'data_collection': 'deny'}))
            self.assertIn('- A. 做這個\n- B. 做那個', body['state'])
            self.assertIn('已把乙題做完', body['state'])
            self.assertNotIn('abcdefgh', body['state'])
        self.stop('已把乙題做完。\n\nDONE: 已完成', stop_hook_active=True)
        self.assertEqual(self.asked_model(), [])
        self.model({})
        self.assertNotIn('overtaken', self.stop())
        self.assertEqual({p: b for p, b in self.files().items() if 'decisions' in str(p) or 'questions' in str(p)},
                         {p: b for p, b in before.items() if 'decisions' in str(p) or 'questions' in str(p)})

    def test_stale_question_warning_allows_resending_decide_in_the_same_turn_end(self):
        key = self.ask('換個格式？')
        self.model({'換個格式': 0.9})
        self.assertIn('overtaken', self.stop(f'DECIDE: {key} r1'))
        self.assertEqual(self.stop(f'仍需你選擇。\nDECIDE: {key} r1', stop_hook_active=True), '')
        self.model({})
        self.assertIn(f'NO REPLY: 等待 {key}', self.stop(f'DECIDE: {key} r1'))

    def test_voting_answered_or_no_questions_ask_no_model(self):
        self.stop()
        voting, sent = self.ask('投票中？'), self.ask('已送出？')
        path = self.lat / f'decisions/{voting}.md'
        path.write_text(path.read_text().replace('- advisor: needs-human', '- advisor: voting'))
        self.submit(sent)
        reason = self.stop()
        self.assertIn(f'NO REPLY: 等待 {voting}、{sent}', reason)
        self.assertIn('NO REPLY:', self.stop(f'DECIDE: {sent} r1'))
        self.assertEqual(self.stop(f'NO REPLY: 等待 {voting}、{sent} 處理'), '')
        self.assertEqual(self.asked_model(), [])

    def test_many_questions_share_one_time_limit_and_failures_end_the_turn(self):
        titles = [f'第{number}題？' for number in range(1, 6)]
        for title in titles:
            self.ask(title)
        self.model({title: 'after 0.6' for title in titles})
        started = time.monotonic()
        self.assertIn('overtaken', self.stop('進度。\n\nDONE: 好'))
        self.assertLess(time.monotonic() - started, 2.9)  # five waits of 0.6 s in a row would be 3 s
        self.model({title: 'after 30' for title in titles})
        started = time.monotonic()
        self.assertNotIn('overtaken', self.stop())
        self.assertLess(time.monotonic() - started, 5)
        for fault in ('refused', 'http 401', 'http 429', 'http 500', 'raw not json', 'raw ', 'raw {}',
                      'raw {"answers":{"q":{"noul":"0.9"}}}', 'raw {"answers":{"q":{"noul":NaN}}}', -1, 1.5):
            with self.subTest(fault=fault):
                self.model({title: fault for title in titles})
                self.assertNotIn('overtaken', self.stop())
        self.model({titles[0]: 0.9, titles[1]: 'http 500'})
        self.assertEqual(len(re.findall(r'^- D\d+ r1 「', self.stop(), re.M)), 1)
        self.asked_model()
        self.key.unlink()
        self.assertNotIn('overtaken', self.stop())
        self.assertEqual(self.asked_model(), [])

    # --- the end of a session

    def retire(self, sid, successor):
        """What `handover` does to the questions and the session record, without its HCOM steps."""
        import lat_ask
        with patch.dict(os.environ, {name: self.env[name] for name in ('XDG_STATE_HOME', 'HERDR_PLUGIN_CONFIG_DIR')}):
            lat_ask.hand_over(self.root, sid, successor)
        state = self.root / f'state/lat2/sessions/codex-{sid}.json'
        state.write_text(json.dumps(dict(json.loads(state.read_text()), status='inactive',
                                         successor_session=successor)))

    def test_deactivate_refuses_and_force_withdraws(self):
        keys = [self.ask('甲題？'), self.ask('乙題？')]
        before = self.files()
        out = self.cli('session', 'deactivate', '--client', 'codex', fail=True)
        for key in keys:
            self.assertIn(f'- {key} r1', out)
        self.assertEqual(self.files(), before)
        path = self.lat / f'decisions/{keys[1]}.md'
        path.write_text(path.read_text().replace('- advisor: needs-human', '- advisor: voting'))
        out = self.cli('session', 'deactivate', '--client', 'codex', '--force-unfinished', '--reason', '使用者取消')
        self.assertIn('Withdrew these open questions', out)
        for key, title in zip(keys, ('甲題？', '乙題？')):
            self.assertIn(f'- {key} r1 「{title}」', out)
            self.assertIn('- status: withdrawn', self.record(key))
            self.assertIn('- 原因：使用者取消\n- 依據：session deactivate --force-unfinished, session one\n', self.record(key))
        self.assertEqual((self.board(), self.waiting()), ([], 0))
        import lat_ask
        self.assertFalse(lat_ask.set_advisor(path, 'voting', 'publishing'))  # a late vote changes nothing

    def test_force_that_fails_midway_lists_what_it_withdrew(self):
        first, second = self.ask('甲題？'), self.ask('乙題？')
        panel = next(path for path in (self.lat / 'questions').glob('*.md') if f'\n{second} · r' in path.read_text())
        text = panel.read_text()
        panel.write_text(text + '\n' + text[text.index('## 乙題？'):])  # a damaged panel: the second card twice
        force = ('session', 'deactivate', '--client', 'codex', '--force-unfinished', '--reason', '使用者取消')
        out = self.cli(*force, fail=True)
        self.assertIn(f'- {first} r1 「甲題？」', out)
        self.assertNotIn(f'- {second} r1', out)
        self.assertIn('- status: withdrawn', self.record(first))
        self.assertIn('- status: pending', self.record(second))

    def test_force_with_an_unrecorded_answer_changes_nothing(self):
        self.ask('甲題？')
        sent = self.ask('乙題？')
        self.submit(sent)
        before = self.files()
        out = self.cli('session', 'deactivate', '--client', 'codex', '--force-unfinished', '--reason', 'x', fail=True)
        self.assertIn(f'already answered {sent}', out)
        self.assertEqual(self.files(), before)

    def test_questions_follow_a_handover(self):
        key = self.ask('要換資料庫嗎？')
        self.assertEqual(self.stop(f'DECIDE: {key} r1'), '')
        self.start('claude', 'two')
        self.retire('one', 'two')
        self.assertIn('- status: pending', self.record(key))
        self.assertEqual((self.board(), self.board('two'), self.waiting('two')), ([], [key], 1))
        text = self.hook('UserPromptSubmit', 'claude', 'two', prompt='如何？')['hookSpecificOutput']['additionalContext']
        self.assertIn(f'- {key} r1', text)
        self.model({'資料庫': 0.9})
        two = dict(client='claude', sid='two')
        self.assertIn(f'- {key} r1', self.stop(**two))
        self.model({})
        self.assertEqual(self.stop(f'等你決定。\n\nDECIDE: {key} r1', **two), '')
        self.assertIn(key, self.cli('session', 'deactivate', '--client', 'claude', fail=True, **two))
        self.withdraw(key, **two)
        self.assertEqual((self.board('two'), self.waiting('two')), ([], 0))


if __name__ == '__main__':
    unittest.main()
