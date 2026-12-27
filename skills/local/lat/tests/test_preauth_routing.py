"""Ask reasons the agent can fix go back to the agent (verdict `fix`), never to the user (#937)."""
import json
import os
import re
import shlex
import subprocess
import sys
import unittest

sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parents[1] / "scripts"))
import lat_preauth
from test_preauth import SCRIPTS, SESSION, WriteCase, git

MERGE = '[actions.merge]\nallow = true\nbranches = ["dev"]\n'
RECHECK = """
import sys, pathlib
sys.path.insert(0, sys.argv[1])
import lat_preauth
block, warning = lat_preauth.recheck(pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3]), sys.argv[4], False)
print(repr((block, warning)))
"""


class Routing(WriteCase):
    def merge(self, **ready):
        return self.check('merge', '--branch', 'dev', '--commit', self.ready_merge(**ready))

    def test_only_agent_fixable_reasons_are_sent_back_with_a_fix_each(self):
        self.write(self.project_file, MERGE)
        verdict = self.merge(qa=None, reviewer=None)
        self.assertEqual(verdict['verdict'], 'fix')
        self.assertEqual(len(verdict['reason_fixes']), len(verdict['reasons']))
        self.assertTrue(all(verdict['reason_fixes']), verdict)
        text = self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit',
                             self.ready_merge(qa=None, reviewer=None))
        self.assertEqual(text.returncode, 1)
        self.assertTrue(text.stdout.startswith('fix merge dev'), text.stdout)
        self.assertIn('do not ask the user', text.stdout)
        self.assertEqual(text.stdout.count('\nFix: '), len(verdict['reasons']))

    def test_every_agent_family_routes_to_the_agent(self):
        self.write(self.project_file, MERGE)
        cases = (dict(passed=None), dict(passed=False), dict(qa='qa-draft'),
                 dict(reviewer='@dev'), dict(problem=True), dict(stale=True))
        for bad in cases:
            with self.subTest(bad):
                verdict = self.merge(**bad)
                self.assertTrue(all(verdict['reason_fixes']), verdict)
        verdict = self.check('merge', '--branch', 'dev')  # no --commit
        self.assertTrue(all(verdict['reason_fixes']), verdict)

    def test_missing_pre_merge_summary_fix_names_the_default_state_directory(self):
        self.write(self.project_file, MERGE)
        head = self.ready_merge(passed=None)
        result = self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit', head)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn('missing or failed summary', result.stdout)
        fix = next(line for line in result.stdout.splitlines() if line.startswith('Fix: '))
        self.assertIn('紀錄必須在預設狀態資料夾產生。', fix)

    def test_mixed_reasons_ask_and_show_the_user_only_their_part(self):
        self.write(self.global_file, MERGE)
        self.write(self.project_file, '[actions.merge]\nallow = false\nsource = "P-1"\n')
        head = self.ready_merge(reviewer=None)
        verdict = self.check('merge', '--branch', 'dev', '--commit', head)
        self.assertEqual(verdict['verdict'], 'ask')
        user = [r for r, fix in zip(verdict['reasons'], verdict['reason_fixes']) if fix is None]
        self.assertEqual(user, ['actions.merge.allow=false from project (source P-1)'])
        text = self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit', head)
        line, *rest = text.stdout.splitlines()
        self.assertEqual(line, 'ask merge dev ' + head
                         + ' — reasons: actions.merge.allow=false from project (source P-1)')
        self.assertTrue(any(item.startswith('Agent fix first (not for the user): ')
                            and 'independent final review' in item for item in rest), rest)

    def test_must_ask_reasons_are_never_absorbed(self):
        head = self.ready_merge(reviewer=None)
        settings = {
            'allow-false': '[actions.merge]\nallow = false\nbranches = ["dev"]\n',
            'unset': '[actions.merge]\nbranches = ["dev"]\n',
            'branch': '[actions.merge]\nallow = true\nbranches = ["main"]\n',
            'hours': MERGE + 'hours = "01:00-02:00"\ntimezone = "Asia/Taipei"\n',
        }
        for name, text in settings.items():
            with self.subTest(name):
                self.write(self.project_file, text)
                for _ in range(6):  # repeated send-backs never turn a must-ask into a fix
                    verdict = self.check('merge', '--branch', 'dev', '--commit', head,
                                         moment='2026-10-30T09:00:00+08:00')
                    self.assertEqual(verdict['verdict'], 'ask', verdict)
                    self.assertIn(None, verdict['reason_fixes'])
        for action in ('spend', 'delete-user-data'):
            verdict = json.loads(self.run_tool('check', '--action', action, '--json').stdout)
            self.assertEqual((verdict['verdict'], verdict['reason_fixes']), ('ask', [None]))

    def test_more_than_three_send_backs_of_one_action_go_to_the_controller(self):
        self.write(self.project_file, MERGE)
        head = self.ready_merge(reviewer=None)
        args = ('merge', '--branch', 'dev', '--commit', head)
        # Every attempt counts, even with an unchanged result; question rechecks only read.
        verdicts = [self.check(*args)['verdict'] for _ in range(3)]
        for _ in range(3):
            self.assertIn('退回', self.recheck(f'merge dev {head}')[0] or '')
        verdicts += [self.check(*args)['verdict'] for _ in range(2)]
        self.assertEqual(verdicts, ['fix', 'fix', 'fix', 'escalate', 'escalate'])
        escalated = self.check(*args)
        self.assertIn('sent back 6 times', escalated['escalated'])
        self.assertTrue(all(escalated['reason_fixes']))
        self.assertEqual(self.recheck(f'merge dev {head}'), (None, None))  # may ask the user now
        text = self.run_tool('check', '--action', *args).stdout
        self.assertTrue(text.startswith('escalate merge dev'), text)
        self.assertIn('the orchestrator decides', text.splitlines()[0])
        # Another candidate version is other work with its own count.
        other = self.commit('next')
        self.assertEqual(self.check('merge', '--branch', 'dev', '--commit', other)['verdict'], 'fix')
        self.assertEqual(self.merge()['verdict'], 'allow')  # an allow clears the count
        self.assertEqual(self.check('merge', '--branch', 'dev', '--commit',
                                    self.ready_merge(reviewer=None))['verdict'], 'fix')

    def test_an_unreadable_count_escalates(self):
        self.write(self.project_file, MERGE)
        path = self.repo / '.lat/v2/preauth-send-backs' / f'{SESSION}.json'
        head = self.ready_merge(reviewer=None)
        for text in ('not json', '{"merge dev": "1"}', '[1]', ''):
            with self.subTest(text):
                self.write(path, text)
                verdict = self.check('merge', '--branch', 'dev', '--commit', head)
                self.assertEqual(verdict['verdict'], 'escalate')
                self.assertIn('cannot be read or kept', verdict['escalated'])

    def test_a_mistyped_action_is_sent_back(self):
        verdict = json.loads(self.run_tool('check', '--action', 'merg', '--json').stdout)
        self.assertEqual(verdict['verdict'], 'fix')

    CARD = '## 要照樣併進 dev 嗎？\n這次缺獨立審查，沒有人能補。\n\n- A. 照樣合併\n- B. 不要合併\n\n➡️ B：先補審查。'

    def run_cli(self, *args, script=SCRIPTS / 'lat.py', stdin=''):
        env = dict(HOME=str(self.root / 'home'), XDG_CONFIG_HOME=str(self.config), XDG_STATE_HOME=str(self.root / 'state'),
                   CLAUDE_CODE_SESSION_ID=SESSION, SUITE_GATE_STATE_DIR=str(self.gate_state), GIT_CONFIG_NOSYSTEM='1',
                   GIT_CONFIG_GLOBAL=os.devnull, PATH=f'{self.bin}:{os.environ["PATH"]}')
        return subprocess.run([sys.executable, str(script), *args], cwd=self.repo, env=env, input=stdin,
                              capture_output=True, text=True, timeout=60)

    def cli(self, *args, script=SCRIPTS / 'lat.py', stdin='', fail=False):
        result = self.run_cli(*args, script=script, stdin=stdin)
        self.assertEqual(result.returncode != 0, fail, (args, result.stdout, result.stderr))
        return result.stdout + result.stderr

    def ask(self, action, *extra, fail=False):
        args = ('ask', '--client', 'claude', '--category', 'other', '--subject', 'publish', '--action', action, *extra)
        if fail:
            return self.cli(*args, stdin=self.CARD, fail=True)
        return self.translated(args)

    def translated(self, args):
        first = self.run_cli(*args, stdin=self.CARD)
        if not first.returncode:
            return first.stdout
        command = shlex.split(re.search(r'`(uv run [^`]+)`', first.stderr)[1])[5:]
        command = [re.sub(r'^(\d+)=<中文>$', r'\1=第 \1 項檢查沒通過', word) for word in command]
        return self.cli(*command, stdin=self.CARD)

    def answer(self, key, text):
        self.cli('question', 'record-chat', '--questions',
                 str(self.repo / '.lat/questions/orch.md'), '--decisions', str(self.decisions), '--id', key,
                 '--text', text, '--source', 'chat 1', script=SCRIPTS.parent / 'herdr-panel/lat_panel.py')

    def exception(self):
        """A merge nobody can fix: allow=false for the user, no review for the agent."""
        self.write(self.global_file, MERGE)
        self.write(self.project_file, '[actions.merge]\nallow = false\n')
        head = self.ready_merge(reviewer=None)
        self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit', head, '--cannot-fix',
                      'no reviewer is available', moment='2020-01-01T00:00:00+08:00')  # well before any answer
        flags = ('preauth', 'do', '--action', 'merge', '--branch', 'dev', '--commit', head, '--question')
        run = ('--', sys.executable, '-c', 'open("ran", "w").close()')
        return head, lambda key, fail=False: self.cli(*flags, key, *run, fail=fail)

    def test_the_question_shows_every_reason_and_only_its_yes_runs_the_action(self):
        head, do = self.exception()
        refused = self.ask(f'merge dev {head}', fail=True)
        self.assertIn('--confirm-option', refused)
        self.assertIn(f"--action 'merge dev {head}' --confirm-option <LETTER>", refused)
        self.assertIn('--confirm-option', self.ask(f'merge dev {head}', '--confirm-option', 'C', fail=True))
        self.assertIn('D1', self.ask(f'merge dev {head}', '--confirm-option', 'A'))
        record = (self.decisions / 'D1.md').read_text()
        card = json.loads(record.split('\n## Card\n\n    ', 1)[1].splitlines()[0])
        shown = card.split('【詳細資訊】')[0]
        for text in ('第 1 項檢查沒通過', '第 2 項檢查沒通過', '主控回報 Agent 無法自行修正：第 3 項檢查沒通過'):
            self.assertIn(text, shown)
        self.assertNotIn('confirm', card)
        self.assertIn('- confirm-option: A 照樣合併\n', record)
        self.assertLess(shown.index('第 2 項'), shown.index('A. 照樣合併'))
        for number, (text, ran) in enumerate((('B 不要合併', False), ('好啊', False), ('不要 A', False),
                                              ('A. 照樣合併', True)), 1):
            with self.subTest(text):
                if number > 1:
                    self.ask(f'merge dev {head}', '--confirm-option', 'A')
                self.answer(f'D{number}', text)
                result = do(f'D{number}', fail=not ran)
                if not ran:
                    self.assertIn(f'「{text}」', result)
                self.assertEqual((self.repo / 'ran').exists(), ran)

    def test_the_card_speaks_chinese_and_keeps_the_original_in_the_details(self):
        head, _ = self.exception()
        args = ('ask', '--client', 'claude', '--category', 'other', '--subject', 'publish', '--action',
                f'merge dev {head}', '--confirm-option', 'A')
        first = self.cli(*args, stdin=self.CARD, fail=True)
        self.assertIn('1. actions.merge.allow=false', first)
        self.assertIn('3. --cannot-fix: no reviewer is available', first)
        command = shlex.split(re.search(r'`(uv run [^`]+)`', first)[1])[5:]
        lines = {'1=<中文>': '1=設定不允許合併', '2=<中文>': '2=缺少獨立審查', '3=<中文>': '3=沒有審查者可以找'}
        good = [lines.get(word, word) for word in command]
        missing = good.index('2=缺少獨立審查')
        for bad in (good[:missing - 1] + good[missing + 1:],
                    ['2=no Chinese here' if w == '2=缺少獨立審查' else w for w in good]):
            self.assertIn('--reason-zh', self.cli(*bad, stdin=self.CARD, fail=True))
        self.write(self.gate_state / 'ledger.jsonl', '')  # another reason appears between the two runs
        self.assertIn('changed', self.cli(*good, stdin=self.CARD, fail=True))
        self.assertFalse(list(self.decisions.glob('D*.md')))
        self.write(self.gate_state / 'ledger.jsonl', json.dumps(dict(kind='affected-summary', purpose='pre-merge',
                                                                     commit=head, tree=git(self.repo, 'rev-parse', 'HEAD^{tree}'), passed=True)) + '\n')
        self.cli(*good, stdin=self.CARD.replace('- A.', '【詳細資訊】\n先前的討論。\n【詳細資訊結束】\n\n- A.'))
        record = (self.decisions / 'D1.md').read_text()
        card = json.loads(record.split('\n## Card\n\n    ', 1)[1].splitlines()[0])
        main, details = re.sub(r'(?s)【詳細資訊】.*?【詳細資訊結束】', '', card), card.split('【詳細資訊】')[1].split('【詳細資訊結束】')[0]
        for line in ('設定不允許合併', '缺少獨立審查', '主控回報 Agent 無法自行修正：沒有審查者可以找'):
            self.assertIn(line, main)
        self.assertNotIn('allow=false', main)
        for line in ('先前的討論。', 'actions.merge.allow=false', 'independent final review', 'no reviewer is available'):
            self.assertIn(line, details)
        self.assertIn('"actions.merge.allow=false from project"', record)

    def test_a_reason_the_question_did_not_show_needs_a_new_question(self):
        head, do = self.exception()
        self.ask(f'merge dev {head}', '--confirm-option', 'A')
        self.answer('D1', 'A')
        self.gate_state.joinpath('ledger.jsonl').unlink()  # the pre-merge summary is gone now
        refused = do('D1', fail=True)
        self.assertIn('not shown on D1', refused)
        self.assertIn(f"--category other --subject none --action 'merge dev {head}' --confirm-option", refused)
        self.assertFalse((self.repo / 'ran').exists())

    def test_an_older_record_answers_the_user_reasons_but_waives_no_agent_fix(self):
        head, do = self.exception()
        self.decision('D1')
        path = self.decisions / 'D1.md'
        path.write_text(path.read_text().replace('2026-10-25', '2099-10-25').replace(
            '- status:', f'- action: merge dev {head}\n- status:', 1))
        self.assertIn('was made before questions listed the reasons', do('D1', fail=True))
        self.assertFalse((self.repo / 'ran').exists())

    def test_an_older_record_runs_nothing_whatever_it_says(self):
        self.write(self.global_file, MERGE)
        self.write(self.project_file, '[actions.merge]\nallow = false\n')
        head = self.ready_merge()  # only the user's own reason is left
        self.decision('D1')
        self.edit_record('- 答覆：A. 可以', '- 答覆：B 不要合併')
        refused = self.do(head, fail=True)
        self.assertIn('was made before questions listed the reasons', refused)
        self.assertIn('--confirm-option <LETTER>', refused)

    def offered(self, head):
        """The header `ask --action` writes for the reasons these fixtures meet."""
        check = json.loads(self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit', head,
                                         '--json', moment='2026-11-03T00:00:00+08:00').stdout)
        return (f'- action: merge dev {head}\n- confirm-option: A 可以\n'
                f'- action-reasons: {json.dumps(check["reasons"], ensure_ascii=False)}\n- offer-revision: r1\n- status:')

    def user_only(self, extra='', card=None):
        """A finished merge the user alone stops: allow=false."""
        self.write(self.global_file, MERGE)
        self.write(self.project_file, '[actions.merge]\nallow = false\n' + extra)
        head = self.ready_merge()
        if card:
            self.CARD = card
        self.ask(f'merge dev {head[:10]}', '--confirm-option', 'A')
        return head

    def do(self, head, *extra, key='D1', fail=False, action='merge', moment=''):
        result = self.run_tool('do', '--action', action, '--branch', 'dev', '--commit', head, '--question', key,
                               *extra, '--', sys.executable, '-c', 'open("ran", "w").close()', moment=moment)
        self.assertEqual(result.returncode != 0, fail, result.stdout + result.stderr)
        self.assertEqual((self.repo / 'ran').exists(), not fail)
        return result.stderr

    def edit_record(self, old, new, key='D1'):
        path = self.decisions / f'{key}.md'
        text = path.read_text()
        self.assertIn(old, text)
        path.write_text(text.replace(old, new))

    def test_a_yes_covers_only_the_action_and_commit_it_named(self):
        head = self.user_only()
        self.answer('D1', 'A')
        self.assertIn(f'asks about `merge dev {head}`', self.do(head, action='push', fail=True))
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'another')
        other = self.ready_merge()
        self.assertIn(f'asks about `merge dev {head}`', self.do(other, fail=True))
        # An older record with an action line is held to it too.
        self.decision('D2')
        self.edit_record('- status:', f'- action: merge dev {head}\n- status:', 'D2')
        self.assertIn(f'asks about `merge dev {head}`', self.do(other, key='D2', fail=True))

    def test_a_reason_that_appeared_after_the_yes_refuses_even_a_users_own(self):
        head = self.user_only()
        self.answer('D1', 'A')
        self.write(self.global_file, MERGE.replace('["dev"]', '["main"]'))
        self.assertIn('not shown on D1: branch `dev` is not in', self.do(head, fail=True))
        self.write(self.global_file, MERGE)
        self.do(head)

    def test_the_clock_and_qa_counts_do_not_make_a_reason_new(self):
        self.assertEqual(*(lat_preauth.reason_keys(f'now {at} is outside actions.push.hours 1-2') for at in ('09:41', '09:42')))
        self.assertEqual(*(lat_preauth.reason_keys(f'QA row 2 for #1 ended with {n} FAIL and 0 UNPROVEN; fix it')
                           for n in (1, 3)))
        held = 'held commits the user chose not to push or deploy; only a human-answered decision releases them: '
        both = lat_preauth.reason_keys(held + 'aaaaaaaaaaaa (decision D1), bbbbbbbbbbbb (decision D2)')
        self.assertEqual(len(both), 2)
        self.assertLess(set(lat_preauth.reason_keys(held + 'bbbbbbbbbbbb (decision D2)')), set(both))
        head = self.user_only('hours = "00:00-00:01"\ntimezone = "UTC"\n')
        self.answer('D1', 'A')
        self.do(head, moment='2099-01-01T12:34:00+00:00')

    def test_an_option_ending_in_a_full_stop_and_chat_forms_of_yes_are_accepted(self):
        head = self.user_only(card=self.CARD.replace('A. 照樣合併', 'A. 照樣合併。'))
        for number, text in enumerate(('A. 照樣合併。', '選A', 'A，照樣合併'), 1):
            with self.subTest(text):
                if number > 1:
                    self.ask(f'merge dev {head}', '--confirm-option', 'A')
                self.answer(f'D{number}', text)
                self.do(head, key=f'D{number}')
                (self.repo / 'ran').unlink()

    def test_reasons_never_land_inside_the_details_block(self):
        card = self.CARD.replace('- A. 照樣合併', '【詳細資訊】\n- A. 舊方案\n【詳細資訊結束】\n\n- A. 照樣合併')
        self.user_only(card=card)
        stored = json.loads((self.decisions / 'D1.md').read_text().split('\n## Card\n\n    ', 1)[1].splitlines()[0])
        details = stored.split('【詳細資訊】')[1].split('【詳細資訊結束】')[0]
        self.assertNotIn('第 1 項檢查', details)
        self.assertIn('第 1 項檢查', re.sub(r'(?s)【詳細資訊】.*?【詳細資訊結束】', '', stored))

    def test_a_note_on_the_yes_is_shown_and_must_be_answered_for(self):
        head = self.user_only()
        self.answer('D1', 'A')
        self.edit_record('- 答覆：A', '- 答覆：A\n- 備註：等我手機測完再合')
        refused = self.do(head, fail=True)
        self.assertIn('「等我手機測完再合」', refused)
        self.assertIn('--note-read', refused)
        self.do(head, '--note-read', 'the user confirmed the phone test')
        self.assertEqual(self.records()[0]['note_read'], 'the user confirmed the phone test')

    def test_an_answer_to_another_revision_of_the_question_is_refused(self):
        head = self.user_only()
        self.answer('D1', 'A')
        self.edit_record('- version: r1', '- version: r2')
        self.edit_record('## 答覆（r1', '## 答覆（r2')
        self.assertIn('revision', self.do(head, fail=True))

    def test_an_exception_in_another_repository_runs_by_the_printed_commands(self):
        self.write(self.global_file, MERGE)
        other = self.root / 'other'
        other.mkdir()
        git(other, 'init', '-q', '-b', 'dev')
        git(other, 'commit', '-q', '--allow-empty', '-m', 'first')
        self.write(other / '.lat/preauth.toml', '[actions.merge]\nallow = false\n')
        head = git(other, 'rev-parse', 'HEAD')
        self.session()
        where = ('--workspace', str(other), '--controller-workspace', str(self.repo))
        flags = ('do', '--action', 'merge', '--branch', 'dev', '--commit', head, *where)
        run = ('--', sys.executable, '-c', 'open("ran", "w").close()')

        def printed(text, verb):
            command = re.search(rf'`(uv run --no-project python \S+ {verb} [^`]+)`', text)
            self.assertIsNotNone(command, text)
            return shlex.split(command[1])[5:]

        self.decision('D1')
        refused = self.run_tool(*flags, '--question', 'D1', *run).stderr
        self.assertIn('the agent must fix', refused)
        declare = printed(refused, r'preauth check')
        declare[declare.index('WHY')] = 'nobody can'
        self.assertIn('declared that no agent can fix', self.cli(*declare, fail=True))
        ask = [word for word in printed(refused, 'ask') if word not in ('--confirm-option', '<LETTER>')]
        ask[ask.index('none')] = 'publish'  # the tests have no advisors
        self.translated([*ask, '--confirm-option', 'A'])
        card = (self.decisions / 'D2.md').read_text()
        self.assertNotIn('no layer sets actions.merge.allow', card)
        self.answer('D2', 'A')
        result = self.run_tool(*flags, '--question', 'D2', *run, moment='2099-01-01T00:00:00+00:00')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.repo / 'ran').exists() or (other / 'ran').exists())

    def test_an_unknown_integration_branch_needs_the_user(self):
        self.write(self.project_file, '[actions.install-host]\nallow = true\n')
        verdict = self.check('install-host')
        reason = next(i for i, r in enumerate(verdict['reasons']) if 'integration branch unknown' in r)
        self.assertIsNone(verdict['reason_fixes'][reason])
        self.assertEqual(verdict['verdict'], 'ask')

    def test_an_answer_in_the_second_of_the_escalation_counts_as_after_it(self):
        self.write(self.global_file, MERGE)
        self.write(self.project_file, '[actions.merge]\nallow = false\n')
        head = self.ready_merge(passed=False)
        self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit', head, '--cannot-fix',
                      'the tests cannot run', moment='2026-11-02T09:00:00.500000+08:00')
        self.decision('D2')
        path = self.decisions / 'D2.md'
        text = path.read_text().replace('- status:', self.offered(head), 1)
        flags = ('do', '--action', 'merge', '--branch', 'dev', '--commit', head, '--question', 'D2',
                 '--', sys.executable, '-c', 'open("ran", "w").close()')
        for answered, code in (('08:59:59', 1), ('09:00:00.400000', 1), ('09:00:00', 0)):
            with self.subTest(answered):
                path.write_text(text.replace('2026-10-25T00:30:34', f'2026-11-02T{answered}'))
                result = self.run_tool(*flags, moment='2026-11-03T00:00:00+08:00')
                self.assertEqual(result.returncode, code, result.stderr)

    def test_a_card_for_missing_records_beside_the_users_reason_runs_on_its_yes_only(self):
        self.write(self.global_file, MERGE)
        git(self.repo, 'branch', 'main')
        head = self.ready_merge(reviewer=None)
        number = 0
        for branch, settings in (('dev', '[actions.merge]\nallow = false\n'),
                                 ('main', '[actions.merge]\nallow = false\nbranches = ["main"]\n')):
            self.write(self.project_file, settings)
            git(self.repo, 'checkout', '-q', branch)
            for text, ran in (('B 不要合併', False), ('A. 照樣合併', True)):
                with self.subTest(branch=branch, answer=text):
                    number += 1
                    self.assertIn(f'D{number}', self.ask(f'merge {branch} {head}', '--confirm-option', 'A'))
                    self.answer(f'D{number}', text)
                    result = self.run_tool('do', '--action', 'merge', '--branch', branch, '--commit', head,
                                           '--question', f'D{number}', '--',
                                           sys.executable, '-c', 'open("ran", "w").close()')
                    self.assertEqual(result.returncode == 0, ran, result.stderr)
                    if not ran:
                        self.assertIn('不要合併', result.stderr)
                    self.assertEqual((self.repo / 'ran').exists(), ran)
            (self.repo / 'ran').unlink()

    def test_the_printed_placeholder_is_not_a_chinese_line(self):
        head, _ = self.exception()
        args = ('ask', '--client', 'claude', '--category', 'other', '--subject', 'publish', '--action',
                f'merge dev {head}', '--confirm-option', 'A')
        first = self.cli(*args, stdin=self.CARD, fail=True)
        command = shlex.split(re.search(r'`(uv run [^`]+)`', first)[1])[5:]
        self.assertIn('--reason-zh', self.cli(*command, stdin=self.CARD, fail=True))
        half = [word.replace('=<中文>', '=原因是<中文>') for word in command]
        self.assertIn('--reason-zh', self.cli(*half, stdin=self.CARD, fail=True))
        self.assertFalse(list(self.decisions.glob('D*.md')))

    def test_install_host_is_never_asked_as_an_exception(self):
        self.write(self.project_file, '[actions.install-host]\nallow = false\n')
        head = git(self.repo, 'rev-parse', 'HEAD')
        refused = self.run_tool('do', '--action', 'install-host', '--commit', head, '--', sys.executable, '-c', 'pass')
        self.assertEqual(refused.returncode, 1)
        declared = self.run_tool('check', '--action', 'install-host', '--commit', head, '--cannot-fix', 'nobody can')
        for text in (refused.stderr, declared.stdout):
            self.assertNotIn(' ask --', text)
        self.assertNotIn('--cannot-fix', refused.stderr)
        asked = self.ask(f'install-host {head}', '--confirm-option', 'A', fail=True)
        self.assertIn('install-host never takes --question', asked)
        self.assertIn('ask the user to allow it', asked)
        self.assertFalse(list(self.decisions.glob('D*.md')))

    def test_an_approved_mixed_ask_still_needs_the_agent_fixes(self):
        self.write(self.global_file, MERGE)
        self.write(self.project_file, '[actions.merge]\nallow = false\n')
        head = self.ready_merge(reviewer=None)
        self.decision('D1')
        run = ('--', sys.executable, '-c', 'open("ran", "w").close()')
        flags = ('do', '--action', 'merge', '--branch', 'dev', '--commit', head, '--question', 'D1')
        result = self.run_tool(*flags, *run)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('the agent must fix before the approved command runs', result.stderr)
        self.assertIn('independent final review', result.stderr)
        self.assertFalse((self.repo / 'ran').exists())
        head = self.ready_merge()
        self.ask(f'merge dev {head}', '--confirm-option', 'A')  # D2: only the user's own reason is left
        self.answer('D2', 'A')
        result = self.run_tool(*flags[:-3], head, '--question', 'D2', *run)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.repo / 'ran').exists())

    def test_no_card_while_a_reason_the_agent_can_fix_is_open(self):
        self.write(self.global_file, MERGE)
        self.write(self.project_file, '[actions.merge]\nallow = false\n')
        head = self.ready_merge(passed=False)
        for name in ('codex', 'claude', 'agy'):
            self.write(self.bin / name, f'#!/bin/sh\ntouch {self.root}/called\nexit 99\n')
        refused = self.ask(f'merge dev {head}', '--confirm-option', 'A', fail=True)
        self.assertIn('Agent fix first', refused)
        self.assertIn('suite-gate.py affected', refused)
        self.assertFalse((self.root / 'called').exists())
        self.assertFalse(list(self.decisions.glob('D*.md')))

    def test_only_an_answer_after_escalation_waives_agent_fixes(self):
        self.write(self.global_file, MERGE)
        self.write(self.project_file, '[actions.merge]\nallow = false\n')
        head = self.ready_merge(reviewer=None)
        self.decision('D1')  # answered 2026-10-25 while only allow=false was shown
        run = ('--', sys.executable, '-c', 'open("ran", "w").close()')
        flags = ('do', '--action', 'merge', '--branch', 'dev', '--commit', head)
        at = '2026-11-01T00:00:00+08:00'
        self.assertEqual(self.run_tool(*flags, '--question', 'D1', *run, moment=at).returncode, 1)
        self.project_file.unlink()  # the user's condition clears; the review is still missing
        results = [self.run_tool(*flags, '--question', 'D1', *run, moment=at) for _ in range(5)]
        self.assertEqual([r.returncode for r in results], [1] * 5)
        self.assertIn('escalate merge dev', results[-1].stderr)
        self.assertIn('waives them only after', results[-1].stderr)
        plain = self.run_tool(*flags, *run, moment=at)  # without --question
        self.assertIn('escalate merge dev', plain.stderr)
        self.assertIn('ask the user and add --question', plain.stderr)
        self.assertFalse((self.repo / 'ran').exists())
        self.assertEqual(self.records(), [])
        # The orchestrator asks again; the user's later answer waives the missing review.
        self.decision('D2')
        path = self.decisions / 'D2.md'
        text = path.read_text().replace('2026-10-25T00:30:34', '2026-11-02T09:00:00')
        path.write_text(text.replace('- status:', '- action: merge dev 1234567\n- status:', 1))
        other = self.run_tool(*flags, '--question', 'D2', *run, moment='2026-11-03T00:00:00+08:00')
        self.assertEqual(other.returncode, 1)  # an answer about another commit waives nothing
        path.write_text(text.replace('- status:', self.offered(head), 1))
        result = self.run_tool(*flags, '--question', 'D2', *run, moment='2026-11-03T00:00:00+08:00')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.repo / 'ran').exists())
        self.assertEqual(self.records()[0]['question'], 'D2')

    def test_declaring_a_reason_unfixable_escalates_in_one_call_and_the_answer_then_runs(self):
        self.write(self.global_file, MERGE)
        head = self.ready_merge(reviewer=None)
        self.decision('D1')  # the user agreed in a card without an action line
        run = ('--', sys.executable, '-c', 'open("ran", "w").close()')
        flags = ('do', '--action', 'merge', '--branch', 'dev', '--commit', head)
        at = '2026-11-01T00:00:00+08:00'
        refused = self.run_tool(*flags, '--question', 'D1', *run, moment=at)
        self.assertEqual(refused.returncode, 1)
        self.assertIn(f"preauth check --action merge --branch dev --commit {head} --cannot-fix 'WHY'",
                      refused.stderr)
        self.assertIn(f"--action 'merge dev {head}'", refused.stderr)
        self.assertIn('ledger leave-tiny ROW --reason WHY', refused.stderr)
        declared = self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit', head,
                                 '--cannot-fix', 'the reviewer left; the user accepts the risk', moment=at)
        self.assertIn('escalate merge dev', declared.stdout + declared.stderr)
        self.assertIn('declared that no agent can fix', declared.stdout + declared.stderr)
        self.assertIn('the user accepts the risk', declared.stdout + declared.stderr)
        self.assertEqual(self.run_tool(*flags, '--question', 'D1', *run, moment=at).returncode, 1)
        self.decision('D2')
        path = self.decisions / 'D2.md'
        text = path.read_text().replace('2026-10-25T00:30:34', '2026-11-02T09:00:00')
        path.write_text(text.replace('- status:', self.offered(head), 1))
        result = self.run_tool(*flags, '--question', 'D2', *run, moment='2026-11-03T00:00:00+08:00')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.repo / 'ran').exists())
        self.assertEqual(self.records()[0]['question'], 'D2')

    def test_an_escalated_mixed_ask_shows_every_reason(self):
        self.write(self.global_file, MERGE)
        self.write(self.project_file, '[actions.merge]\nallow = false\n')
        head = self.ready_merge(reviewer=None)
        args = ('merge', '--branch', 'dev', '--commit', head)
        verdicts = [self.check(*args) for _ in range(4)]
        self.assertEqual([v['verdict'] for v in verdicts], ['ask'] * 4)
        self.assertNotIn('escalated', verdicts[2])
        line = self.run_tool('check', '--action', *args).stdout.splitlines()[0]
        self.assertIn('independent final review', line)
        self.assertIn('sent back 5 times', line)

    def test_do_refuses_a_fix_verdict_without_running(self):
        self.write(self.project_file, MERGE)
        head = self.ready_merge(reviewer=None)
        result = self.run_tool('do', '--action', 'merge', '--branch', 'dev', '--commit', head,
                               '--', sys.executable, '-c', 'open("ran", "w").close()')
        self.assertEqual(result.returncode, 1)
        self.assertIn('sent merge back to the agent', result.stderr)
        self.assertIn('Fix: Row 1 needs an independent final review', result.stderr)
        self.assertFalse((self.repo / 'ran').exists())

    def recheck(self, action_line):
        path = self.decisions / 'D9.md'
        self.write(path, f'# D9\n- status: pending\n- session: {SESSION}\n- action: {action_line}\n')
        env = dict(XDG_CONFIG_HOME=str(self.config), HOME=str(self.root / 'home'),
                   XDG_STATE_HOME=str(self.root / 'state'), SUITE_GATE_STATE_DIR=str(self.gate_state),
                   PATH=f'{self.bin}:/usr/bin:/bin', GIT_CONFIG_NOSYSTEM='1')
        output = subprocess.run([sys.executable, '-c', RECHECK, str(SCRIPTS), str(path),
                                 str(self.repo), SESSION], capture_output=True, text=True,
                                env=env, check=True).stdout
        return eval(output)  # noqa: S307 - our own repr of two strings or None

    def test_asking_the_user_about_a_fix_verdict_is_refused(self):
        self.write(self.project_file, MERGE)
        head = self.ready_merge(reviewer=None)
        block, _ = self.recheck(f'merge dev {head}')
        self.assertIn('退回', block or '')
        self.write(self.project_file, '[actions.merge]\nallow = false\nbranches = ["dev"]\n')
        self.assertEqual(self.recheck(f'merge dev {head}'), (None, None))


