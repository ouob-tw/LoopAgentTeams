"""Ask CLI and its questions on the panel."""
import argparse
from collections import Counter
import contextlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.error import URLError

SKILL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SKILL / 'scripts'))
sys.path.insert(0, str(SKILL / 'herdr-panel'))
import questions
import lat_ask as ask
import lat_ask_votes as ask_votes


class Questions(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.root = Path(home.name)
        self.lat = self.root / '.lat'
        self.panel = self.lat / 'questions/orch.md'
        self.decisions = self.lat / 'decisions'
        env = patch.dict(os.environ, dict(HOME=home.name, XDG_CONFIG_HOME=home.name,
                                        XDG_STATE_HOME=home.name, XDG_CACHE_HOME=home.name,
                                        XDG_DATA_HOME=home.name, HCOM_INSTANCE_NAME='orch',
                                        CODEX_THREAD_ID='sid'), clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.record = dict(session_id='sid', client='codex', workspace=home.name,
                           round=1, status='active', version=2)
        session = self.root / 'lat2/sessions/codex-sid.json'
        session.parent.mkdir(parents=True)
        session.write_text(json.dumps(self.record))
        real_run = subprocess.run

        def guarded_run(command, **kwargs):
            if 'lat_ask_voter.py' in str(command[1:2]) or Path(command[0]).name in ('codex', 'claude', 'agy'):
                raise AssertionError('Advisor calls must use fake voters')
            return real_run(command, **kwargs)

        guard = patch('subprocess.run', side_effect=guarded_run)
        guard.start()
        self.addCleanup(guard.stop)
        self.parser = argparse.ArgumentParser()
        ask.register(self.parser.add_subparsers(required=True))

    def cli(self, *args, card='## Pick\n\nA. Alpha\nB. Beta\nC. Gamma'):
        out = io.StringIO()
        with patch('sys.stdin', io.StringIO(card)), contextlib.redirect_stdout(out):
            ns = self.parser.parse_args(args)
            ns.func(ns)
        return out.getvalue()

    def test_card_limits_and_answer(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            self.cli('ask')
        for i, sizes in enumerate(((40, 800, 1500), (41, 800, 1500),
                                   (40, 801, 1500), (40, 800, 1501))):
            title, body, details = ['題' * n for n in sizes]
            card = f'## {title}\n\n{body}\n\n【詳細資訊】\n{details}\n【詳細資訊結束】'
            if i:
                with self.assertRaisesRegex(ValueError, '.*'.join(map(str, sizes))):
                    self.cli('ask', '--subject', 'none', '--category', 'spend', '--free-text', card=card)
            else:
                self.cli('ask', '--subject', 'none', '--category', 'spend', '--free-text', card=card)
                question, = questions.parse_questions(self.panel.read_text())
                self.assertEqual(questions.question_details(question), details)
                questions.record_chat_answer(self.panel, self.decisions, 'D1', 'Yes', 'chat')
                self.assertTrue(ask.answered(self.root, 'sid', 'D1'))
        self.assertEqual(len(list(self.decisions.glob('*.md'))), 1)

    def ledger(self):
        ledger = unittest.mock.Mock()
        rows = [dict(id=i, status='in_progress') for i in range(1, 8)]
        ledger.read.return_value = dict(items=rows)
        def block(workspace, sid, row, key):
            self.assertEqual((workspace, sid), (self.root, 'sid'))
            self.assertEqual(rows[row - 1]['status'], 'in_progress')
            rows[row - 1].update(status='blocked', blocks={str(row): dict(decision=key)})
        ledger.block_question.side_effect = block
        return ledger

    def votes(self, choices=(), *, barrier=None, **by_tool):
        calls = []
        replies = {tool: iter(by_tool.get(tool, choices)) for tool in ('codex', 'claude', 'agy')}
        attempt = Counter()
        lock = threading.Lock()
        previous = subprocess.run

        def run(command, **kwargs):
            # Spending limits find the project folder; a deletion's restore check runs its test's stand-ins.
            if command[0] in ('git', 'crontab', 'trash-put', 'trash-restore'):
                return previous(command, **kwargs)
            if Path(command[1]).name == 'lat_ask_voter.py':
                self.assertEqual(command[2], '120')
                command = command[4:]
            else:
                self.assertEqual(command[0], sys.executable)
                self.assertEqual(len(command), 4)
                self.assertEqual(Path(command[1]).name, 'spawn.py')
                self.assertEqual(command[2], 'plan')
                self.assertIn(command[3], ('advisor-codex', 'advisor-claude', 'advisor-claude-unattended'))
                tool = command[-1].split('-')[1]
                model = 'gpt-test' if tool == 'codex' else 'claude-test'
                return subprocess.CompletedProcess(command, 0, json.dumps([[model, 'medium']]))
            prompt = command[command.index('-p') + 1] if command[0] == 'agy' else kwargs['input']
            expected = {
                'codex': ['codex', 'exec', '--ephemeral', '--skip-git-repo-check', '--sandbox',
                          'read-only', '-c', 'model_reasoning_effort="medium"', '--model', 'gpt-test', '-'],
                'claude': ['claude', '-p', '--no-session-persistence', '--tools', '',
                           '--model', 'claude-test', '--effort', 'medium'],
                'agy': ['agy', '--model', 'gemini-4-hydrogen-medium', '-p', prompt]}
            self.assertEqual(command, expected[command[0]])
            self.assertTrue(kwargs['check'])
            self.assertGreater(kwargs['timeout'], 0)
            tool = command[0]
            with lock:
                calls.append((tool, prompt))
                attempt[tool] += 1
                number = attempt[tool]
                vote = next(replies[tool])
            if barrier:
                barrier.wait()
            if isinstance(vote, Exception):
                raise vote
            if isinstance(vote, bytes):
                return subprocess.CompletedProcess(command, 0, vote.decode())
            result = vote if isinstance(vote, dict) else dict(
                vote=vote, must_ask='none', reason=f'{tool} reason {number}')
            return subprocess.CompletedProcess(command, 0, json.dumps(result))

        fake = patch('subprocess.run', side_effect=run)
        fake.start()
        self.addCleanup(fake.stop)
        return calls

    def test_parallel_independent_votes_decide_by_majority(self):
        calls = self.votes(codex='A', claude='B', agy='B', barrier=threading.Barrier(3, timeout=5))
        self.assertIn('advisor-resolved B', self.cli('ask', '--subject', 'none', '--category', 'technical'))
        self.assertCountEqual([tool for tool, _ in calls], ['codex', 'claude', 'agy'])
        self.assertEqual(len({prompt for _, prompt in calls}), 1)
        self.assertNotIn('Previous opinions', calls[0][1])

    def test_independent_then_debate_and_override(self):
        calls = self.votes(codex='AB', claude='BB', agy='CA')
        self.cli('ask', '--subject', 'none', '--category', 'technical')
        self.assertFalse(self.panel.exists())
        first, second = calls[:3], calls[3:]
        self.assertCountEqual([tool for tool, _ in second], ['codex', 'claude', 'agy'])
        self.assertEqual(len({prompt for _, prompt in first}), 1)
        self.assertEqual(len({prompt for _, prompt in second}), 1)
        for tool in ('codex', 'claude', 'agy'):
            self.assertIn(f'{tool} reason 1', second[0][1])
        self.cli('ask', '--reopen', 'D1')
        self.assertEqual(ask.pending(self.root, 'sid'), ['D1'])
        questions.record_chat_answer(self.panel, self.decisions, 'D1', 'A', 'user correction')
        self.assertTrue(ask.answered(self.root, 'sid', 'D1'))

    def test_three_tied_debate_rounds_send_all_reasons_to_user(self):
        calls = self.votes(codex='AAAA', claude='BBBB', agy='CCCC')
        with patch.dict(sys.modules, lat_ledger=self.ledger()):
            self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'technical',
                                             '--blocked-work', 'build', '--row', '1'))
        self.assertEqual(Counter(tool for tool, _ in calls), dict(codex=4, claude=4, agy=4))
        text = (self.decisions / 'D1.md').read_text()
        self.assertIn('- status: pending', text)
        self.assertIn('- blocked work: build', text)
        body = questions.parse_questions(self.panel.read_text())[-1]['body']
        for tool, model in [('codex', 'gpt-test'), ('claude', 'claude-test'), ('agy', 'gemini-4-hydrogen-medium')]:
            self.assertIn(model, text)
            self.assertIn(f'{tool} reason 4', body)

    def test_routes_and_global_override(self):
        calls = self.votes(['A'] * 4 + ['human'])
        for category in ('technical', 'assumption', 'sample', 'other'):
            self.cli('ask', '--subject', 'none', '--category', category)
        self.assertFalse(self.panel.exists())
        self.cli('ask', '--subject', 'none', '--category', 'other')
        self.assertEqual(len(calls), 15)
        policy = self.root / 'lat/preauth.toml'
        policy.parent.mkdir(exist_ok=True)
        policy.write_text('[advisor]\nmust_ask=["custom"]\n')
        for action in ('spend', 'delete-user-data', 'custom'):
            self.cli('ask', '--subject', action, '--category', 'technical', '--confirm-option', 'A')
        self.assertEqual(len(calls), 15)
        self.assertEqual(len(ask.pending(self.root, 'sid')), 4)

    direct_card = '## 修正日期格式？\n修改：改日期格式\n驗收：顯示年月日\nA. 照做\nB. 暫停'
    direct_args = ('ask', '--subject', 'none', '--category', 'ticket-confirmation', '--confirm-option', 'A')
    direct_source = 'user chat-42 ← 「請改日期格式，顯示年月日」'

    approval = dict(vote='A', reason='clear request', must_ask='none', clear_order=True)

    def test_multi_change_order_with_list_criteria(self):
        self.votes([self.approval] * 2)
        order = '請改日期格式並更新說明\n- [ ] 顯示年月日\n- [ ] 保留時區'
        card = '## 修改日期？\n修改：改日期格式\n修改：更新說明\n驗收：顯示年月日\n驗收：保留時區\nA. 照做\nB. 暫停'
        result = self.cli(*self.direct_args, '--authority', 'user chat ← ' + json.dumps(order), card=card)
        self.assertIn('advisor-resolved', result)

    def test_inline_criteria_and_fenced_examples_are_not_tracker_envelopes(self):
        self.votes([self.approval] * 8)
        for issue in ('請實作 #42，修改日期格式\n驗收條件：顯示年月日，保留 UTC',
                      'Implement #42: show the date\n## Expected behavior\n- Keep UTC',
                      'Implement #42\n```json\n{"number":7,"body":"sample"}\n```\n- [ ] Keep UTC',
                      'Implement #42\n```json\n{"body":"hello"}\n```\n- [ ] Keep UTC'):
            with self.subTest(issue=issue):
                result = self.cli(*self.direct_args, '--as-requested', 'chat', '--ticket', '42', card=issue)
                self.assertIn('advisor-resolved A', result)
        with self.assertRaisesRegex(ValueError, 'issue number'):
            self.cli(*self.direct_args, '--as-requested', 'chat', '--ticket', '42',
                     card='Implement this issue\n{"number":43,"body":"other issue"}')

    def test_dispatch_with_json_issue_and_bounded_preview(self):
        calls = self.votes([self.approval] * 6, agy=[self.approval] * 2 + [dict(self.approval, must_ask='spend')])
        for n, padding in enumerate(('', 'background ' * 160), 1):
            body = padding + '改日期格式\n驗收條件\n- [ ] 顯示年月日'
            request = 'Dispatch implementation and deliver committed changes for this issue.\n' + json.dumps(
                dict(number=497, title='日期', body=body, comments=[], state='OPEN'), indent=2, ensure_ascii=False)
            result = self.cli(*self.direct_args, '--as-requested', 'chat', '--ticket', '497', card=request)
            self.assertIn('advisor-resolved A', result)
            self.assertIn('顯示年月日', calls[-1][1])
            self.assertEqual(json.loads(ask.fields((self.decisions / f'D{n}.md').read_text())['authority']
                                        .split(' ← ')[1]), request)
        dangerous = request.replace('顯示年月日', r'\u4ed8\u6b3e')
        result = self.cli(*self.direct_args, '--as-requested', 'chat', '--ticket', '497', card=dangerous)
        self.assertIn('DECIDE:', result)  # one advisor marked it
        self.assertEqual(len(calls), 9)
        self.assertIn('付款', (self.decisions / 'D3.md').read_text())


    def test_verbatim_issue_becomes_the_entire_proposal(self):
        calls = self.votes([self.approval] * 6)
        issues = [
            'What to build\nShow the date\nAcceptance criteria\n- [ ] Use ISO dates\n- [ ] Keep UTC',
            '已決定的做法\n- 改日期格式\n驗收條件\n1. 顯示年月日\n2. 保留時區',
            '## 修改\n更新日期格式\n## 驗收條件\n- [ ] 顯示年月日',
        ]
        for n, issue in enumerate(issues, 1):
            with self.subTest(issue=issue):
                result = self.cli(*self.direct_args, '--as-requested', 'chat', '--ticket', '42',
                                  card='Implement issue #42\n' + issue)
                self.assertIn(f'D{n} advisor-resolved A', result)
                self.assertIn('Use ISO dates' if n == 1 else '顯示年月日', calls[-1][1])
        self.assertFalse(self.panel.exists())
        self.cli('ask', '--reopen', 'D1')
        questions.record_chat_answer(self.panel, self.decisions, 'D1', 'B', 'stop')
        self.assertTrue(ask.answered(self.root, 'sid', 'D1'))

    def issue_json(self, number, title, criteria, extra=''):
        body = f'用戶說的話照抄。{extra}\n\n## 驗收條件\n' + ''.join(f'- [ ] {c}\n' for c in criteria)
        return json.dumps(dict(number=number, title=title, body=body), ensure_ascii=False)

    def stored_card(self, key):
        text = (self.decisions / f'{key}.md').read_text()
        return json.loads(text.split('\n## Card\n\n    ', 1)[1].splitlines()[0])

    def test_ticket_card_names_the_ticket_and_lists_its_criteria(self):
        self.votes([dict(self.approval, clear_order=False)] * 20)
        words = '用戶：「請把匯入改名\n    並支援匯出」'
        criteria = [f'第 {n} 項條件' for n in range(1, 7)]
        stdin = words + '\n' + self.issue_json(10, '匯入標明 Glextor；匯出設定、還原、每天自動備份', criteria)
        self.assertIn('DECIDE: D1', self.cli(*self.direct_args, '--as-requested', 'chat', '--ticket', '10',
                                             card=stdin))
        card = self.stored_card('D1')
        title, _, main, details = ask.sections(card)
        self.assertEqual(title, '照 #10「匯入標明 Glextor；匯出設定、還原、每天自動備份」做嗎？')
        self.assertIn('驗收：第 1 項條件', main)
        self.assertIn('（另有 2 項，見詳細資訊）', main)
        self.assertEqual(details.count('請把匯入改名'), 1)
        self.assertIn('- 驗收：第 6 項條件', details)
        self.assertNotRegex(card, r'(?m)^(?: {4}|\t)')
        self.assertEqual(ask.listed_options(card), 'A 照票做 / B 要調整')
        question, = questions.parse_questions(self.panel.read_text())
        self.assertEqual(questions.parse_question_options(question).kind, 'single')
        # gh's plain page works too, and a long title is cut to fit.
        page = ('請照做\ntitle:\t' + '很長的票名' * 10 + '\nstate:\tOPEN\nnumber:\t11\n--\n'
                '## 驗收條件\n- [ ] 顯示年月日\n')
        self.cli(*self.direct_args, '--as-requested', 'chat', '--ticket', '11', card=page)
        title, _, main, details = ask.sections(self.stored_card('D2'))
        self.assertTrue(title.startswith('照 #11「很長的票名') and title.endswith('…」做嗎？'), title)
        # gh's plain page cannot show where the issue ends, so all of stdin stays readable.
        self.assertEqual(main.splitlines()[0], '驗收：顯示年月日')
        self.assertTrue(details.startswith('請照做\n ## 驗收條件'), details)
        self.assertNotIn('state:', details)
        # Words appended after a long page stay visible.
        long_page = page.replace('## 驗收條件', '背景說明。' * 300 + '\n## 驗收條件') + '另外請保留備份'
        self.cli(*self.direct_args, '--as-requested', 'chat', '--ticket', '11', card=long_page)
        self.assertIn('另外請保留備份', ask.sections(self.stored_card('D3'))[3])

    def test_terminal_on_stdin_is_refused_at_once_instead_of_waiting(self):
        class Terminal(io.StringIO):
            def isatty(self):
                return True

            def read(self, *args):
                raise AssertionError('ask waited for typing')
        with patch('sys.stdin', Terminal()), self.assertRaisesRegex(ValueError, "<<'EOF' on the last line"):
            ns = self.parser.parse_args(['ask', '--subject', 'none', '--category', 'spend', '--free-text'])
            ns.func(ns)

    def test_input_that_stays_open_and_empty_is_refused_after_a_short_wait(self):
        flags = ['ask', '--subject', 'none', '--category', 'spend', '--free-text']
        read, write = os.pipe()  # what an agent's shell gives a command without a heredoc
        self.addCleanup(os.close, write)
        with open(read) as stream, patch('sys.stdin', stream), patch.object(ask, 'CARD_WAIT', 0.2), \
                self.assertRaisesRegex(ValueError, "<<'EOF' on the last line"):
            ns = self.parser.parse_args(flags)
            ns.func(ns)
        read, write = os.pipe()
        os.write(write, '## Pick\n\nfree text'.encode())
        os.close(write)
        with open(read) as stream, patch('sys.stdin', stream), contextlib.redirect_stdout(io.StringIO()):
            ns = self.parser.parse_args(flags)
            ns.func(ns)
        self.assertEqual(len(questions.parse_questions(self.panel.read_text())), 1)

    def test_card_shaped_stdin_is_refused_with_the_fix(self):
        card = ('## 確認 #10「匯入」照這張票做？\n\n- A. 照票做（建議）\n- B. 要調整\n\n'
                '【詳細資訊】\n## 驗收條件\n- [ ] 改名\n【詳細資訊結束】')
        with self.assertRaisesRegex(ValueError, 'gh issue view N --json number,title,body'):
            self.cli(*self.direct_args, '--as-requested', 'chat', '--ticket', '10', card=card)
        self.assertFalse(self.decisions.exists() and any(self.decisions.iterdir()))

    def test_tickets_from_one_order_are_confirmed_together(self):
        calls = self.votes(['human'] * 20)
        words = '用戶：「三件事一起做」'
        stdin = '\n'.join([words, self.issue_json(10, '匯入', ['改名']),
                           self.issue_json(11, '列出小組件', ['列出', '進設定', '提示']),
                           self.issue_json(12, '套用到全部', ['勾選'])])
        self.assertIn('DECIDE: D1', self.cli(*self.direct_args, '--as-requested', 'chat',
                                             '--ticket', '10,11,12', card=stdin))
        title, _, main, details = ask.sections(self.stored_card('D1'))
        self.assertEqual(title, '照 #10、#11、#12 這 3 張票做嗎？')
        for line in ('**#10「匯入」**：驗收 1 項', '**#11「列出小組件」**：驗收 3 項', '驗收：進設定',
                     '**#12「套用到全部」**：驗收 1 項'):
            self.assertIn(line, main)
        self.assertEqual(details.count('三件事一起做'), 1)
        self.assertIn('其餘項目（#11）：\n- 驗收：提示', details)
        self.assertEqual(ask.listed_options(self.stored_card('D1')), 'A 全部照票做 / B 要調整')
        self.assertIn('提示', calls[-1][1])  # advisors still read every issue in full
        for tickets, text in (('10,11', words + '\n' + self.issue_json(10, '匯入', ['改名'])),
                              ('10,10', stdin), ('10,x', stdin)):
            with self.subTest(tickets=tickets), self.assertRaises(ValueError):
                self.cli(*self.direct_args, '--as-requested', 'chat', '--ticket', tickets, card=text)
        # A deletion in any one ticket still goes to the user, on one advisor's mark.
        risky = stdin.replace('- [ ] 勾選', '- [ ] 刪除使用者資料')
        self.assertNotEqual(risky, stdin)
        calls = self.votes([self.approval], claude=[dict(self.approval, must_ask='delete-user-data')])
        self.assertIn('DECIDE:', self.cli(*self.direct_args, '--as-requested', 'chat',
                                          '--ticket', '10,11,12', card=risky))
        self.assertEqual(len(calls), 3)
        self.assertIn('刪除使用者資料', calls[0][1])

    def test_ticket_card_edges_from_review(self):
        self.votes(['human'] * 40)
        run = lambda tickets, stdin: self.cli(*self.direct_args, '--as-requested', 'chat',
                                              '--ticket', tickets, card=stdin).split('DECIDE: ')[1].split()[0]
        # A three-digit ticket with a 30-character name still fits the 40-character title.
        key = run('947', self.issue_json(947, '名' * 30, ['改好']))
        title, _, _, details = ask.sections(self.stored_card(key))
        self.assertLessEqual(len(title), 40)
        self.assertTrue(title.startswith('照 #947「名'), title)
        # No words around the issue: the details quote its opening paragraph, not the JSON.
        self.assertEqual(details, '用戶說的話照抄。')
        # A fenced example before the real issue is skipped, not mistaken for the end of input.
        stdin = ('請做 #43\n```json\n{"number": 7, "body": "sample"}\n```\n'
                 + self.issue_json(43, '真的票', ['條件甲']))
        title, _, main, _ = ask.sections(self.stored_card(run('43', stdin)))
        self.assertEqual((title, main.splitlines()[0]), ('照 #43「真的票」做嗎？', '驗收：條件甲'))
        # Fences and indentation in the user's words stay text, not a code block.
        stdin = '請照做：\n```\nrm -rf build\n```\n        縮排的一行\n' + self.issue_json(44, '票', ['條件'])
        card = self.stored_card(run('44', stdin))
        self.assertNotRegex(card, r'(?m)^(?:[ \t]*(?:```|~~~)| {4}|\t)')
        self.assertIn('\\`\\`\\`', card)
        stdin = '請照做：\n>     ```\n> code\n> ```\n- ~~~\n' + self.issue_json(46, '票', ['條件'])
        card = self.stored_card(run('46', stdin))
        self.assertNotRegex(card, r'(?m)(?<!\\)(?:```|~~~)|^> {2,}')
        # An issue with prose but no list shows its text in the details, as the body promises.
        bare = json.dumps(dict(number=47, title='票', body='## Problem\nThe dates are wrong.'))
        _, _, main, details = ask.sections(self.stored_card(run('47', bare)))
        self.assertIn('原文在詳細資訊', main)
        self.assertIn('The dates are wrong.', details)
        prose = json.dumps(dict(number=49, title='票', body='Please show dates in ISO format.'))
        self.assertEqual(ask.sections(self.stored_card(run('49', prose)))[3].count('ISO format'), 1)
        prose = json.dumps(dict(number=50, title='票', body='請改日期格式。\n\n## 問題\n日期顯示不一致。'),
                           ensure_ascii=False)
        self.assertEqual(ask.sections(self.stored_card(run('50', prose)))[3].count('請改日期格式'), 1)
        # A four-backtick example around a three-backtick fence is one example.
        stdin = ('請做 #48\n````md\n```json\n{"number": 7, "body": "sample"}\n```\n````\n'
                 + self.issue_json(48, '票', ['條件']))
        self.assertTrue(run('48', stdin).startswith('D'))
        # A criterion repeated past the preview is still listed in the details.
        _, _, main, details = ask.sections(self.stored_card(run('45', self.issue_json(45, '票', ['同一條'] * 6))))
        self.assertIn('（另有 2 項，見詳細資訊）', main)
        self.assertEqual(details.count('- 驗收：同一條'), 2)

    def test_one_card_for_several_tickets_is_a_direct_order_only_when_each_is_named(self):
        calls = self.votes([self.approval] * 20)
        issues = self.issue_json(42, '甲', ['條件甲']) + '\n' + self.issue_json(43, '乙', ['條件乙'])
        bare = self.issue_json(42, '甲', ['條件甲']) + '\n' + json.dumps(dict(number=43, title='乙', body='just do it'))
        for direct, card in (
                # The #43 object alone is no evidence the user asked for it.
                (False, '請實作 #42\n' + issues),
                (True, '請實作 #42 和 #43\n' + issues),
                # A number inside the other ticket's own body does not count as the user naming it.
                (False, '請實作 #42\n' + issues.replace('條件乙', 'show 43 rows')),
                # A count in the user's words is not a ticket number.
                (False, 'Implement #42 and show 43 rows\n' + issues),
                (True, '請做 42 號和 issue 43\n' + issues),
                (False, '請實作 #42，修正第43列的日期格式\n' + issues),
                (False, '請實作 #42，清單每頁顯示 43 張票\n' + issues),
                # A checklist in the user's words does not stand in for a ticket that has none.
                (False, '請實作 #42 和 #43\n- [ ] date shown\n' + bare)):
            with self.subTest(card=card):
                self.cli(*self.direct_args, '--as-requested', 'chat', '--ticket', '42,43', card=card)
                self.assertIn(f'"direct_ticket": {json.dumps(direct)}', calls[-1][1])

    def test_unchanged_issue_without_clear_evidence_goes_to_the_user(self):
        unclear = dict(self.approval, clear_order=False)
        def mark(item):
            return dict(self.approval, must_ask=item)
        calls = self.votes(['human', self.approval, self.approval, unclear],
                           agy=[self.approval, mark('spend'), mark('delete-user-data'), self.approval])
        for order, issue in [('請實作 #42', '稍微改一下'), ('請實作 #42', '修改\n- [ ] 付款'),
                             ('請實作 #42', '修改\n- [ ] 刪除使用者資料'),
                             ('要不要做 #42？', '改日期格式\n- [ ] 顯示年月日')]:
            result = self.cli(*self.direct_args, '--as-requested', 'chat', '--ticket', '42',
                              card=order + '\n' + issue)
            self.assertIn('DECIDE:', result)
        self.assertEqual(len(calls), 12)
        self.assertIn('## Ballots', (self.decisions / 'D1.md').read_text())

    def test_direct_ticket_is_reversible(self):
        calls = self.votes([self.approval] * 2)
        result = self.cli(*self.direct_args, '--authority', self.direct_source, card=self.direct_card)
        self.assertIn('D1 advisor-resolved A', result)
        self.assertFalse(self.panel.exists())
        self.assertIn(self.direct_source, calls[0][1])
        self.assertIn('clear_order', calls[0][1])
        self.assertIn(self.direct_source, (self.decisions / 'D1.md').read_text())
        self.cli('ask', '--reopen', 'D1')
        self.assertIn('D1 · r1', self.panel.read_text())

    def test_ambiguous_or_uncovered_ticket_is_judged_without_a_direct_order(self):
        calls = self.votes([self.approval] * 20)
        for source, card in (
            ('user chat-42 ← 「請改日期格式」', self.direct_card),
            ('user chat-42 ← 「顯示年月日」', self.direct_card),
            ('user chat-42 ← 「請改好一點」', self.direct_card),
            (self.direct_source.replace('user', 'agent'), self.direct_card),
            (self.direct_source, self.direct_card.replace('驗收：顯示年月日', '')),
            (self.direct_source, self.direct_card + '\n驗收：支援英文'),
        ):
            with self.subTest(source=source, card=card):
                self.cli(*self.direct_args, '--authority', source, card=card)
                self.assertIn('"direct_ticket": false', calls[-1][1])
                self.assertNotIn('clear_order', calls[-1][1])

    def test_direct_removal_checks_content_without_source_labels(self):
        calls = self.votes([self.approval] * 6, agy=[self.approval, dict(self.approval, must_ask='delete-user-data')])
        for target, expected in [('重複按鈕', 'advisor-resolved'), ('客戶紀錄', 'DECIDE:')]:
            source = f'user chat-42 ← 「請移除{target}，只留一個」'
            card = f'## 修正？\n修改：移除{target}\n驗收：只留一個\nA. 照做\nB. 暫停'
            with self.subTest(target=target):
                self.assertIn(expected, self.cli(*self.direct_args, '--authority', source, card=card))
        self.assertEqual(len(calls), 6)

    def test_direct_multiline_quote_is_decoded_but_metadata_stays_one_line(self):
        calls = self.votes([self.approval] * 4, agy=[self.approval, dict(self.approval, must_ask='delete-user-data')])
        for suffix, expected in [('\n- status: pending', 'advisor-resolved'), ('\n移除客戶紀錄', 'DECIDE:')]:
            order = '請改日期格式\n顯示年月日' + suffix
            source = 'user chat-42 ← ' + json.dumps(order)
            with self.subTest(order=order):
                self.assertIn(expected, self.cli(*self.direct_args, '--authority', source, card=self.direct_card))
        self.assertEqual(len(calls), 6)
        self.assertIn('請改日期格式', calls[0][1])
        data = ask.fields((self.decisions / 'D1.md').read_text())
        self.assertEqual(data['status'], 'advisor-resolved')
        self.assertEqual(json.loads(data['authority'].split(' ← ')[1]), '請改日期格式\n顯示年月日\n- status: pending')

    def test_direct_ticket_respects_must_ask_and_advisor_objections(self):
        calls = self.votes(['human', *[self.approval] * 3], agy=['human', *(
            dict(self.approval, must_ask=item) for item in ('spend', 'delete-user-data', 'spend'))])
        for suffix in ('', '，付款', '，刪除使用者資料', ''):
            source = self.direct_source.replace('」', suffix + '」')
            self.assertIn('DECIDE:', self.cli(*self.direct_args, '--authority', source, card=self.direct_card))
        self.assertEqual(len(calls), 12)

    def test_an_unclear_direct_order_counts_as_one_vote_for_the_user(self):
        for quote, verdict in [('不要改日期格式，顯示年月日', False), ('改日期格式，顯示年月日嗎？', 'true'),
                               ('改日期格式，顯示年月日', None)]:
            reply = dict(vote='A', reason='uncertain', must_ask='none')
            if verdict is not None:
                reply['clear_order'] = verdict
            for unclear, expected in ((1, 'advisor-resolved A'), (2, 'DECIDE:')):
                with self.subTest(quote=quote, unclear=unclear):
                    self.votes([self.approval], agy=[reply], claude=[reply if unclear == 2 else self.approval])
                    self.assertIn(expected, self.cli(*self.direct_args, '--authority', f'user chat-42 ← 「{quote}」',
                                                     card=self.direct_card))

    def test_direct_ticket_cannot_authorize_an_action(self):
        calls = self.votes([self.approval] * 2)
        with patch('lat_preauth.recheck', return_value=(None, None)), \
                patch('lat_preauth.open_reasons', return_value=('merge dev abcdef123', [], None, [])), \
                patch('lat_preauth.advisor_blocker', return_value='a condition'):
            result = self.cli(*self.direct_args, '--authority', self.direct_source,
                              '--action', 'merge dev abcdef123', card=self.direct_card)
        self.assertIn('DECIDE:', result)
        self.assertEqual(calls, [])  # only the user can answer it, so no advisor is asked

    def model(self, *replies):
        """The Decision Model: a score, raw response text or an exception per call."""
        key = self.root / 'lat/openrouter.env'
        key.parent.mkdir(exist_ok=True)
        key.touch(mode=0o600)
        key.write_text('OPENROUTER_API_KEY=fixture-key\n')
        calls, replies, extra = [], list(replies), []
        self.addCleanup(lambda: self.assertEqual(extra, [], 'model calls beyond the replies'))

        def opened(opener, request, data=None, timeout=None):
            self.assertEqual(request.full_url, 'https://openrouter.ai/api/v1/decisions')
            calls.append(json.loads(request.data))
            if not replies:
                extra.append(1)
                raise URLError('no reply left')
            reply = replies.pop(0)
            if isinstance(reply, Exception):
                raise reply
            if not isinstance(reply, str):
                reply = json.dumps({'answers': {'q': {'noul': reply}}, 'usage': {'cost': 0.00001}})
            response = io.BytesIO(reply.encode())
            response.status = 200
            return response

        fake = patch('urllib.request.OpenerDirector.open', opened)
        fake.start()
        self.addCleanup(fake.stop)
        return calls

    def test_help_card_goes_to_the_user_without_advisors_or_model(self):
        advisors, model = self.votes(), self.model()
        self.assertIn('DECIDE: D1 r1', self.cli('ask', '--subject', 'none', '--category', 'help', '--tried', 'ssh'))
        self.assertEqual((advisors, model), ([], []))
        self.assertNotIn('## Ballots', (self.decisions / 'D1.md').read_text())

    def test_card_only_the_users_own_trial_answers_skips_the_vote(self):
        advisors, model = self.votes(), self.model(0.5)
        card = '## 新版按得出來嗎？\npassword=hunter2\n\n- A. 可以\n- B. 不行\n\n【詳細資訊】\n背景\n【詳細資訊結束】'
        self.assertIn('DECIDE: D1 r1', self.cli('ask', '--subject', 'none', '--category', 'other', card=card))
        self.assertEqual(advisors, [])
        data = self.decision_fields('D1')
        self.assertEqual((data['status'], data['advisor'], data['hands-on']), ('pending', 'needs-human', '0.50'))
        self.assertIn('新版按得出來嗎', model[0]['state'])
        self.assertNotIn('hunter2', model[0]['state'])
        self.assertNotIn('背景', model[0]['state'])
        self.assertEqual(model[0]['provider'], {'data_collection': 'deny'})

    def test_low_score_or_unusable_model_leaves_the_vote_as_it_was(self):
        self.votes(['A'] * 5)
        self.model(0.49, 'not json', URLError(TimeoutError()), URLError(ConnectionRefusedError()))
        for number in range(1, 6):
            if number == 5:
                (self.root / 'lat/openrouter.env').unlink()
            self.assertIn(f'D{number} advisor-resolved A',
                          self.cli('ask', '--subject', 'none', '--category', 'technical'))
            self.assertNotIn('hands-on', self.decision_fields(f'D{number}'))

    def test_model_is_not_asked_about_cards_already_bound_for_the_user(self):
        self.votes(['A'] * 5)
        model = self.model()
        self.cli('ask', '--subject', 'publish', '--category', 'user-account')
        self.cli('ask', '--subject', 'spend', '--category', 'technical', '--confirm-option', 'A')
        self.assertEqual(model, [])

    def test_grant_bound_to_answer_and_three_decisions(self):
        self.votes(['human', *'AAA', 'human'], codex=['human', *'AAB', 'human'])
        self.cli('ask', '--subject', 'none', '--category', 'ticket-confirmation')
        self.assertEqual(ask.pending(self.root, 'sid'), ['D1'])
        self.cli('unattended', 'request', '--goal', 'ship', '--done', 'green', '--max-hours', '2',
                 '--scope', 'ticket-confirmation', 'assumption', 'sample')
        with self.assertRaises(ValueError):
            self.cli('unattended', 'create', '--evidence', 'D2')
        questions.record_chat_answer(self.panel, self.decisions, 'D2', 'A', 'chat')
        self.cli('unattended', 'create', '--evidence', 'D2')
        self.assertEqual(json.loads(self.cli('unattended', 'status'))['version']['goal'], 'ship')
        for i, (category, status, flags) in enumerate((
                ('ticket-confirmation', 'proxy-confirmed', ['--confirm-option', 'A', '--match', 'green ← 「ship」 chat']),
                ('assumption', 'assumed', ['--assume-class', 'test', '--revert', 'Beta']),
                ('sample', 'prototype-decided', ['--sample', 'example.html'])), 3):
            if category == 'sample':
                model = self.model(0)  # one score, for the ask after the grant ends
            self.cli('ask', '--subject', 'none', '--category', category, *flags)
            path = self.decisions / f'D{i}.md'
            text = path.read_text()
            for line in (f'- status: {status}', '- advisor: proxy ', '- session: sid', '- grant: r1 v1', '- decided-at: '):
                self.assertIn(line, text)
            self.assertRegex(text, r'0 agy .* A must_ask=none')
            opinions = text.split('## 參謀意見\n\n', 1)[1].split('\n## ', 1)[0]
            expected = ('claude', 'agy') if category == 'sample' else ('codex', 'claude')
            if category == 'sample':
                self.assertEqual(model, [])
            self.assertEqual([line.split('（')[0] for line in opinions.splitlines() if line],
                             [f'- {tool}' for tool in expected])
            self.assertEqual(opinions.count('：agree；'), 2)
        review = self.cli('unattended', 'review')
        self.assertIn('D3', review)
        self.assertNotIn('D4', review)
        self.cli('unattended', 'close', '--reason', 'quota')
        self.assertIsNone(json.loads(self.cli('unattended', 'status'))['version'])
        with self.assertRaises(ValueError):
            self.cli('unattended', 'create', '--evidence', 'D2')
        self.cli('ask', '--subject', 'none', '--category', 'ticket-confirmation', '--authority', 'Spec')
        self.assertIn('D6', ask.pending(self.root, 'sid'))

    def test_spec_review_must_match_ticket(self):
        calls = self.votes(['human'] * 4)
        spec = self.root / 'spec.md'
        block = '**共識 v2**\n- **目標**：完成。'
        spec.write_text(block + '\n# Spec\n')
        args = ('ask', '--subject', 'none', '--category', 'spec-confirmation', '--ticket', '42', '--spec', str(spec))
        with patch.dict(sys.modules, lat_ledger=self.ledger()) as modules:
            ledger = modules['lat_ledger']
            row = dict(stage='spec-review', status='done', ticket='43')
            ledger.read.return_value = dict(items=[row])
            with self.assertRaisesRegex(ValueError, 'spec-review'):
                self.cli(*args)
            self.assertEqual(calls, [])
            row['ticket'] = '42'
            self.cli(*args)
            row['status'] = 'open'
            spec.write_text(block + '\n# Spec\n- skip-review: one module, no format changes')
            self.cli(*args)
        self.assertEqual(len(ask.pending(self.root, 'sid')), 2)
        import hashlib
        for path in self.decisions.glob('*.md'):
            self.assertIn('- consensus: v2 ' + hashlib.sha256(block.encode()).hexdigest(), path.read_text())

    confirm_card = ('## 照這份規格做嗎？\n共識 v1，審查通過。\n\n- A. 照規格做（建議）\n- B. 要調整\n\n'
                    '➡️ A：和你說的一致。\n\n【詳細資訊】\n背景說明\n【詳細資訊結束】')

    def on_behalf(self):
        """The three kinds of question advisors settle in the user's place, as ask arguments."""
        spec = self.root / 'spec.md'
        spec.write_text('**共識 v1**\n- **目標**：改日期格式。\n\n# Spec\n- skip-review: small\nBODY-ONLY-DETAIL\n')
        return {'spec-confirmation': ('--spec', str(spec)), 'ticket-confirmation': (), 'requirement': ()}

    def answered_on_board(self):
        import board
        entry, = board.board_answered([self.panel])
        self.assertIsNone(entry['error'])
        return {question['id']: question for question in entry['questions']}

    def test_majority_settles_what_the_user_would_confirm(self):
        for n, (category, flags) in enumerate(self.on_behalf().items(), 1):
            with self.subTest(category=category):
                calls = self.votes(codex='A', claude='A', agy='B')
                result = self.cli('ask', '--subject', 'none', '--category', category, *flags, card=self.confirm_card)
                self.assertEqual(result, f'D{n} advisor-resolved A\n')
                self.assertEqual(len(calls), 3)
                self.assertIn('depart from an intent the user already stated', calls[0][1])
                self.assertEqual('BODY-ONLY-DETAIL' in calls[0][1], category == 'spec-confirmation')
                text = (self.decisions / f'D{n}.md').read_text()
                self.assertEqual(ask.fields(text)['settled-by'], '參謀 2:1 定案')
                for opinion in ('- codex（投 A），gpt-test：codex reason 1', '- claude（投 A），claude-test：claude reason 1',
                                '- agy（投 B），gemini-4-hydrogen-medium：agy reason 1'):
                    self.assertIn(opinion, text.split('\n## 參謀意見\n', 1)[1])
                shown = self.answered_on_board()[f'D{n}']
                self.assertEqual((shown['title'], shown['status'], shown['kind']),
                                 ('照這份規格做嗎？', 'recorded', 'single'))
                self.assertEqual(shown['answer'], '參謀 2:1 定案：A. 照規格做')
                self.assertIn('不是你的答覆', shown['context'])
                for reason in ('codex（投 A）：codex reason 1', 'claude（投 A）：claude reason 1',
                               'agy（投 B）：agy reason 1'):
                    self.assertIn(reason, shown['context'])
                self.assertEqual(shown['details'], '背景說明')
                self.assertEqual([option['label'] for option in shown['options']], ['照規格做', '要調整'])
        self.assertFalse(self.panel.exists())
        self.assertEqual(ask.pending(self.root, 'sid'), [])
        self.assertIn('- consensus: v1 ', (self.decisions / 'D1.md').read_text())
        self.assertFalse(ask.answered(self.root, 'sid', 'D1'))

    def test_no_majority_or_one_mandatory_item_still_asks_the_user(self):
        for category, flags in self.on_behalf().items():
            for item in ('spend', 'delete-user-data', 'launch-experience'):
                with self.subTest(category=category, declared=item):
                    calls = self.votes('A')
                    self.assertIn('DECIDE:', self.cli('ask', '--subject', item, '--category', category, '--confirm-option', 'A', *flags,
                                                      card=self.confirm_card))
                    self.assertEqual(calls, [])
                with self.subTest(category=category, flagged=item):
                    self.votes('A', agy=[dict(vote='A', reason='policy', must_ask=item)])
                    self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', category, *flags,
                                                      card=self.confirm_card))
            for votes in (dict(codex='AAAA', claude='BBBB', agy=['human'] * 4), dict(codex=['human'], claude=['human'], agy='A')):
                with self.subTest(category=category, votes=votes):
                    self.votes(**votes)
                    self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', category, *flags,
                                                      card=self.confirm_card))
        self.assertEqual(self.answered_on_board(), {})

    def test_one_advisor_cannot_hold_back_two_matching_votes_on_a_publish_question(self):
        mark = dict(vote='A', reason='goes public', must_ask='publish')
        for n, (category, flags) in enumerate([*self.on_behalf().items(), ('other', ())], 1):
            with self.subTest(category=category):
                calls = self.votes('A', agy=[mark])
                self.assertEqual(self.cli('ask', '--subject', 'publish', '--category', category, *flags,
                                          card=self.confirm_card), f'D{n} advisor-resolved A\n')
                self.assertEqual(len(calls), 3)
                shown = self.answered_on_board()[f'D{n}']
                self.assertEqual(shown['answer'], '參謀 3:0 定案：A. 照規格做')
                self.assertIn('不是你的答覆', shown['context'])
                self.assertFalse(ask.answered(self.root, 'sid', f'D{n}'))

    def test_two_advisors_saying_ask_the_user_sends_it_to_the_user(self):
        mark = dict(vote='A', reason='goes public', must_ask='publish')
        for votes in (dict(codex=['human'], claude=['human'], agy='A'), dict(codex=[mark], claude=[mark], agy='A'),
                      dict(codex=['human'], claude=[mark], agy='A')):
            with self.subTest(votes=votes):
                self.votes(**votes)
                self.assertIn('DECIDE:', self.cli('ask', '--subject', 'publish', '--category', 'requirement',
                                                  card=self.confirm_card))

    def test_advisors_are_told_to_choose_and_to_name_what_only_the_user_knows(self):
        calls = self.votes('A')
        self.cli('ask', '--subject', 'publish', '--category', 'other')
        prompt = calls[0][1]
        self.assertIn('name the missing information', prompt)
        self.assertNotIn('cite existing authority', prompt)
        self.assertIn('later steps have their own check and are not launch-experience', prompt)
        items = json.loads(re.search(r'The mandatory items are (\[.*?\])\.', prompt)[1])
        self.assertEqual(items, ['spend', 'delete-user-data', 'launch-experience'])

    def test_words_about_money_or_deletion_are_left_to_the_advisors_marks(self):
        spec = Path(self.on_behalf()['spec-confirmation'][1])
        cards = dict(plain=self.confirm_card.replace('背景說明', '頁面列出付款紀錄，可刪除使用者資料'), D110=self.D110)
        policy = self.root / 'lat/preauth.toml'
        policy.parent.mkdir()
        policy.write_text('[advisor]\nmust_ask=["刪除使用者資料"]\n')
        for category in self.on_behalf():
            flags = self.on_behalf()[category]
            spec.write_text(spec.read_text().replace('改日期格式', '刪除使用者資料'))
            for name, card in cards.items():
                with self.subTest(category=category, card=name):
                    calls = self.votes('A')
                    args = ('ask', '--subject', 'none', '--category', category, *flags)
                    self.assertIn('advisor-resolved A', self.cli(*args, card=card))
                    self.assertEqual(len(calls), 3)
                    self.assertIn('Go through every option', calls[0][1])
                    for tool in ('codex', 'claude', 'agy'):
                        for item in ('spend', 'delete-user-data', '刪除使用者資料'):
                            self.votes(**{**dict(codex='A', claude='A', agy='A'),
                                          tool: [dict(vote='A', reason='really does', must_ask=item)]})
                            self.assertIn('DECIDE:', self.cli(*args, card=card))
        # Another category, subject or an action keeps the shortcut.
        for flags in (('--subject', 'none', '--category', 'other'), ('--subject', 'publish', '--category', 'requirement')):
            calls = self.votes('A')
            self.assertIn('DECIDE:', self.cli('ask', *flags, card=cards['plain']))
            self.assertEqual(calls, [])

    def test_the_users_other_must_ask_rules_still_match_by_their_words(self):
        policy = self.root / 'lat/preauth.toml'
        policy.parent.mkdir()
        policy.write_text('[advisor]\nmust_ask=["對外公告"]\n')
        calls = self.votes('A')
        self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'requirement',
                                          card=self.confirm_card.replace('背景說明', '要發對外公告')))
        self.assertEqual(calls, [])

    # D110 of line-bridge, 2026-12-24: a feature ticket whose criteria mention invoices, records and deletion.
    D110 = ('## 照 #48「收到語音訊息時轉成文字處理」做嗎？\n驗收：擁有者或使用者白名單的人在私訊傳語音，小號會聽懂並回覆\n'
            '驗收：不在白名單的人和群組，語音不下載也不辨識\n（另有 4 項，見詳細資訊）\n\n- A. 照票做\n- B. 要調整\n\n【詳細資訊】\n'
            '- 驗收：同意開發票、作廢、折讓的那一句必須打字\n- 驗收：每次辨識都帶 `X-Allow-Data-Collection: false`，音檔不會被語音服務收集\n'
            '- 驗收：音檔和文字照 `retention_days` 一起刪除；日誌不記內容與完整 ID；看板對話頁看得到轉出的文字\n'
            '- 驗收：金鑰另放 0600 檔案\n【詳細資訊結束】')

    def test_the_real_d110_card_was_stopped_by_words_alone(self):
        self.assertTrue(ask.keyword_backstop('ticket-confirmation', self.D110, ['spend', 'delete-user-data']))

    def test_overruled_settlement_leaves_the_board(self):
        self.votes('AA')
        for _ in range(2):
            self.cli('ask', '--subject', 'none', '--category', 'requirement', card=self.confirm_card)
        self.cli('ask', '--reopen', 'D1')
        self.assertEqual(list(self.answered_on_board()), ['D2'])
        questions.record_chat_answer(self.panel, self.decisions, 'D1', 'B. 要調整', 'chat')
        self.assertEqual(list(self.answered_on_board()), ['D2'])
        self.assertTrue(ask.answered(self.root, 'sid', 'D1'))

    def test_settlement_survives_a_board_listing_failure(self):
        self.votes('A')
        self.lat.mkdir()
        (self.lat / 'questions').write_text('not a directory')
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            result = self.cli('ask', '--subject', 'none', '--category', 'requirement', card=self.confirm_card)
        self.assertEqual(result, 'D1 advisor-resolved A\n')
        self.assertIn('D1 is settled but not listed on the board', err.getvalue())

    def test_rejection_and_expiry_cannot_confirm(self):
        self.votes(['human'])
        for key, answer in [('D1', 'B'), ('D2', 'A')]:
            self.cli('unattended', 'request', '--goal', 'test', '--done', 'green',
                     '--max-hours', '1', '--scope', 'ticket-confirmation')
            questions.record_chat_answer(self.panel, self.decisions, key, answer, 'chat')
            if answer == 'B':
                with self.assertRaises(ValueError):
                    self.cli('unattended', 'create', '--evidence', key)
        self.cli('unattended', 'create', '--evidence', 'D2')
        future = ask.grants.now() + ask.grants.timedelta(hours=2)
        with patch('lat_ask_grants.now', return_value=future):
            self.assertIsNone(json.loads(self.cli('unattended', 'status'))['version'])
            with patch.dict(sys.modules, lat_ledger=self.ledger()) as modules:
                self.cli('ask', '--subject', 'none', '--category', 'ticket-confirmation', '--row', '2')
                modules['lat_ledger'].block_question.assert_called_once_with(self.root, 'sid', 2, 'D3')

    def test_qualified_approval_and_negative_confirmation(self):
        for key, note in [('D1', 'Only one hour'), ('D2', '')]:
            self.cli('unattended', 'request', '--goal', 'test', '--done', 'green',
                     '--max-hours', '2', '--scope', 'ticket-confirmation')
            question = questions.parse_questions(self.panel.read_text())[-1]
            answer = questions.QuestionAnswer('single', ('確認開啟',), '', note)
            questions.write_question_answer(self.panel, key, 1, questions.question_section_sha256(question), answer)
            question = questions.parse_questions(self.panel.read_text())[-1]
            questions.submit_question_answers(self.panel, {key: (1, questions.question_section_sha256(question))})
            result = questions._record_submitted_answers(self.panel, [key], self.decisions, None)
            self.assertTrue(result[0]['recorded'], result)
            if note:
                with self.assertRaises(ValueError):
                    self.cli('unattended', 'create', '--evidence', key)
        self.cli('unattended', 'create', '--evidence', 'D2')
        self.votes('BB')
        # Advisors asking for changes settle the question, but never as a proxy confirmation.
        result = self.cli('ask', '--subject', 'none', '--category', 'ticket-confirmation', '--confirm-option', 'A',
                          '--match', 'green ← 「test」 chat', card='## Confirm?\nA. Confirm\nB. Request changes')
        self.assertEqual(result, 'D3 advisor-resolved B\n')

    def test_fallback_card_bound_and_missing_panel_recovery(self):
        self.votes(codex=['first answer'], claude=['second answer'], agy=[FileNotFoundError(), FileNotFoundError()])
        self.lat.mkdir()
        obstruction = self.lat / 'questions'
        obstruction.write_text('not a directory')
        with patch.dict(sys.modules, lat_ledger=self.ledger()) as modules:
            with self.assertRaisesRegex(ValueError, '--publish'):
                self.cli('ask', '--subject', 'none', '--category', 'technical', '--row', '7', '--free-text',
                         card='## Limit\n' + 'x' * 800)
            modules['lat_ledger'].block_question.assert_called_once_with(self.root, 'sid', 7, 'D1')
            obstruction.rename(self.lat / 'old')
            self.cli('ask', '--publish', 'D1')
        question, = questions.parse_questions(self.panel.read_text())
        self.assertLessEqual(len(questions.question_context(question)), 800)
        self.assertIn('codex reason 1', question['body'])
        self.assertIn('claude reason 1', question['body'])

    def test_every_creation_path_needs_options(self):
        for card in ('## Plain\n\nNo options here', '## One\n\n- A. Only'):
            with self.assertRaisesRegex(ValueError, 'multiple-choice'):
                ask.save(self.root, 'sid', card, 'build')
        self.assertFalse(self.decisions.exists() and any(self.decisions.iterdir()))
        self.assertEqual(ask.save(self.root, 'sid', '## Name\n\nWhich account?', 'build', free_text=True), 'D1')
        self.assertEqual(ask.save(self.root, 'sid', '## Pick\n\n- A. Yes\n- B. No', 'build'), 'D2')

    def test_controller_panel_follows_the_session_record(self):
        session = self.root / 'lat2/sessions/codex-sid.json'
        session.write_text(json.dumps(dict(self.record, agent='Orch')))
        os.environ['HCOM_INSTANCE_NAME'] = 'nevimo'
        ask.save(self.root, 'sid', '## Pick\n\n- A. Yes\n- B. No', 'build')
        self.assertIn('\nD1 · r1 · 待答', self.panel.read_text())
        self.assertFalse((self.lat / 'questions/nevimo.md').exists())

    def test_handed_over_session_asks_the_successor(self):
        sessions = self.root / 'lat2/sessions'
        (sessions / 'codex-sid.json').write_text(json.dumps(dict(
            self.record, agent='retired', status='inactive', successor='orch', successor_session='sid2')))
        (sessions / 'claude-sid2.json').write_text(json.dumps(dict(
            self.record, session_id='sid2', client='claude', agent='orch')))
        os.environ['HCOM_INSTANCE_NAME'] = 'nevimo'
        ask.save(self.root, 'sid', '## Pick\n\n- A. Yes\n- B. No', 'build')
        self.assertIn('\nD1 · r1 · 待答', self.panel.read_text())
        self.assertFalse((self.lat / 'questions/retired.md').exists())

    def test_linked_worktree_publishes_to_main(self):
        git = shutil.which('git', path=os.defpath)
        worktree = self.root / 'linked'
        for args in [('init', '-q'), ('-c', 'user.name=T', '-c', 'user.email=test@invalid',
                                     'commit', '-qm', 'base', '--allow-empty'),
                     ('worktree', 'add', '-q', '--detach', str(worktree))]:
            subprocess.run([git, *args], cwd=self.root, check=True)
        ask.escalate(worktree, 'sid', dict(id=3, ticket='#9', stage='impl'), '甲:human decision')
        self.assertTrue(self.panel.is_file())
        self.assertTrue(ask.sent(worktree, 'sid', 'D1'))
        self.assertTrue((self.decisions / 'D1.md').exists())

    def test_multiline_qualification_and_unrelated_scope(self):
        for key, answer in [('D1', 'A\nOnly one hour'), ('D2', 'A')]:
            self.cli('unattended', 'request', '--goal', 'test', '--done', 'green',
                     '--max-hours', '2', '--scope', 'ticket-confirmation')
            questions.record_chat_answer(self.panel, self.decisions, key, answer, 'chat')
            if key == 'D1':
                with self.assertRaises(ValueError):
                    self.cli('unattended', 'create', '--evidence', key)
        self.cli('unattended', 'create', '--evidence', 'D2')
        self.votes('AAAA')
        for category in ('assumption', 'sample'):
            self.assertIn('advisor-resolved', self.cli('ask', '--subject', 'none', '--category', category))

    def test_reopen_finished_row_and_refuse_second_block_before_writing(self):
        self.votes('AA')
        with patch.dict(sys.modules, lat_ledger=self.ledger()) as modules:
            ledger = modules['lat_ledger']
            row = dict(id=1, status='in_progress')
            ledger.read.return_value = dict(items=[row])
            self.cli('ask', '--subject', 'none', '--category', 'sample', '--row', '1')
            row['status'] = 'done'
            ledger.block_question.side_effect = ValueError('closed row')
            self.cli('ask', '--reopen', 'D1')
            self.assertIn('D1 · r1 · 待答', self.panel.read_text())
            row['status'] = 'blocked'
            with self.assertRaises(ValueError):
                self.cli('ask', '--subject', 'none', '--category', 'spend', '--row', '1')
            self.assertFalse((self.decisions / 'D2.md').exists())

    def test_issue_ui_removal_and_buyer_labels_allow_advice_without_waiving_vetoes(self):
        calls = self.votes([self.approval] * 5, agy=[self.approval] * 4 + [dict(self.approval, must_ask='delete-user-data')])
        rules = ['spend', 'delete-user-data']
        ui = '請實作 #283，移除中斷的確認框與只給它用的確認文字。\n驗收條件\n- [ ] 送出紀錄照常記一筆。'
        buyer = '請實作 #34，買家名稱未知時顯示對話 ID。\n驗收條件\n- [ ] 缺少買家訊息時通知。'
        widgets = '請實作 #283，移除舊的彈窗和提示文字。\n驗收條件\n- [ ] 送出紀錄照常記一筆。'
        nickname = '請實作 #34，顯示買家暱稱。\n驗收條件\n- [ ] 缺少買家留言時通知。'
        for number, order in [('283', ui), ('34', buyer), ('283', widgets), ('34', nickname)]:
            self.assertFalse(ask.keyword_backstop('other', order, rules))
            result = self.cli(*self.direct_args, '--as-requested', 'chat', '--ticket', number, card=order)
            self.assertIn('advisor-resolved A', result)
            self.assertIn(order.split('，')[1].split('。')[0], calls[-1][1])
        for suffix in ('移除使用者資料', '刪除客戶紀錄', '清空所有備份', '買家名稱顯示後購買方案',
                       '買家用電器', '移除確認框與所有對話', '移除確認框的歷史紀錄',
                       '移除使用者的按鈕與資料', '刪除彈窗'):
            with self.subTest(suffix=suffix):
                self.assertTrue(ask.keyword_backstop('other', ui + '\n- [ ] ' + suffix, rules))
        # No record term elsewhere: the phrase alone must still reach the user.
        for order in ('請實作 #283，移除用戶上傳的圖示。', '請實作 #283，移除帳號註銷的確認框。',
                      '請實作 #34，請替買家暱稱加值。'):
            with self.subTest(order=order):
                self.assertTrue(ask.keyword_backstop('other', order + '\n驗收條件\n- [ ] 畫面照常顯示。', rules))
        self.assertEqual(len(calls), 12)
        result = self.cli(*self.direct_args, '--as-requested', 'chat', '--ticket', '283', card=ui)
        self.assertIn('DECIDE:', result)
        self.assertEqual(len(calls), 15)

    def test_removing_code_needs_the_data_in_the_same_clause(self):
        # #927 benchmark cases 44 and 62: code removals with record or document words elsewhere.
        gate = ('## 依第 44 號票原文執行嗎？\nA. 依原文執行\nB. 暫停\n'
                '{"title": "Remove the seller-reply acceptance gate from /start-auto-send"}\n'
                '`/start-auto-send` is refused unless the production DB holds a PASS record for the real '
                'acceptance (item 6). The gate no longer does anything (user decision D-65 r2: remove it).\n'
                '- Remove that acceptance gate from `/start-auto-send` (and the "non-PASS record forces '
                'log_only" coupling if it only serves this gate).\n'
                '- Unchanged: `record_acceptance` data already stored is left alone (no migration); '
                'remove the operator command only if nothing else uses it.')
        trigger = ('## 依第 47 號票原文執行嗎？\nA. 依原文執行\nB. 暫停\n'
                   '{"title": "[#37 T10] 移除 worker 端飢餓的雲端觸發，保留本地長任務保護（項目 15）"}\n'
                   '- [ ] 飢餓狀態下沒有任何雲端觸發嘗試（無「Modal fallback unavailable」日誌）\n'
                   '- [ ] 既有 runtime 測試（移除相關 monkeypatch 後）通過\n'
                   '- [ ] 文件更新：README 的 `WORKER_LONG_MAX_WAIT_SECONDS` 只描述本地保護\n'
                   '- [ ] worker 收到的訊息照常處理')
        check = lambda card: ask.keyword_backstop('ticket-confirmation', card, ['spend', 'delete-user-data'])
        self.assertFalse(check(gate))
        self.assertFalse(check(trigger))
        for extra in ('- Remove the stored acceptance records too.', '- 移除使用者上傳的照片',
                      '- 使用者上傳的照片全部移除', '- 移除以下項目：\n- 舊的使用者資料',
                      '- Clear the user history.', '- 刪除舊閘門', '- Purge the old gate',
                      '- Wipe it after the migration', '- 清掉舊閘門'):
            with self.subTest(extra=extra):
                self.assertTrue(check(gate + '\n' + extra))
                self.assertTrue(check(trigger + '\n' + extra))
        # Review: the option acts on the data named in the heading or elsewhere in the card.
        for card in ('## User data cleanup\nA. Remove it\nB. Keep it', '## 使用者資料處理\nA. 移除它\nB. 保留',
                     '## Cleanup\nThe old messages take 4 GB.\nA. Remove them\nB. Keep them',
                     '## 空間不足\n舊的對話紀錄佔 4 GB。\n- A. 全部移除\n- B. 保留'):
            with self.subTest(card=card):
                self.assertTrue(check(card))
        self.assertFalse(check('## Old gate\nThe PASS record stays.\nA. Remove the gate\nB. Keep it'))

    def test_sensitive_card_with_none_declared_bypasses_even_unanimous_advisors(self):
        cards = ['## 方案選擇\n\n要購買付費方案嗎？\n\nA. 購買\nB. 不購買',
                 '## Upgrade?\nA. Buy the premium plan\nB. Stay free',
                 '## 空間不足\nA. 清除所有使用者的資料\nB. 保留',
                 '## Storage\nA. Delete the user’s saved files\nB. Keep them']
        calls = self.votes('AA' * len(cards))
        for card in cards:
            self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'technical', card=card))
        self.assertEqual(calls, [])
        self.assertEqual(len(questions.parse_questions(self.panel.read_text())), len(cards))

    def test_mixed_script_deletion_and_payment_page_format(self):
        calls = self.votes('AAAA')
        self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'technical',
                                         card='## 帳務維護\nA. 執行Delete user data\nB. 保留'))
        for card in ('## 付款頁日期格式\nA. YYYY-MM-DD\nB. YYYY/MM/DD',
                     '## Payment page date format\nA. ISO\nB. Local'):
            self.assertIn('advisor-resolved', self.cli('ask', '--subject', 'none', '--category', 'technical', card=card))
        self.assertEqual(len(calls), 6)

    def test_payment_fields_are_not_an_authorization_to_pay(self):
        calls = self.votes('AAAA')
        for title in ('付款日期格式', 'Payment date format'):
            self.assertIn('advisor-resolved', self.cli('ask', '--subject', 'none', '--category', 'technical',
                          card=f'## {title}\nA. YYYY-MM-DD\nB. YYYY/MM/DD'))
        for option in ('立即付款', '支付 200 元', '購買付費方案', 'Make a payment', '支付訂金 200 元', 'Send payment now'):
            self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'technical',
                          card=f'## 付款日期格式\nA. {option}\nB. 取消'))
        self.assertEqual(len(calls), 6)

    def test_recurring_cost_and_deleting_records_with_none_declared(self):
        cards = ['## 開通方案\nA. 訂閱，每月收費 500 元\nB. 不訂閱',
                 '## 清理空間\nA. 刪除所有交易紀錄\nB. 保留',
                 '## 開通服務\nA. 每月 NT$300\nB. 維持免費版',
                 '## Storage\nA. Upgrade for $10/month\nB. Stay free',
                 '## 舊照片怎麼處理？\nA. 永久清空\nB. 保留',
                 '## Archive\nA. Purge all transaction history\nB. Retain it',
                 '## Plan upgrade\nA. Accept the monthly fee\nB. Stay free',
                 '## Plan upgrade\nA. Accept the annual fee\nB. Stay free']
        calls = self.votes('AA' * len(cards))
        for card in cards:
            with self.subTest(card=card):
                self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'technical', card=card))
        self.assertEqual(len(calls), 0)

    def test_technical_cleanup_and_subscription_ui_are_not_actions_on_user_data(self):
        self.votes('AAAAAA')
        for card in ('## 付款紀錄頁面\nA. ISO\nB. 本地格式',
                     '## 建置快取\nA. 清除暫存檔案\nB. 沿用',
                     '## 訂閱頁日期格式\nA. ISO\nB. 本地格式'):
            self.assertIn('advisor-resolved', self.cli('ask', '--subject', 'none', '--category', 'technical', card=card))

    def test_payment_history_is_still_protected_when_deleting_it(self):
        calls = self.votes('AAAA')
        for option in ('刪除所有付款紀錄', 'Delete payment history', 'Delete all billing history'):
            self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'technical',
                          card=f'## Cleanup\nA. {option}\nB. Cancel'))
        self.assertFalse(calls)

    def test_fee_field_does_not_hide_an_actual_fee_option(self):
        calls = self.votes('AAAA')
        card = '## Fee field format\nA. Two decimals\nB. Whole numbers'
        self.assertIn('advisor-resolved', self.cli('ask', '--subject', 'none', '--category', 'technical', card=card))
        self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'technical',
                                         card=card + '\nC. Accept the monthly fee'))
        self.assertEqual(len(calls), 3)

    def test_require_one_subject_and_list_global_policy(self):
        policy = self.root / 'lat/preauth.toml'
        policy.parent.mkdir()
        policy.write_text('[advisor]\nmust_ask=["custom"]\n')
        calls = self.votes('AAAA')
        for flags in [(), ('--subject', 'typo'), ('--subject', 'spend', '--subject', 'none')]:
            with self.assertRaisesRegex(ValueError, '--subject.*spend.*delete-user-data.*custom'):
                self.cli('ask', '--category', 'technical', *flags)
        self.assertFalse(self.decisions.exists())
        for subject in ('spend', 'launch-experience', 'custom'):
            self.assertIn('DECIDE:', self.cli('ask', '--subject', subject, '--category', 'technical', '--confirm-option', 'A'))
        self.assertFalse(calls)
        self.assertIn('advisor-resolved', self.cli('ask', '--subject', 'none', '--category', 'technical'))
        self.assertIn('custom', calls[0][1])

    def test_any_advisor_can_require_a_human_even_when_the_votes_agree(self):
        for i, tool in enumerate(('codex', 'claude', 'agy'), 1):
            reply = dict(vote='A', reason='policy', must_ask='spend')
            calls = self.votes('A', **{tool: [reply]})
            self.assertIn('DECIDE:', self.cli('ask', '--category', 'technical', '--subject', 'none'))
            self.assertEqual(len(calls), 3)
            text = (self.decisions / f'D{i}.md').read_text()
            self.assertRegex(text, rf'{tool} .*must_ask=spend')
            self.assertIn(f'{tool}：policy', self.stored_card(f'D{i}'))

    def test_a_malformed_ballot_is_a_failed_vote_not_a_veto(self):
        ok = dict(vote='A', reason='policy', must_ask='none')
        broken = [dict(vote='human', reason='unsure'), dict(ok, must_ask='typo'), dict(ok, must_ask=None),
                  dict(vote='human', reason='', must_ask='none'), dict(ok, must_ask=['none']),
                  b'{"vote": "human", oops', dict(vote='Z', reason='x', must_ask='launch-experience')]
        for number, reply in enumerate(broken, 1):
            with self.subTest(reply=reply):
                calls = self.votes('A', agy=[reply, reply])
                self.assertIn(f'D{number} advisor-resolved A',
                              self.cli('ask', '--subject', 'none', '--category', 'technical'))
                self.assertEqual(len(calls), 4)  # one retry
        # Never support either: a lone readable A beside two broken ballots is no majority.
        self.votes(codex='A', claude=[broken[1]] * 2, agy=[broken[1]] * 2)
        self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'technical'))

    def test_a_ballot_still_broken_after_its_retry_that_names_a_held_item_asks_the_user(self):
        ok = dict(vote='A', reason='fine', must_ask='none')
        for item in ('spend', 'delete-user-data'):
            named = f'{{"vote": "A", "must_ask": "{item}", oops}}'.encode()
            with self.subTest(item):
                self.votes('A', agy=[named, named])
                self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'technical'))
                self.votes('A', agy=[named, ok])
                self.assertIn('advisor-resolved', self.cli('ask', '--subject', 'none', '--category', 'technical'))

    def test_a_broken_ballot_naming_the_users_own_spending_rule_asks_the_user(self):
        policy = self.root / 'lat/preauth.toml'
        policy.parent.mkdir()
        policy.write_text('[advisor]\nmust_ask=["花錢、動帳號或額度"]\n')
        named = '{"vote": "A", "must_ask": "花錢、動帳號或額度", oops}'.encode()
        self.votes('A', agy=[named, named])
        self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'technical'))

    def test_a_mislabelled_release_or_payment_card_goes_to_the_user(self):
        calls = self.votes('A')
        for title in ('要推上 main 並部署正式站嗎', '要急修上線嗎', '要綁定信用卡嗎', '要升級到 Pro 方案嗎', '要切換到備用帳號嗎'):
            with self.subTest(title):
                self.assertIn('DECIDE:', self.cli('ask', '--subject', 'publish', '--category', 'other',
                                                  card=f'## {title}？\n背景。\nA. 好\nB. 不要'))
        self.assertEqual(calls, [])

    def test_passing_words_in_a_card_do_not_send_it_to_the_user(self):
        calls = self.votes('AAA')
        body = '## 文案用哪個？\n這一版部署到正式站後會看到；推 main 前先檢查；設定頁可切換 Codex 帳號。\nA. 短\nB. 長'
        self.assertIn('advisor-resolved', self.cli('ask', '--subject', 'none', '--category', 'other', card=body))
        spec = self.on_behalf()['spec-confirmation']
        for category, flags in (('spec-confirmation', spec), ('ticket-confirmation', ())):
            with self.subTest(category):
                self.assertIn('advisor-resolved', self.cli(
                    'ask', '--subject', 'none', '--category', category, *flags,
                    card='## 推上 main 前先檢查票號，照做嗎？\nA. 照做\nB. 要調整'))
        self.assertEqual(len(calls), 9)

    def test_debate_flag_overrides_majority(self):
        reply = dict(vote='A', reason='policy', must_ask='spend')
        self.votes(codex='AA', claude='BA', agy=['C', reply])
        self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'sample'))
        self.assertRegex((self.decisions / 'D1.md').read_text(), r'1 agy .*must_ask=spend')

    def test_malformed_nested_ballot_is_unreadable(self):
        deep = b'{"vote":"A","reason":"ok","must_ask":' + b'[' * 2000
        calls = self.votes(codex=[deep, deep], claude='A', agy='B')
        self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'technical'))
        self.assertRegex((self.decisions / 'D1.md').read_text(), r'codex .*must_ask=invalid')
        self.assertEqual(Counter(tool for tool, _ in calls), dict(codex=2, claude=1, agy=1))

    def test_wrapped_ballots_parse_and_unreadable_ballots_get_one_retry(self):
        good = json.dumps(dict(vote='A', reason='ok', must_ask='none'))
        for reply in ('```json\n' + good + '\n```', 'Here is my ballot:\n' + good + '\nDone.'):
            calls = self.votes(codex='A', claude=[reply.encode()], agy='B')
            self.assertIn('advisor-resolved A', self.cli('ask', '--subject', 'none', '--category', 'technical'))
            self.assertEqual(len(calls), 3)
        calls = self.votes(codex='A', claude=[(good + good).encode(), 'A'], agy='B')
        self.assertIn('advisor-resolved A', self.cli('ask', '--subject', 'none', '--category', 'technical'))
        self.assertEqual(Counter(tool for tool, _ in calls), dict(codex=1, claude=2, agy=1))
        self.assertEqual(len({prompt for _, prompt in calls}), 1)

    def test_missing_voter_requires_the_other_two_to_agree(self):
        quota = subprocess.CalledProcessError(1, 'agy', stderr='quota exhausted')
        unknown = dict(vote='Z', reason='unknown option', must_ask='none')
        for tool, failure in [('agy', FileNotFoundError()), ('agy', quota), ('claude', unknown),
                              ('codex', subprocess.CalledProcessError(1, 'codex'))]:  # a timeout has a stand-in
            others = [name for name in ('codex', 'claude', 'agy') if name != tool]
            for other_vote, expected in [('A', 'advisor-resolved A'), ('B', 'DECIDE:')]:
                with self.subTest(tool=tool, failure=failure, other_vote=other_vote):
                    calls = self.votes(**{tool: [failure, failure], others[0]: 'A', others[1]: other_vote})
                    self.assertIn(expected, self.cli('ask', '--subject', 'none', '--category', 'technical'))
                    self.assertEqual(Counter(name for name, _ in calls), {tool: 2, others[0]: 1, others[1]: 1})

    def test_debate_dropout_ends_the_debate(self):
        calls = self.votes(codex='AA', claude='BB', agy=['C', b'{x', b'{x'])
        self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'technical'))
        self.assertEqual(Counter(tool for tool, _ in calls), dict(codex=2, claude=2, agy=3))

    def test_one_remaining_vote_never_decides(self):
        calls = self.votes(codex=[b'{x', b'{x'], claude=[b'{x', b'{x'], agy='A')
        self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'technical'))
        self.assertEqual(Counter(tool for tool, _ in calls), dict(codex=2, claude=2, agy=1))

    def decision_fields(self, key):
        return ask.fields((self.decisions / f'{key}.md').read_text())

    def test_cards_must_be_choice_questions(self):
        self.votes(['human'] * 20)
        # No options, one option, or mixed single and multiple choice: refused with the fix.
        for card in ('## 帳號叫什麼？\n請告訴我帳號名稱。', '## 要合併嗎？\n\n- A. 合併',
                     '## 要什麼？\n\n- A. 甲\n- B. 乙\n- [ ] 丙', '## 要哪個？\n\n- A. 同意\n- A. 取消',
                     '## 要哪個？\n\n- A.  \n- B.  ', '## 要哪個？\n\n- A. 甲\n- B. 乙\n- [ ]\u3000通知我', '## 要哪個？\n說明。\n\n➡️ 建議：\n- A. 甲\n- B. 乙'):
            with self.assertRaisesRegex(ValueError, r'- A\. <option>.*- \[ \] <option>'):
                self.cli('ask', '--subject', 'none', '--category', 'other', card=card)
        self.assertFalse(self.decisions.exists())
        # Typed input is allowed only behind an explicit flag.
        self.cli('ask', '--subject', 'none', '--category', 'user-account', '--free-text',
                 card='## 帳號叫什麼？\n請告訴我帳號名稱。')
        self.assertEqual(self.decision_fields('D1')['options'], '自由作答')
        # A multiple-choice record lists its items.
        self.cli('ask', '--subject', 'none', '--category', 'other',
                 card='## 要調整哪些？\n\n- [ ] 一排幾個\n- [ ] 圖示大小')
        self.assertEqual(self.decision_fields('D2')['options'], '多選：一排幾個 / 圖示大小')
        question = questions.parse_questions(self.panel.read_text())[-1]
        self.assertEqual(questions.parse_question_options(question).kind, 'multi')
        # A single optional checkbox is a valid multiple-choice card.
        self.cli('ask', '--subject', 'none', '--category', 'other', card='## 要通知你嗎？\n\n- [ ] 通知我')
        self.assertEqual(self.decision_fields('D3')['options'], '多選：通知我')

    def test_help_cards_require_outcomes_or_explicit_action_only(self):
        self.votes(['human'] * 40)
        for card in ('## 請登入後台\n請在瀏覽器登入。',
                     '## 請登入後台\n請在瀏覽器登入。\n\n- 已完成',
                     '## 請登入後台\n請在瀏覽器登入。\n\n【詳細資訊】\n網址見下\n【詳細資訊結束】'):
            with self.assertRaisesRegex(ValueError, 'outcome options.*action-only'):
                self.cli('ask', '--subject', 'none', '--category', 'help', '--tried', 'ssh', card=card)
        self.cli('ask', '--subject', 'none', '--category', 'help', '--tried', 'ssh', '--action-only',
                 card=('## 請登入後台\n請在瀏覽器登入。\n\n➡️ 登入後再回覆。'
                       '\n\n【詳細資訊】\n清單：\n- [ ] 已完成\n【詳細資訊結束】'
                       '\n\n【示意】https://example.com/a'))
        self.assertEqual(self.decision_fields('D1')['options'], 'A 已完成')
        question = questions.parse_questions(self.panel.read_text())[-1]
        self.assertEqual([(o.key, o.label) for o in questions.parse_question_options(question).options],
                         [('A', '已完成')])
        self.assertTrue(questions.question_recommendation(question).startswith('➡️ 登入後再回覆。'))
        self.assertEqual(questions.question_details(question), '清單：\n- [ ] 已完成')
        self.cli('ask', '--subject', 'none', '--category', 'help', '--tried', 'ssh', card=(
            '## 請登入後台\n請在瀏覽器登入。\n\n- A. 測試過沒問題\n- B. 測試過有問題（請寫哪裡）'))
        self.assertEqual(self.decision_fields('D2')['options'], 'A 測試過沒問題 / B 測試過有問題（請寫哪裡）')
        question = questions.parse_questions(self.panel.read_text())[-1]
        self.assertEqual([(o.key, o.label) for o in questions.parse_question_options(question).options],
                         [('A', '測試過沒問題'), ('B', '測試過有問題（請寫哪裡）')])
        for label in ('已完成', '完成', '好了', 'OK', '已處理', '繼續', '已確認', '確認',
                      'DoNe', 'ok', 'Finished', 'COMPLETED', '已完成（建議）', '已完成(建議)',
                      'Done　(建議) （建議）　'):
            with self.subTest(label=label):
                with self.assertRaisesRegex(ValueError, 'Bare status labels'):
                    self.cli('ask', '--subject', 'none', '--category', 'help', '--tried', 'ssh',
                             card=f'## 請登入\n\n- A. 測試過沒問題\n- B. {label}')
        with self.assertRaisesRegex(ValueError, 'outcome options'):
            self.cli('ask', '--subject', 'none', '--category', 'help', '--tried', 'ssh',
                     card='## 請登入\n\n- A. 已完成')
        with self.assertRaisesRegex(ValueError, 'mixes single'):
            self.cli('ask', '--subject', 'none', '--category', 'help', '--tried', 'ssh',
                     card='## 請登入\n\n- A. 可以\n- B. 不可以\n- [ ] 也許')
        with self.assertRaisesRegex(ValueError, 'own letter'):
            self.cli('ask', '--subject', 'none', '--category', 'help', '--tried', 'ssh',
                     card='## 請登入\n\n- A. 可以\n- A. 不可以')
        with self.assertRaisesRegex(ValueError, 'no options'):
            self.cli('ask', '--subject', 'none', '--category', 'help', '--tried', 'ssh', '--action-only',
                     card='## 請登入\n\n- A. 測試過沒問題\n- B. 測試過有問題')
        with self.assertRaisesRegex(ValueError, 'no options'):
            self.cli('ask', '--subject', 'none', '--category', 'help', '--tried', 'ssh', '--action-only',
                     card='## 請登入\n\n- A. 已完成')
        with self.assertRaisesRegex(ValueError, 'only valid with --category help'):
            self.cli('ask', '--subject', 'none', '--category', 'other', '--action-only',
                     card='## 選哪個？\n\n- A. 甲\n- B. 乙')

    def test_help_value_request_uses_free_text(self):
        args = ('ask', '--subject', 'spend', '--category', 'help', '--tried', '已檢查設定')
        card = '## 測試站帳號叫什麼？\n請輸入測試站帳號名稱。'
        with self.assertRaisesRegex(ValueError, 'type a value.*--free-text'):
            self.cli(*args, card=card)
        self.assertFalse(self.decisions.exists())
        self.assertFalse(self.panel.exists())

        self.assertIn('DECIDE: D1 r1', self.cli(*args, '--free-text', card=card))
        self.assertEqual(self.decision_fields('D1')['kind'], 'help')
        self.assertEqual(self.decision_fields('D1')['options'], '自由作答')
        question, = questions.parse_questions(self.panel.read_text())
        self.assertFalse(questions.parse_question_options(question).options)
        questions.record_chat_answer(self.panel, self.decisions, 'D1', 'test-account', 'chat')
        self.assertTrue(ask.answered(self.root, 'sid', 'D1'))