class TicketlessCommits(WriteCase):
    """Commits without a ticket of this project: a note on an allowed push (#1070). Where they still
    stop a push, one whose ticket is known (the merge that brought it in, or the pushed branch's
    ledger row or name) is the agent's to reword; the rest are the user's."""

    ALLOWED = '[actions.push]\nallow = true\nbranches = ["dev", "main", "live", "feat/7-x"]\n'

    def setUp(self):
        super().setUp()
        remote = self.root / 'remote.git'
        git(self.root, 'init', '-q', '--bare', str(remote))
        git(self.repo, 'remote', 'add', 'origin', str(remote))
        git(self.repo, 'push', '-q', 'origin', 'dev')
        self.write(self.project_file, '[actions.push]\nallow = true\nbranches = ["dev", "feat/7-x"]\n')
        self.ledger(dict(id=1, ticket='#7', stage='impl', status='in_progress', agent='dev'))

    def ledger(self, *items):
        path = self.repo / '.lat/v2/ledgers' / f'{SESSION}-r1.json'
        self.session(ledger=str(path))
        doc = dict(workspace=str(self.repo), integration_branch='dev', items=list(items),
                   reviews=[], problems=[])
        subprocess.run([sys.executable, '-c',
                        'import sys,json,pathlib; sys.path.insert(0,sys.argv[1]); import _journal as j; '
                        'p=pathlib.Path(sys.argv[2]); p.parent.mkdir(parents=True,exist_ok=True); '
                        'j.append(p,j.load(p)[0] if p.exists() else j.ZERO,json.load(sys.stdin),"fixture")',
                        str(SCRIPTS), str(path)], input=json.dumps(doc), text=True, check=True)

    def merge_feature(self, message):
        git(self.repo, 'checkout', '-q', '-b', 'feature')
        bare = self.commit('fix: forgot the ticket', 'f.txt')
        git(self.repo, 'checkout', '-q', 'dev')
        git(self.repo, 'merge', '-q', '--no-ff', 'feature', '-m', message)
        return bare

    def test_a_merge_naming_one_ledger_ticket_makes_its_commits_agent_fixable(self):
        self.write(self.project_file, '[actions.push]\nallow = true\nbranches = ["feat/7-x"]\n')
        bare = self.merge_feature('merge: the feature (#7)')
        verdict = self.check('push', '--branch', 'dev')
        found = next(i for i, reason in enumerate(verdict['reasons']) if 'lacks the ticket' in reason)
        self.assertIn(f'{bare[:12]} "fix: forgot the ticket" (ticket #7 from merge', verdict['reasons'][found])
        self.assertIn('reword', verdict['reason_fixes'][found])

    def test_unknown_or_ambiguous_tickets_stay_with_the_user(self):
        self.write(self.project_file, '[actions.push]\nallow = false\nbranches = ["dev"]\n')
        self.ledger(dict(id=1, ticket='#7', stage='impl', status='done', agent='dev'),
                    dict(id=2, ticket='#8', stage='impl', status='done', agent='dev'))
        # dev merged into a feature, the feature then merged back: only the outer merge counts.
        git(self.repo, 'checkout', '-q', '-b', 'side')
        side = self.commit('feat: side work (#8)', 's.txt')
        git(self.repo, 'checkout', '-q', 'dev')
        self.commit('fix: on dev, no ticket', 'n.txt')
        git(self.repo, 'checkout', '-q', 'side')
        git(self.repo, 'merge', '-q', '--no-ff', 'dev', '-m', 'merge: sync dev into side (#7)')
        git(self.repo, 'checkout', '-q', 'dev')
        git(self.repo, 'merge', '-q', '--no-ff', 'side', '-m', 'merge: side (#8)')
        verdict = self.check('push', '--branch', 'dev')
        self.assertEqual(verdict['verdict'], 'ask', verdict)
        self.assertIn('"fix: on dev, no ticket" (no ticket)', ' '.join(verdict['reasons']))
        git(self.repo, 'branch', '-q', '-D', 'side')
        for message in ('merge: two tickets (#7, #8)', 'merge: not on a ledger (#9)', 'merge: none'):
            with self.subTest(message):
                git(self.repo, 'reset', '-q', '--hard', 'origin/dev')
                git(self.repo, 'branch', '-q', '-D', 'feature') if 'feature' in git(self.repo, 'branch') else None
                self.merge_feature(message)
                verdict = self.check('push', '--branch', 'dev')
                self.assertEqual(verdict['verdict'], 'ask', verdict)
                self.assertIn('(no ticket)', ' '.join(verdict['reasons']))
        git(self.repo, 'reset', '-q', '--hard', 'origin/dev')
        self.commit('fix: direct on dev', 'd.txt')
        self.assertIn('(no ticket)', ' '.join(self.check('push', '--branch', 'dev')['reasons']))

    def test_the_pushed_branch_name_or_row_names_the_ticket(self):
        git(self.repo, 'checkout', '-q', '-b', 'feat/7-x')
        self.commit('fix: no ticket here', 'g.txt')
        verdict = self.check('push', '--branch', 'feat/7-x')
        self.assertEqual(verdict['verdict'], 'allow', verdict)
        self.assertIn('(ticket #7 from branch feat/7-x)', verdict['notes'][0])
        self.write(self.project_file, '[actions.push]\nallow = true\nbranches = ["dev"]\n')
        self.assertIn('(ticket #7 from branch feat/7-x)', ' '.join(self.check('push', '--branch', 'feat/7-x')['reasons']))


    def push_do(self, *extra):
        head = git(self.repo, 'rev-parse', 'HEAD')
        return self.run_tool('do', '--action', 'push', '--branch', 'dev', '--commit', head, *extra, '--',
                             'git', 'push', '-q', 'origin', 'dev')

    # The unpushed commits of D177 (a ticket another project's ledger holds) and D192 (no ticket).
    D177 = ("fix(board): a resident agent's page opened again no longer breaks (ouob-tw/LoopAgentTeams-work#1054)",
            'merge: leaving the resident agent page no longer breaks the board (#1054)')
    D192 = ('fix(board): an event task brings its controller back in the permission mode it had',
            'test(lat): the controller evidence fixture records the tested content')

    def test_an_allowed_push_only_notes_commits_without_a_ticket_here(self):
        self.write(self.project_file, self.ALLOWED)
        for number, message in enumerate((*self.D177, *self.D192, 'chore: elsewhere (acme/app#9)')):
            self.commit(message, f'{number}.txt')
        bare = self.merge_feature('merge: the feature (#7)')
        verdict = self.check('push', '--branch', 'dev')
        self.assertEqual((verdict['verdict'], verdict['reasons']), ('allow', []))
        basis = ' '.join(verdict['basis'])
        for words in (*(m.split(' (')[0] for m in (*self.D177, *self.D192)), '(acme/app#9)', '(no ticket)',
                      f'{bare[:12]} "fix: forgot the ticket" (ticket #7 from merge'):
            self.assertIn(words, basis)
        result = self.push_do()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records()[0]['kind'], 'auto')
        self.assertIn(self.D192[0], self.run_tool('report').stdout)

    def test_the_same_commits_still_stop_every_other_push(self):
        self.commit(self.D192[0])
        flow = {'integration_branch': 'dev', 'full_suites': [],
                'release_flow': {'integration': 'dev', 'preview': 'preview', 'production': 'stable'}}
        for name, settings, branch, registry in (
                ('main', self.ALLOWED, 'main', None),
                ('main in another spelling', self.ALLOWED.replace('"main"', '"Main"'), 'Main', None),
                ('production branch', self.ALLOWED + '[actions.deploy-prod]\nbranches = ["live"]\n', 'live', None),
                ('release-flow production', self.ALLOWED.replace('"live"', '"stable"'), 'stable', flow),
                ('unlisted', self.ALLOWED, 'other', None),
                ('allow=false', self.ALLOWED.replace('true', 'false'), 'dev', None),
                ('allow unset', self.ALLOWED.replace('allow = true\n', ''), 'dev', None)):
            with self.subTest(name):
                self.write(self.project_file, settings)
                if registry:
                    self.write(self.repo / '.suite-gate.json', json.dumps(registry))
                verdict = self.check('push', '--branch', branch, '--commit', 'HEAD')
                self.assertEqual(verdict['verdict'], 'ask', verdict)
                reason = next(i for i, text in enumerate(verdict['reasons']) if '(no ticket)' in text)
                self.assertEqual((verdict['reason_kinds'][reason], verdict['reason_fixes'][reason]), ('no-ticket', None))
                (self.repo / '.suite-gate.json').unlink(missing_ok=True)

    def test_a_held_commit_still_stops_an_allowed_push(self):
        self.write(self.project_file, self.ALLOWED)
        held = self.commit(self.D192[0])
        self.write(self.repo / '.lat/preauth-holds.json', json.dumps(dict(holds=[dict(
            commit=held, decision='D1', by='orch', at='2026-12-24T00:00:00+00:00', released=None)])))
        verdict = self.check('push', '--branch', 'dev')
        self.assertEqual(verdict['verdict'], 'ask', verdict)
        self.assertEqual(verdict['reason_kinds'], ['condition'], verdict)
        self.assertIn('held commits', verdict['reasons'][0])
        self.assertNotEqual(self.push_do().returncode, 0)

    def test_a_push_the_user_refused_or_has_yet_to_answer_is_not_waved_through(self):
        self.write(self.project_file, self.ALLOWED)
        head = self.commit(self.D192[0])
        self.approval('D1', head, 'push', '--branch', 'dev', branch='dev')
        path = self.decisions / 'D1.md'
        answered = path.read_text()
        for text, verdict in ((answered.replace('- 答覆：A. 可以', '- 答覆：B 先不要推'), 'ask'),
                              (answered.replace('- status: answered', '- status: pending'), 'ask'),
                              (answered, 'allow')):
            with self.subTest(verdict=verdict):
                path.write_text(text)
                self.assertEqual(self.check('push', '--branch', 'dev')['verdict'], verdict)
                self.commit(f'chore: later work {len(text)}')
                self.assertEqual(self.check('push', '--branch', 'dev')['verdict'], verdict)
                git(self.repo, 'reset', '-q', '--hard', head)
        path.write_text(answered.replace('- 答覆：A. 可以', '- 答覆：B 先不要推'))
        self.assertNotEqual(self.push_do().returncode, 0)

    def test_a_push_the_user_approved_reports_the_same_note(self):
        self.write(self.project_file, self.ALLOWED + 'hours = "00:00-00:01"\ntimezone = "UTC"\n')
        head = self.commit(self.D192[0])
        at = dict(moment='2026-12-24T12:00:00+00:00')
        self.approval('D1', head, 'push', '--branch', 'dev', branch='dev', **at)
        path = self.decisions / 'D1.md'
        path.write_text(re.sub(r'(?m)^- action-reasons: (.*)$', lambda found: '- action-reasons: ' + json.dumps(
            [key for reason in json.loads(found[1]) for key in lat_preauth.reason_keys(reason)]), path.read_text()))
        result = self.run_tool('do', '--action', 'push', '--branch', 'dev', '--commit', head, '--question', 'D1',
                               '--', 'git', 'push', '-q', 'origin', 'dev', **at)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(self.D192[0], self.run_tool('report').stdout)


class FormatNamesAreNotTickets(WriteCase):
    """#888: an `OWNER/REPO#N` whose two names have no lowercase letter is a format name."""
    ledger = TicketlessCommits.ledger

    def setUp(self):
        super().setUp()
        remote = self.root / 'remote.git'
        git(self.root, 'init', '-q', '--bare', str(remote))
        git(self.repo, 'remote', 'add', 'origin', str(remote))
        git(self.repo, 'push', '-q', 'origin', 'dev')
        self.write(self.project_file, '[actions.push]\nallow = true\nbranches = ["dev"]\n')
        self.ledger(dict(id=1, ticket='#36', stage='impl', status='in_progress', agent='dev'))

    def reasons(self, message, listed=False):
        """The note the allowed push carries about its commits."""
        self.commit(message, 'f.txt')
        verdict = self.check('push', '--branch', 'dev')
        self.assertEqual(verdict['verdict'], 'allow', verdict)
        self.assertEqual(bool(verdict.get('notes')), listed, verdict)
        return ' '.join(verdict.get('notes', []))

    def test_format_names_beside_the_real_ticket_are_not_listed(self):
        for message in ('fix(sshkey): import Ed25519 PKCS#8 and CRLF keys, hide stderr of a failed '
                        'key source (owner/repo#36)',
                        'fix: normalize CRLF/PKCS#8 keys (#36)',
                        'fix: parse PEM/PKCS#8 input\n\nTCP/IP#1 too (#36)'):
            with self.subTest(message):
                self.reasons(message)

    def test_a_bare_pkcs_name_is_not_a_ticket(self):
        self.assertIn('(no ticket)', self.reasons('fix: parse PKCS#8 keys', True))

    def test_only_a_format_name_is_still_no_ticket(self):
        reasons = self.reasons('fix: normalize CRLF/PKCS#8 keys', True)
        self.assertIn('(no ticket)', reasons)
        self.assertNotIn('crlf/pkcs', reasons)

    def test_an_explicit_external_ticket_is_still_listed(self):
        reasons = self.reasons('fix: upstream (other-owner/some-repo#5)', True)
        self.assertIn('other-owner/some-repo#5', reasons)

    def test_a_known_repo_written_in_capitals_still_counts(self):
        self.write(self.repo / 'docs/agents/issue-tracker.md', 'gh issue view 1 -R own/tracker\n')
        self.ledger(dict(id=1, ticket='own/tracker#36', stage='impl', status='in_progress', agent='dev'))
        self.reasons('fix: x (OWN/TRACKER#36)')

    def test_the_own_tracker_in_capitals_counts_without_a_ledger_repo(self):
        self.write(self.repo / 'docs/agents/issue-tracker.md', 'gh issue view 1 -R own/tracker\n')
        self.reasons('fix: x (OWN/TRACKER#36)')

    def test_a_capital_repo_named_by_a_ledger_ticket_counts(self):
        self.ledger(dict(id=1, ticket='ABC/DEF#9', stage='impl', status='in_progress', agent='dev'))
        self.reasons('fix: x (ABC/DEF#9)')

    def test_a_capital_repo_on_no_ledger_is_a_format_name_even_for_a_ticket_number(self):
        self.assertIn('(no ticket)', self.reasons('fix: x (ABC/DEF#9)', True))


class AdvisorSettlement(Routing):
    """Two advisors' yes runs an action only where the user need not answer (#1046)."""

    def advisors(self, vote='A'):
        reply = json.dumps(dict(vote=vote, must_ask='none', reason=f'選 {vote}'), ensure_ascii=False)
        for name in ('codex', 'claude'):
            self.write(self.bin / name, f"#!/bin/sh\ncat >/dev/null\necho '{reply}'\n")
            (self.bin / name).chmod(0o755)

    def unset_merge(self, **ready):
        """A finished merge that only asks because no layer says anything about merging."""
        return self.ready_merge(**ready)

    def merge_do(self, head, key='D1', fail=False):
        result = self.run_tool('do', '--action', 'merge', '--branch', 'dev', '--commit', head, '--question', key,
                               '--', sys.executable, '-c', 'open("ran", "w").close()')
        self.assertEqual(result.returncode != 0, fail, result.stdout + result.stderr)
        return result.stdout + result.stderr

    def test_two_votes_run_a_merge_and_the_record_says_advisors(self):
        self.advisors()
        head = self.unset_merge()
        out = self.ask(f'merge dev {head}', '--confirm-option', 'A')
        self.assertIn('D1 advisor-resolved A', out)
        self.assertIn('--question D1', out)
        self.merge_do(head)
        self.assertTrue((self.repo / 'ran').exists())
        self.assertEqual(self.records()[0]['kind'], 'advisor')
        report = self.run_tool('report').stdout
        self.assertIn('參謀代決，待決 D1', report)
        self.assertNotIn('人工核准，待決', report)

    def test_an_advisors_no_runs_nothing(self):
        self.advisors('B')
        head = self.unset_merge()
        self.assertIn('advisor-resolved B', self.ask(f'merge dev {head}', '--confirm-option', 'A'))
        self.merge_do(head, fail=True)
        self.assertFalse((self.repo / 'ran').exists())

    def test_the_user_overrules_the_settlement(self):
        self.advisors()
        head = self.unset_merge()
        self.ask(f'merge dev {head}', '--confirm-option', 'A')
        self.cli('ask', '--client', 'claude', '--reopen', 'D1')
        self.merge_do(head, fail=True)
        self.answer('D1', 'B 不要合併')
        self.merge_do(head, fail=True)
        self.assertFalse((self.repo / 'ran').exists())

    # What the advisors read must say what was really reviewed and tested.
    PROVEN = ('## 要照樣併進 dev 嗎？\n獨立審查和驗收都做過，測試 3541 項通過，只是紀錄不在這裡。\n\n'
              '- A. 照樣合併\n- B. 不要合併\n\n➡️ A：檢查都做完了。')

    def merge_vote(self, head, card=PROVEN, branch='dev'):
        self.CARD = card
        return self.ask(f'merge {branch} {head}', '--confirm-option', 'A')

    def test_two_votes_settle_a_merge_that_only_lacks_records(self):
        self.advisors()
        self.write(self.project_file, MERGE)

        def unproven(doc):
            doc['items'][1].update(status='in_progress')
        cases = dict(impl=dict(mutate=lambda doc: doc.update(items=[], reviews=[])), review=dict(reviewer=None),
                     old_review=dict(stale=True), qa=dict(qa=None), open_qa=dict(mutate=unproven),
                     all=dict(qa=None, reviewer=None))
        for number, (name, ready) in enumerate(cases.items(), 1):
            with self.subTest(name):
                (self.repo / 'ran').unlink(missing_ok=True)
                git(self.repo, 'commit', '-q', '--allow-empty', '-m', name)
                head = self.ready_merge(**ready)
                verdict = self.check('merge', '--branch', 'dev', '--commit', head)
                self.assertEqual(set(verdict['reason_kinds']), {'missing-record'}, verdict)
                self.assertIn(f'D{number} advisor-resolved A', self.merge_vote(head))
                self.merge_do(head, f'D{number}')
                self.assertTrue((self.repo / 'ran').exists())
                self.assertEqual(self.records()[-1]['kind'], 'advisor')
        self.assertIn('參謀代決，待決 D1', self.run_tool('report').stdout)

    def test_unproven_qa_alone_still_merges_without_a_question(self):
        self.write(self.project_file, MERGE)
        head = self.ready_merge(qa_counts={'pass': 3, 'fail': 0, 'unproven': 2})
        self.assertEqual(self.check('merge', '--branch', 'dev', '--commit', head)['verdict'], 'allow')

    def test_the_send_back_names_the_vote_only_when_records_are_all_that_is_missing(self):
        self.write(self.project_file, MERGE)
        for ready, named in ((dict(reviewer=None), True), (dict(reviewer=None, passed=False), False)):
            text = self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit',
                                 self.ready_merge(**ready)).stdout
            self.assertEqual('two advisors may settle it' in text, named, text)

    def test_without_two_votes_the_user_decides_and_their_yes_runs_it(self):
        self.write(self.project_file, MERGE)
        head = self.ready_merge(reviewer=None)  # every advisor program fails here
        self.assertIn('DECIDE: D1', self.merge_vote(head))
        self.merge_do(head, fail=True)
        self.answer('D1', 'A')
        self.merge_do(head)
        self.assertEqual(self.records()[-1]['kind'], 'manual')

    def test_the_card_for_a_missing_record_states_the_review_and_the_tests(self):
        self.advisors()
        self.write(self.project_file, MERGE)
        head = self.ready_merge(reviewer=None)
        for card in (self.PROVEN.replace('審查', '檢查'), self.PROVEN.replace('驗收', '').replace('測試', '')):
            self.CARD = card
            self.assertIn('what review and which tests were really done',
                          self.cli('ask', '--client', 'claude', '--category', 'other', '--subject', 'none', '--action',
                                   f'merge dev {head}', '--confirm-option', 'A', stdin=card, fail=True))
        self.assertFalse(list(self.decisions.glob('D*.md')))

    def assert_users(self, head, branch='dev'):
        """No vote is held, and a settlement made anyway runs nothing."""
        for name in ('codex', 'claude', 'agy'):
            self.write(self.bin / name, f'#!/bin/sh\ntouch {self.root}/called\nexit 99\n')
        self.assertIn('DECIDE:', self.merge_vote(head, branch=branch))
        self.assertFalse((self.root / 'called').exists())
        self.assertFalse((self.repo / 'ran').exists())

    def failing(self, doc):
        doc['items'][1].update(qa_counts={'pass': 3, 'fail': 1, 'unproven': 0})

    def test_votes_never_cover_failed_tests_failed_qa_or_open_findings(self):
        self.write(self.project_file, MERGE)
        self.commit('work (#1)')

        def hidden(doc):  # no row covers this commit, so the check alone names only the missing row
            doc['items'] = [dict(row, evidence={'commit': ['0' * 40]}) for row in doc['items']]

        def hidden_failure(doc):
            self.failing(doc)
            hidden(doc)

        def hidden_level(level):
            def mutate(doc):
                hidden(doc)
                doc['problems'] = [dict(id=1, row=2, level=level, resolution=None)]
            return mutate
        for name, ready in dict(
                no_tests=dict(reviewer=None, passed=None), failed_tests=dict(reviewer=None, passed=False),
                finding=dict(reviewer=None, problem=True), failed_qa=dict(reviewer=None, mutate=self.failing),
                hidden_failure=dict(mutate=hidden_failure), hidden_a=dict(mutate=hidden_level('甲')),
                hidden_b=dict(mutate=hidden_level('乙'))).items():
            with self.subTest(name):
                self.gate_state.joinpath('ledger.jsonl').unlink(missing_ok=True)
                head = self.ready_merge(**ready)
                # Unfixed work goes back to the agent. Even declared unfixable it is no advisors' matter.
                self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit', head, '--cannot-fix', 'nobody')
                self.assert_users(head)

    def test_a_resolved_finding_or_a_waived_or_superseded_failure_leaves_the_vote(self):
        self.advisors()
        self.write(self.project_file, MERGE)
        self.commit('work (#1)')

        def settled(doc):
            doc['items'][1].update(qa_counts={'pass': 3, 'fail': 1, 'unproven': 0}, qa_waiver='D9 r1')
            doc['problems'] = [dict(id=1, row=2, level='甲', resolution='fixed'),
                               dict(id=2, row=2, level='丙', resolution=None)]

        def proven_later(doc):
            self.failing(doc)
            doc['items'].append(dict(doc['items'][1], id=3, qa_counts={'pass': 4, 'fail': 0, 'unproven': 0}))
        for number, mutate in enumerate((settled, proven_later), 1):
            head = self.ready_merge(reviewer=None, mutate=mutate)
            self.assertIn(f'D{number} advisor-resolved', self.merge_vote(head))

    def test_a_failure_on_an_earlier_rounds_ledger_still_holds(self):
        self.write(self.project_file, MERGE)
        self.commit('work (#1)')
        self.ready_merge(mutate=self.failing)
        ledgers = self.repo / '.lat/v2/ledgers'
        for path in list(ledgers.iterdir()):
            if path.name.startswith(f'{SESSION}-r1.'):
                path.rename(ledgers / path.name.replace(SESSION, 'earlier'))
        self.assert_users(self.ready_merge(mutate=lambda doc: doc.update(items=[], reviews=[])))

    def test_a_failure_recorded_after_the_vote_stops_the_merge(self):
        self.advisors()
        self.write(self.project_file, MERGE)
        self.commit('work (#1)')
        head = self.ready_merge(reviewer=None)
        self.assertIn('advisor-resolved', self.merge_vote(head))
        self.ready_merge(reviewer=None, mutate=self.failing)
        self.assertIn('ended with FAIL', self.merge_do(head, fail=True))
        self.assertFalse((self.repo / 'ran').exists())

    def test_votes_never_cover_a_release_branch_or_allow_false(self):
        head = self.ready_merge(reviewer=None)
        git(self.repo, 'branch', 'main')
        git(self.repo, 'branch', 'stable')
        for name, settings, branch in (
                ('main', MERGE.replace('"dev"', '"main"'), 'main'),
                ('allow-false', MERGE.replace('true', 'false'), 'dev'),
                ('release-flow production', MERGE.replace('"dev"', '"stable"'), 'stable')):
            with self.subTest(name):
                self.write(self.project_file, settings)
                if branch == 'stable':
                    self.write(self.repo / '.suite-gate.json', json.dumps(dict(
                        integration_branch='dev', full_suites=[],
                        release_flow=dict(integration='dev', preview='preview', production='stable'))))
                # Records missing on a release branch stay the agent's to fix until it is declared unfixable.
                self.run_tool('check', '--action', 'merge', '--branch', branch, '--commit', head,
                              '--cannot-fix', 'nobody can')
                self.assert_users(head, branch)

    def test_a_users_no_or_open_question_holds_a_merge_that_lacks_records(self):
        self.write(self.project_file, MERGE)
        head = self.ready_merge(reviewer=None)
        self.merge_vote(head)  # the advisors fail, so D1 is the user's
        self.assert_users(head)
        self.answer('D1', 'B 不要合併')
        self.advisors()
        self.assertIn('DECIDE:', self.merge_vote(head))

    def test_a_condition_that_appeared_after_the_settlement_needs_a_new_question(self):
        self.advisors()
        head = self.unset_merge()
        self.ask(f'merge dev {head}', '--confirm-option', 'A')
        self.gate_state.joinpath('ledger.jsonl').unlink()
        self.merge_do(head, fail=True)
        self.assertFalse((self.repo / 'ran').exists())

    def test_a_push_or_merge_into_a_release_branch_goes_to_the_user_in_any_spelling(self):
        self.advisors()
        head = self.unset_merge()
        git(self.repo, 'branch', 'main')
        git(self.repo, 'branch', 'live')
        self.write(self.project_file, '[actions.deploy-prod]\nbranches = ["live"]\n')
        for number, action in enumerate((f'push main {head}', f'push refs/heads/main {head}',
                                         f'push heads/main {head}', f'merge main {head}', f'push live {head}'), 1):
            with self.subTest(action):
                self.assertIn('DECIDE:', self.ask(action, '--confirm-option', 'A'))

    def test_two_votes_settle_a_branch_the_settings_do_not_list(self):
        self.advisors()
        self.write(self.global_file, MERGE)
        head = self.ready_merge()
        self.assertIn('advisor-resolved A', self.ask(f'merge preview {head}', '--confirm-option', 'A'))

    def test_a_written_allow_false_keeps_the_action_with_the_user(self):
        self.advisors()
        self.write(self.global_file, MERGE)
        self.write(self.project_file, '[actions.merge]\nallow = false\n')
        head = self.ready_merge()
        self.assertIn('DECIDE:', self.ask(f'merge dev {head}', '--confirm-option', 'A'))

    def test_a_question_the_user_has_or_refused_is_never_settled_again(self):
        head = self.unset_merge()
        self.advisors('human')
        self.assertIn('DECIDE:', self.ask(f'merge dev {head}', '--confirm-option', 'A'))  # D1, pending
        self.advisors()
        self.assertIn('DECIDE:', self.ask(f'merge dev {head[:10]}', '--confirm-option', 'B'))  # D2
        self.answer('D1', 'B 不要合併')
        self.answer('D2', 'A 照樣合併')  # D2 meant no by its own yes letter B
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'same content')
        same = self.ready_merge()
        self.assertIn('DECIDE:', self.ask(f'merge dev {same}', '--confirm-option', 'A'))  # D3
        self.answer('D3', 'B 不要合併')
        self.commit('more')
        later = self.ready_merge()
        self.assertIn('DECIDE:', self.ask(f'merge dev {later}', '--confirm-option', 'A'))  # D4
        self.answer('D4', 'A 照樣合併')
        self.commit('most', 'c.txt')
        after_yes = self.ready_merge()
        self.assertIn('advisor-resolved A', self.ask(f'merge dev {after_yes}', '--confirm-option', 'A'))

    def test_a_later_no_from_the_user_stops_an_earlier_settlement(self):
        head = self.unset_merge()
        self.advisors()
        self.ask(f'merge dev {head}', '--confirm-option', 'A')  # D1, settled
        self.advisors('human')
        self.decision('D2')
        path = self.decisions / 'D2.md'
        path.write_text(path.read_text().replace('- 答覆：A. 可以', '- 答覆：B 不要').replace(
            '- status:', f'- action: merge dev {head}\n- status:', 1))
        self.merge_do(head, fail=True)
        self.assertFalse((self.repo / 'ran').exists())

    def answered(self, key, action, text, when, offer=True):
        """A record the user answered, with or without the stored yes option."""
        self.decision(key)
        path = self.decisions / f'{key}.md'
        header = f'- action: {action}\n'
        if offer:
            header += '- confirm-option: A 可以\n- action-reasons: []\n- offer-revision: r1\n'
        path.write_text(path.read_text().replace('- status:', header + '- status:', 1)
                        .replace('- 答覆：A. 可以', f'- 答覆：{text}').replace('2026-10-25T00:30:34', when))

    def test_an_older_answer_without_a_stored_yes_option_is_no_objection(self):
        self.advisors()
        head = self.unset_merge()
        for number, text in enumerate(('A. 併', '直接併上去', 'A. 不等，審查完就併', 'A. 別的都不用管，併'), 1):
            self.answered(f'OLD-{number}', f'merge dev {head}', text, '2026-10-25T00:30:34', offer=False)
        self.assertIn('advisor-resolved A', self.ask(f'merge dev {head}', '--confirm-option', 'A'))

    def test_an_older_answer_that_plainly_refuses_is_still_a_no(self):
        self.advisors()
        head = self.unset_merge()
        for number, text in enumerate(('B 不要合併', 'B', '先不要'), 1):
            with self.subTest(text):
                self.answered(f'OLD-{number}', f'merge dev {head}', text, f'2026-10-2{number}T00:00:00', offer=False)
                path = self.decisions / f'OLD-{number}.md'
                path.write_text(path.read_text().replace('- status:', '- options: A 併 / B 不併\n- status:', 1))
                self.assertIn('DECIDE:', self.ask(f'merge dev {head}', '--confirm-option', 'A'))

    def withdrawn(self, key, action, asked='- asked-at: 2026-10-25T00:00:00+00:00\n'):
        """A question the user was asked and that was withdrawn unanswered."""
        self.decision(key, status='withdrawn', answer=False)
        path = self.decisions / f'{key}.md'
        path.write_text(path.read_text().replace('- status:', (
            f'- action: {action}\n- confirm-option: A 可以\n- action-reasons: []\n- offer-revision: r1\n{asked}'
            '- status:'), 1) + '\n## 撤回\n\n- 原因：過時\n- 依據：chat\n- 時間：2026-10-25T01:00:00+00:00\n')

    def test_a_withdrawn_question_keeps_its_action_with_the_user(self):
        # ouob-tw/LoopAgentTeams-work#1065 overrides #1046 here: withdrawing is no consent.
        self.advisors()
        head = self.unset_merge()
        self.withdrawn('D1', f'merge dev {head}')
        self.assertIn('DECIDE: D2', self.ask(f'merge dev {head}', '--confirm-option', 'A'))
        refused = self.merge_do(head, key='D2', fail=True)
        self.assertFalse((self.repo / 'ran').exists(), refused)
        self.answer('D2', 'A')
        self.merge_do(head, key='D2')
        self.assertTrue((self.repo / 'ran').exists())
        self.commit('second', 'b.txt')  # the yes covers the withdrawn card for later commits as well
        later = self.ready_merge()
        self.assertIn('advisor-resolved A', self.ask(f'merge dev {later}', '--confirm-option', 'A'))

    def test_a_withdrawn_question_holds_a_later_commit_and_an_undated_record_too(self):
        self.advisors()
        head = self.unset_merge()
        self.commit('second', 'b.txt')
        later = self.ready_merge()
        for asked in ('- asked-at: 2026-10-25T00:00:00+00:00\n', ''):
            with self.subTest(asked=asked):
                self.withdrawn('OLD', f'merge dev {head}', asked)
                self.assertIn('DECIDE:', self.ask(f'merge dev {later}', '--confirm-option', 'A'))
                for path in self.decisions.glob('D*.md'):
                    path.unlink()

    def test_a_refusal_holds_when_a_later_question_is_withdrawn(self):
        self.advisors()
        head = self.unset_merge()
        self.answered('D1', f'merge dev {head}', 'B 不要', '2026-10-20T00:00:00')
        self.commit('second', 'b.txt')
        later = self.ready_merge()
        self.withdrawn('D2', f'merge dev {later}')
        self.assertIn('DECIDE:', self.ask(f'merge dev {later}', '--confirm-option', 'A'))
        # The no holds by itself, also for what the withdrawn question did not cover.
        self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit', head, '--cannot-fix', 'nobody can')
        self.assertIn('DECIDE:', self.ask(f'merge dev {head}', '--confirm-option', 'A'))

    def test_an_earlier_settlement_does_not_run_after_the_users_question_is_withdrawn(self):
        self.advisors()
        head = self.unset_merge()
        self.assertIn('D1 advisor-resolved A', self.ask(f'merge dev {head}', '--confirm-option', 'A'))
        self.withdrawn('D2', f'merge dev {head}')
        refused = self.merge_do(head, fail=True)
        self.assertIn('asked in D2, which was withdrawn', refused)
        self.assertIn('ask the user again', refused)
        self.assertFalse((self.repo / 'ran').exists())

    def test_a_withdrawn_question_about_something_else_holds_nothing(self):
        self.advisors()
        head = self.unset_merge()
        git(self.repo, 'checkout', '-q', '--orphan', 'elsewhere')
        (self.repo / 'unrelated.txt').write_text('x')
        git(self.repo, 'add', 'unrelated.txt')
        git(self.repo, 'commit', '-q', '-m', 'unrelated')
        unrelated = git(self.repo, 'rev-parse', 'HEAD')
        git(self.repo, 'checkout', '-q', '-f', 'dev')
        for number, action in enumerate((f'push dev {head}', f'merge other {head}', f'merge dev {unrelated}'), 1):
            self.withdrawn(f'OLD-{number}', action)
        self.assertIn('advisor-resolved A', self.ask(f'merge dev {head}', '--confirm-option', 'A'))

    def test_a_no_recorded_in_the_action_repository_holds_for_another_controller(self):
        self.advisors()
        other = self.root / 'other'
        other.mkdir()
        git(other, 'init', '-q', '-b', 'dev')
        git(other, 'commit', '-q', '--allow-empty', '-m', 'first')
        head = git(other, 'rev-parse', 'HEAD')
        self.session()
        where = ('--workspace', str(other), '--controller-workspace', str(self.repo))
        self.decision('D1')
        (other / '.lat/decisions').mkdir(parents=True)
        text = (self.decisions / 'D1.md').read_text().replace('- 答覆：A. 可以', '- 答覆：B 不要').replace(
            '- status:', f'- action: merge dev {head}\n- status:', 1)
        (self.decisions / 'D1.md').unlink()
        (other / '.lat/decisions/D9.md').write_text(text)
        self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit', head, *where, '--cannot-fix',
                      'nobody can')
        self.assertIn('DECIDE:', self.ask(f'merge dev {head}', '--confirm-option', 'A', *where))

    def test_the_latest_answer_counts_by_its_time_not_by_its_number(self):
        self.advisors()
        head = self.unset_merge()
        self.answered('D1', f'merge dev {head}', 'B 不要', '2026-11-02T00:00:00')  # overruled after D2's yes
        self.commit('second')
        second = self.ready_merge()
        self.answered('D2', f'merge dev {second}', 'A. 可以', '2026-11-01T00:00:00')
        self.commit('third', 'c.txt')
        third = self.ready_merge()
        self.assertIn('DECIDE:', self.ask(f'merge dev {third}', '--confirm-option', 'A'))

    def test_a_no_or_a_pending_question_holds_every_later_commit_that_contains_it(self):
        for number, status in enumerate(('answered', 'pending'), 1):
            with self.subTest(status):
                self.advisors()
                head = self.unset_merge()
                self.answered(f'D{number * 10}', f'merge dev {head}', 'B 不要', f'2026-11-0{number}T00:00:00')
                if status == 'pending':
                    path = self.decisions / f'D{number * 10}.md'
                    path.write_text(path.read_text().replace('- status: answered', '- status: pending'))
                self.commit(f'contains {status}')
                later = self.ready_merge()
                self.assertIn('DECIDE:', self.ask(f'merge dev {later}', '--confirm-option', 'A'))
                for path in self.decisions.glob('D*.md'):
                    path.unlink()

    def test_a_no_never_holds_a_commit_that_does_not_contain_it(self):
        self.advisors()
        old = self.unset_merge()
        ledger = (self.repo / '.lat/v2/ledgers' / f'{SESSION}-r1.json')
        saved = ledger.read_bytes(), (self.gate_state / 'ledger.jsonl').read_bytes()
        self.commit('refused work')
        newer = git(self.repo, 'rev-parse', 'HEAD')
        self.answered('D1', f'merge dev {newer}', 'B 不要', '2026-11-01T00:00:00')
        ledger.write_bytes(saved[0])
        (self.gate_state / 'ledger.jsonl').write_bytes(saved[1])
        self.assertIn('advisor-resolved A', self.ask(f'merge dev {old}', '--confirm-option', 'A'))

    def test_a_record_without_a_stored_yes_option_holds_only_its_own_commit(self):
        self.advisors()
        head = self.unset_merge()
        self.answered('OLD-1', f'merge dev {head}', 'B 不要合併', '2026-10-25T00:30:34', offer=False)
        self.commit('later')
        later = self.ready_merge()
        self.assertIn('advisor-resolved A', self.ask(f'merge dev {later}', '--confirm-option', 'A'))

    def test_a_record_about_a_commit_this_repository_does_not_have_holds_nothing(self):
        self.advisors()
        head = self.unset_merge()
        for number, (status, offer) in enumerate((('answered', True), ('answered', False), ('pending', True)), 1):
            self.answered(f'D{number}', f'merge dev {"5" * 40}', 'B 不要', f'2026-11-0{number}T00:00:00', offer)
            path = self.decisions / f'D{number}.md'
            path.write_text(path.read_text().replace('- status: answered', f'- status: {status}'))
        self.assertIn('advisor-resolved A', self.ask(f'merge dev {head}', '--confirm-option', 'A'))

    def test_a_record_that_names_no_commit_holds_nothing(self):
        self.advisors()
        head = self.unset_merge()
        self.answered('OLD-1', 'merge dev', 'B 不要合併', '2026-11-01T00:00:00', offer=False)
        self.assertIn('advisor-resolved A', self.ask(f'merge dev {head}', '--confirm-option', 'A'))

    def test_an_older_unanswered_question_does_not_block_a_newer_yes(self):
        head = self.unset_merge()
        self.advisors('human')
        for _ in ('D1', 'D2'):
            self.ask(f'merge dev {head}', '--confirm-option', 'A')
        self.answer('D2', 'A 照樣合併')
        self.merge_do(head, 'D2')
        self.ask(f'merge dev {head}', '--confirm-option', 'A')  # asked after that yes
        self.assertIn('D3 on this is still', self.merge_do(head, 'D2', fail=True))

    def same_second(self, *keys):
        """Give these answers one and the same second, as a fast machine can."""
        for key in keys:
            path = self.decisions / f'{key}.md'
            text, count = re.subn(r'(?m)^(## 答覆（r\d+，[^，]+，)[^）]+）', r'\g<1>2026-11-05T10:00:00+00:00）',
                                  path.read_text())
            self.assertEqual(count, 1, path)
            path.write_text(text)

    def test_answers_in_one_second_keep_the_order_they_were_recorded_in(self):
        for order, expected in (
                (('B 不要合併', 'A 照樣合併'), 'advisor-resolved A'),
                (('A 照樣合併', 'B 不要合併'), 'DECIDE:')):
            with self.subTest(order=order):
                head = self.unset_merge()
                self.advisors('human')
                first, second = 'D1', 'D2'  # numbers restart once the records are removed
                self.ask(f'merge dev {head}', '--confirm-option', 'A')
                self.ask(f'merge dev {head}', '--confirm-option', 'A')
                # The later question is answered first, so question numbers give the wrong order.
                self.answer(second, order[0])
                self.answer(first, order[1])
                self.same_second(first, second)
                self.advisors()
                self.assertIn(expected, self.ask(f'merge dev {head}', '--confirm-option', 'A'))
                for path in self.decisions.glob('D*.md'):
                    path.unlink()
                (self.repo / '.lat/panel-journal.jsonl').unlink()
                (self.repo / '.lat/questions/orch.md').unlink()

    def test_a_no_wins_when_the_order_within_one_second_cannot_be_told(self):
        self.advisors()
        head = self.unset_merge()
        for key, text in (('D1', 'B 不要'), ('D2', 'A. 可以')):  # written by hand: no journal line
            self.answered(key, f'merge dev {head}', text, '2026-11-05T10:00:00')
        self.assertIn('DECIDE:', self.ask(f'merge dev {head}', '--confirm-option', 'A'))

    # The cards that reached the user on 2026-12-23 and 24 with two advisors already agreeing (#1070),
    # without the lines the tool added and without names.
    D66 = ('## 要把「附上前次客語」合併進 Morari 嗎？\n讓 Morari 的 AI 看得到前面實際顯示的客語，能回答追問。測試 3541 項通過、'
           '0 項失敗，審查和獨立驗收也通過；沒有用真的模型測過。\n\n- A. 可以合併（建議）\n'
           '  合併到這台主機的 Morari dev，不推送、不部署。\n- B. 先不要合併\n  保留在分支上；擋回音的修改也要跟著等。\n\n'
           '➡️ A：檢查都做完了，只是紀錄放在 hakkaGPT，Morari 的合併工具讀不到，所以要你同意。')
    D177 = ('## 要把目前的 dev 推上 GitHub 嗎？\n今天合併的修改都通過測試，也都在主機或正式看板上使用了，但推送檢查找不到 #1054 '
            '的工作紀錄，所以不能自動推送。\n\n- A. 推送 dev（建議）\n  把 dev 到 d9392f2a 為止的提交推上公開的程式庫，不動 main。\n'
            '- B. 先不推送\n\n➡️ A：#1054 其實有完整紀錄，只是記在另一個專案的帳本裡，檢查工具讀不到。')
    D192 = ('## `dev` 有幾個沒有票號的提交，可以推上 GitHub 嗎？\n\n這幾個提交是另一位主控依使用者指示修的稽核問題，使用者選擇不走'
            '完整流程，所以沒開票。事後補做的獨立審查沒有找到必須修的問題，合併前測試也通過。\n\n- A. 可以推（建議）\n'
            '- B. 先不要推，要改寫提交補上票號\n\n➡️ 建議 A：只推到 `dev`，不會上預覽站或正式站；上預覽站前還會跑全套測試。')

    def test_d66_is_settled_by_the_two_votes_it_already_had(self):
        self.advisors()
        self.write(self.project_file, MERGE)
        head = self.ready_merge(mutate=lambda doc: doc.update(items=[], reviews=[]))
        self.assertIn('Finish an impl row', self.check('merge', '--branch', 'dev', '--commit', head)['reasons'][0])
        self.assertIn('D1 advisor-resolved A', self.merge_vote(head, card=self.D66))
        self.merge_do(head)

    def test_d177_and_d192_need_no_question_and_a_card_asked_anyway_is_turned_away(self):
        self.advisors()
        self.write(self.project_file, '[actions.push]\nallow = true\nbranches = ["dev"]\n')
        self.ready_merge()
        for card, message in ((self.D177, TicketlessCommits.D177[0]), (self.D192, TicketlessCommits.D192[0])):
            head = self.commit(message)
            self.assertEqual(self.check('push', '--branch', 'dev')['verdict'], 'allow')
            self.assertIn('已預先授權，直接以 lat.py preauth do 執行', self.cli(
                'ask', '--client', 'claude', '--category', 'other', '--subject', 'none', '--action', f'push dev {head}',
                '--confirm-option', 'A', stdin=card, fail=True))
        self.assertFalse(list(self.decisions.glob('D*.md')))


if __name__ == '__main__':
    unittest.main()
