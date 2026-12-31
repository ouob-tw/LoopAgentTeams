"""「以後都自動同意」 (ouob-tw/LoopAgentTeams-work#1071): offered after repeated yeses, written only by the
user's own answer, limited to what the card showed, closed when the project is told to ask."""
import json
import re
import sys
import tomllib
import unittest

from test_preauth import SCRIPTS, WriteCase, git
from test_preauth_routing import Routing as RoutingCases
from test_release_flow import FLOW, ReleaseCase as ReleaseCases

sys.path[:0] = [str(SCRIPTS.parent / 'herdr-panel'), str(SCRIPTS)]
import lat_preauth as preauth
import lat_preauth_always as standing
OPTION = '以後這類都自動同意'
ASKS = '[actions.merge]\nallow = false\nbranches = ["dev"]\n'


class Always(WriteCase):
    run_cli, cli, answer, translated = (RoutingCases.run_cli, RoutingCases.cli, RoutingCases.answer,
                                        RoutingCases.translated)
    CARD = '## 要併進 dev 嗎？\n獨立審查與測試都做過。\n\n- A. 合併\n- B. 不要合併\n\n➡️ A：檢查都做完了。'
    asked = 0

    def setUp(self):
        super().setUp()
        self.write(self.global_file, ASKS)

    def question(self, action='merge dev {}', subject='none', where=(), card=None, stuck=False, **ready):
        """A new commit and the user's card about it: (its key, its text on the panel)."""
        self.asked += 1
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', f'work {self.asked} (#1)')
        self.head = self.ready_merge(**ready)
        if stuck:  # an open agent fix allows a card only once declared unfixable
            self.run_tool('check', '--action', 'merge', '--branch', 'dev', '--commit', self.head,
                          '--cannot-fix', 'nobody can')
        self.CARD = card or type(self).CARD
        out = self.translated(('ask', '--client', 'claude', '--category', 'other', '--subject', subject, '--action',
                               action.format(self.head), '--confirm-option', 'A', *where))
        key = re.search(r'DECIDE: (D\d+)', out)[1]
        text = (self.decisions / f'{key}.md').read_text()
        return key, json.loads(text.split('\n## Card\n\n    ', 1)[1].splitlines()[0])

    def do(self, key, branch='dev', command='open("ran", "a").write("x")', fail=False, extra=()):
        result = self.run_tool('do', '--action', 'merge', '--branch', branch, '--commit', self.head, *(
            ('--question', key) if key else ()), *extra, '--', sys.executable, '-c', command)
        self.assertEqual(result.returncode != 0, fail, result.stdout + result.stderr)
        return result.stdout + result.stderr

    def ran(self):
        path = self.repo / 'ran'
        return len(path.read_text()) if path.exists() else 0

    def yes(self, times, text='A', **kwargs):
        for _ in range(times):
            key, card = self.question(**kwargs)
            self.assertNotIn(OPTION, card)
            self.answer(key, text)

    def entries(self, action='merge'):
        if not self.project_file.exists():
            return []
        return tomllib.loads(self.project_file.read_text()).get('actions', {}).get(action, {}).get('always', [])

    def verdict(self, branch='dev', **ready):
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'next (#1)')
        self.head = self.ready_merge(**ready)
        return self.check('merge', '--branch', branch, '--commit', self.head)

    def project(self, places=None, **values):
        """The project's [actions.merge] edited: told to ask, or with `places`, its standing yeses end."""
        if places or values.get('allow') is False:
            values['always'] = standing.close(self.entries(), places,
                                              preauth.current_time().isoformat(timespec='seconds'))
        if places is None:  # A setting names the answer it came from; a standing yes keeps its own.
            values['source'] = 'D8'
        text = self.project_file.read_text() if self.project_file.exists() else ''
        self.write(self.project_file, preauth.edit_section(text, ('actions', 'merge'), values))

    def board(self, action='merge', **changes):
        """The user's save in the global settings."""
        import hashlib
        file = self.global_file
        sha = hashlib.sha256(file.read_bytes() if file.exists() else b'').hexdigest()
        out = json.loads(self.cli('board', 'preauth-write', '--layer', 'global', '--workspace', str(self.repo),
                                  '--expected-sha256', sha, '--changes', json.dumps({'actions': {action: changes}}),
                                  script=SCRIPTS.parent / 'herdr-panel/lat_panel.py'))
        self.assertEqual(out['status'], 'ok', out)

    def close(self, *places):
        self.project(places)

    def granted(self):
        self.yes(3)
        key, card = self.question()
        self.answer(key, 'C')
        self.do(key)
        return key, card

    # 1, 4, 5: the option appears on the fourth card, runs this action and allows the next.
    def test_the_fourth_card_offers_it_and_choosing_it_allows_the_next(self):
        for number in range(3):
            key, card = self.question()
            self.assertNotIn(OPTION, card)
            self.answer(key, 'A')
            self.do(key)
            self.assertEqual(self.entries(), [])
        before = self.ran()
        key, card = self.question()
        self.assertIn(f'- C. 同意，{OPTION}\n  範圍：專案 repo，合併到 dev\n  自動放過：設定寫明要問\n'
                      '  優先於全域設定的「要問」\n  要關閉請告訴主控\n', card)
        self.assertLess(card.index('- B.'), card.index('- C.'))
        self.assertLess(card.index('- C.'), card.index('➡️'))
        self.answer(key, f'C. 同意，{OPTION}')
        self.do(key)
        self.assertEqual(self.ran(), before + 1)
        entry, = self.entries()
        self.assertEqual((entry['branch'], entry['source']), ('dev', key))
        verdict = self.verdict()
        self.assertEqual(verdict['verdict'], 'allow', verdict)
        self.assertIn(f'source {key}', verdict['basis'][0])
        self.do(None)
        self.assertEqual(self.records()[-1]['kind'], 'auto')
        self.assertIn(f'always merge dev from project (source {key})', self.run_tool('show').stdout)
        self.assertIn(f'always merge dev from project (source {key})', self.run_tool('report').stdout)
        self.assertEqual(self.global_file.read_text(), ASKS)

    def test_a_plain_yes_writes_nothing_however_often(self):
        self.yes(3)
        for _ in range(2):
            key, card = self.question()
            self.assertIn(OPTION, card)
            self.answer(key, 'A')
            self.do(key)
        self.assertFalse(self.project_file.exists())
        self.assertEqual(self.verdict()['verdict'], 'ask')

    # 2: a no starts the count again, also when it is typed or picks the other option.
    def test_a_no_starts_the_count_again(self):
        for refusal in ('B', '不要', 'B. 不要合併'):
            with self.subTest(refusal):
                self.yes(2)
                key, _ = self.question()
                self.answer(key, refusal)
        self.yes(3)
        key, card = self.question()
        self.assertIn(OPTION, card)
        self.answer(key, 'B')
        self.assertNotIn(OPTION, self.question()[1])

    # 3: another branch, action or project neither counts nor is covered.
    def test_other_places_never_count_together(self):
        self.yes(2)
        self.yes(1, action='merge Dev {}')
        self.assertNotIn(OPTION, self.question()[1])  # two on dev and one on Dev
        for branch in ('dev2', 'release/dev'):
            self.assertNotIn(OPTION, self.question(action=f'merge {branch} {{}}')[1])
        self.assertNotIn(OPTION, self.question(action='push dev {}')[1])

    def test_a_grant_covers_only_its_branch_and_action(self):
        self.granted()
        for branch in ('main', 'Dev', 'dev2'):
            self.assertEqual(self.verdict(branch)['verdict'], 'ask')
        self.assertEqual(self.check('push', '--branch', 'dev', '--commit', self.head)['verdict'], 'ask')

    def test_another_project_counts_and_keeps_its_own(self):
        other = self.root / 'other'
        git(self.root, 'clone', '-q', str(self.repo), str(other))
        self.yes(3)
        sha = git(other, 'rev-parse', 'HEAD')
        self.translated(('ask', '--client', 'claude', '--category', 'other', '--subject', 'none', '--action',
                         f'merge dev {sha}', '--confirm-option', 'A', '--workspace', str(other)))
        self.assertNotIn(OPTION, max(self.decisions.glob('D*.md'), key=lambda p: int(p.stem[1:])).read_text())

    def test_a_linked_worktree_is_the_same_project(self):
        self.yes(3)
        linked = self.root / 'linked'
        git(self.repo, 'worktree', 'add', '-q', '--detach', str(linked))
        self.assertIn(OPTION, self.question(where=('--workspace', str(linked)))[1])

    # 6: the yes letter with the fixed phrase is the same choice; nothing else typed is.
    def test_the_phrase_equals_the_option_even_on_the_first_card(self):
        for text in ('A 不要再問', 'a，不要再問我了。', 'A不要再問'):
            with self.subTest(text):
                key, card = self.question()
                self.assertNotIn(OPTION, card)
                self.answer(key, text)
                self.do(key)  # no --note-read: the tool carries the words out
                entry, = self.entries()
                self.assertEqual((entry['branch'], entry['source'], entry['kinds'][0]), ('dev', key, 'allow-false'))
                self.assertEqual(self.verdict()['verdict'], 'allow')
                self.project_file.unlink()

    def noted(self, key, note, text='A. 合併'):
        """The board's answer: an option picked and a 備註."""
        self.answer(key, text)
        path = self.decisions / f'{key}.md'
        path.write_text(path.read_text().replace(f'- 答覆：{text}\n', f'- 答覆：{text}\n- 備註：{note}\n'))

    def test_the_phrase_alone_in_the_note_equals_the_option(self):
        for note in ('不要再問', '不要再問我了。'):
            with self.subTest(note):
                key, _ = self.question()
                self.noted(key, note)
                self.do(key)  # no --note-read
                entry, = self.entries()
                self.assertEqual((entry['branch'], entry['source']), ('dev', key))
                self.assertEqual(self.verdict()['verdict'], 'allow')
                self.project_file.unlink()

    def test_a_note_with_anything_beyond_the_phrase_writes_nothing(self):
        for text, note in (('A. 合併', '不要再問，只限這次'), ('A. 合併', '不要再問？'), ('A. 合併', '先不要再問'),
                           ('A. 合併', '不要再問\n  記得回報'), ('A. 合併', '這次不要再問'), ('A. 合併', '「不要再問」'),
                           ('A. 合併', '以後都同意'), ('B. 不要合併', '不要再問'), ('A 記得回報', '不要再問')):
            with self.subTest(text=text, note=note):
                key, _ = self.question()
                self.noted(key, note, text)
                self.run_tool('do', '--action', 'merge', '--branch', 'dev', '--commit', self.head, '--question', key,
                              '--note-read', 'x', '--', 'true')
                self.assertFalse(self.project_file.exists())

    def test_other_words_write_nothing(self):
        for text in ('不要', '不要再問', 'A 不要', 'A 先不要再問', '不要 A 不要再問', 'A 不要再問？', 'B 不要再問',
                     '這次 A，不要再問我理由', '「A 不要再問」', 'A 不要再問，只限這次', 'A 以後都同意', OPTION + '好嗎',
                     'A 不要再問\n- 備註：只限這次', 'C', 'A 不要再問，記得回報', 'A 不用再問我'):
            with self.subTest(text):
                key, _ = self.question()
                self.answer(key, text.split('\n')[0])
                if '\n' in text:
                    path = self.decisions / f'{key}.md'
                    path.write_text(path.read_text().replace('不要再問\n', '不要再問\n- 備註：只限這次\n'))
                self.run_tool('do', '--action', 'merge', '--branch', 'dev', '--commit', self.head, '--question', key,
                              '--note-read', 'x', '--', 'true')
                self.assertFalse(self.project_file.exists())

    def test_the_phrase_on_a_card_that_may_not_offer_it_is_a_plain_yes(self):
        """Each case the ticket never offers it for: money, user data, a failed QA, an open finding."""
        failing = lambda doc: doc['items'][1].update(qa_counts={'pass': 3, 'fail': 1, 'unproven': 0})
        finding = lambda level: lambda doc: doc.update(problems=[dict(id=1, row=2, level=level, resolution=None)])
        self.yes(3)
        for name, options in dict(
                spend=dict(subject='spend'), data=dict(subject='delete-user-data'),
                worded=dict(card=self.CARD.replace('都做過。', '都做過，會刪除使用者資料。')),
                qa=dict(mutate=failing), jia=dict(mutate=finding('甲'), stuck=True), yi=dict(mutate=finding('乙'), stuck=True),
                tests=dict(passed=False, stuck=True)).items():
            with self.subTest(name):
                key, card = self.question(**options)
                self.assertNotIn(OPTION, card)
                self.answer(key, 'A 不要再問')
                out = self.run_tool('do', '--action', 'merge', '--branch', 'dev', '--commit', self.head,
                                    '--question', key, '--', sys.executable, '-c', '')
                self.assertEqual(self.entries(), [], out)
                if name in ('spend', 'data', 'worded', 'qa'):
                    self.assertEqual(out.returncode, 0, out.stderr)
                    self.assertIn('covers only this time', out.stdout)
                    self.assertIn('未寫入以後都自動同意', self.run_tool('report').stdout)

    # Only the user's own answer writes one.
    def test_a_service_or_an_advisor_writes_and_counts_nothing(self):
        self.yes(3)
        for path in self.decisions.glob('D*.md'):
            path.write_text(path.read_text().replace('，聊天，', '，經 LINE agent，'))
        key, card = self.question()
        self.assertNotIn(OPTION, card)
        self.answer(key, 'A 不要再問')
        path = self.decisions / f'{key}.md'
        path.write_text(path.read_text().replace('，聊天，', '，Morari 助理，'))
        self.assertIn('covers only this time', self.do(key))
        self.assertEqual(self.entries(), [])

    def test_an_answer_spoken_to_the_board_is_the_users_own(self):
        self.yes(3)
        for path in self.decisions.glob('D*.md'):
            path.write_text(path.read_text().replace('，聊天，', '，看板語音，'))
        key, card = self.question()
        self.assertIn(OPTION, card)
        self.answer(key, 'A 不要再問')
        path = self.decisions / f'{key}.md'
        path.write_text(path.read_text().replace('，聊天，', '，看板語音，'))
        self.do(key)
        self.assertEqual(len(self.entries()), 1)

    def test_advisors_are_never_given_the_option_and_their_yes_does_not_count(self):
        self.global_file.unlink()
        for name in ('codex', 'claude'):
            self.write(self.bin / name, f'#!/bin/sh\ncat >>{self.root}/prompts\n'
                                        'echo \'{"vote":"A","must_ask":"none","reason":"好"}\'\n')
            (self.bin / name).chmod(0o755)
        for _ in range(4):
            git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'work (#1)')
            head = self.ready_merge()
            self.assertIn('advisor-resolved A', self.translated((
                'ask', '--client', 'claude', '--category', 'other', '--subject', 'none', '--action',
                f'merge dev {head}', '--confirm-option', 'A')))
        self.assertNotIn(OPTION, (self.root / 'prompts').read_text())
        self.write(self.global_file, ASKS)
        self.assertNotIn(OPTION, self.question()[1])

    def test_a_card_may_not_write_the_option_itself(self):
        self.CARD = self.CARD.replace('- B.', f'- B. 同意，{OPTION}\n- C.')
        self.assertIn('adds the option', self.cli('ask', '--client', 'claude', '--category', 'other', '--subject', 'none',
                                                  '--action', 'merge dev HEAD', '--confirm-option', 'A', stdin=self.CARD, fail=True))

    # 7: only the kinds the card showed.
    def test_a_new_kind_of_reason_still_asks_and_a_second_yes_adds_it(self):
        key, _ = self.granted()
        verdict = self.verdict(reviewer=None)
        self.assertEqual((verdict['verdict'], set(verdict['reason_kinds'])), ('fix', {'missing-record'}))
        key, card = self.question(reviewer=None)
        self.assertIn('審查或驗收紀錄不齊', card)
        self.answer(key, 'C')
        self.do(key)
        entry, = self.entries()
        self.assertEqual((entry['source'], 'missing-record' in entry['kinds'], 'allow-false' in entry['kinds']),
                         (key, True, True))
        verdict = self.verdict(reviewer=None)
        self.assertEqual(verdict['verdict'], 'allow', verdict)
        self.assertIn('independent final review', verdict['notes'][0])

    def test_a_permission_reason_the_card_did_not_show_still_asks(self):
        self.write(self.global_file, '[actions.merge]\nallow = true\nbranches = ["dev"]\n')
        key, _ = self.question(reviewer=None)
        self.answer(key, 'A 不要再問')
        self.do(key)
        self.assertEqual(self.entries()[0]['kinds'], ['missing-record'])
        self.assertEqual(self.verdict(reviewer=None)['verdict'], 'allow')
        for name, layer, changes, kind in (('narrowed', 'project', dict(branches=['main']), 'branch-list'),
                                           ('global ask', 'global', dict(allow=False), 'allow-false'),
                                           ('unset', 'global', dict(allow=None), 'unset')):
            with self.subTest(name):
                files = {path: path.read_text() for path in (self.project_file, self.global_file)}
                self.project(**changes) if layer == 'project' else self.board(**changes)
                verdict = self.verdict(reviewer=None)
                self.assertEqual((verdict['verdict'], set(verdict['reason_kinds'])), ('ask', {kind}), verdict)
                self.do(None, fail=True)
                for path, text in files.items():
                    path.write_text(text)

    def test_a_global_ask_the_card_did_not_show_still_asks(self):
        self.global_file.unlink()
        self.write(self.project_file, '[actions.merge]\nallow = false\nbranches = ["dev"]\n')
        self.granted()  # over the project's own ask; the global layer said nothing
        self.project(allow=None)
        self.assertEqual(self.verdict()['reason_kinds'], ['unset'])
        self.write(self.global_file, ASKS)
        self.assertEqual(self.verdict()['reason_kinds'], ['allow-false'])

    def test_asking_again_in_the_project_ends_a_grant_written_over_an_earlier_ask(self):
        ask = '[actions.merge]\nallow = false\nbranches = ["dev"]\n'
        self.write(self.project_file, ask)

        def by_grant():
            path = self.decisions / 'P1.md'
            path.write_text('# P1 q\n\n- status: answered\n- version: r1\n- options: A 要問 / B 不要改\n- yes-option: A 要問\n\n'
                            '## 核准範圍\n\n- grant: project merge allow=false\n\n'
                            '## 答覆（r1，面板，2026-10-25T00:00:00+00:00）\n\n- 答覆：A\n- 來源：面板，x\n')
            result = self.run_tool('grant', '--layer', 'project', '--action', 'merge', '--allow', 'false', '--source', 'P1')
            self.assertEqual(result.returncode, 0, result.stderr)
        for name, again in dict(toggled=lambda: (self.project(allow=True), self.project(allow=False)),
                                told=lambda: self.project(allow=False), grant=by_grant).items():
            with self.subTest(name):
                key, _ = self.question()
                self.answer(key, 'A 不要再問')
                self.do(key)
                self.assertEqual(self.verdict()['verdict'], 'allow')
                again()
                self.assertEqual(self.verdict()['verdict'], 'ask')
                self.assertIn('closed_at', self.entries()[0])
                self.write(self.project_file, ask)

    def test_asking_again_between_the_answer_and_the_action_keeps_it_from_being_written(self):
        self.write(self.project_file, '[actions.merge]\nallow = false\nbranches = ["dev"]\n')
        key, _ = self.question()
        self.answer(key, 'A 不要再問')
        import time
        time.sleep(1.1)  # whole seconds
        self.project(allow=True)
        self.project(allow=False)
        self.assertIn('not shown', self.do(key, fail=True))
        self.assertEqual(self.entries(), [])

    def test_a_yes_option_worded_as_the_phrase_is_a_plain_yes_when_picked(self):
        key, _ = self.question(card=self.CARD.replace('- A. 合併', '- A. 不要再問'))
        self.answer(key, 'A. 不要再問')
        self.do(key)
        self.assertEqual(self.entries(), [])

    def test_a_merge_of_held_work_is_asked(self):
        self.granted()
        git(self.repo, 'checkout', '-q', '-b', 'feature')
        held = self.commit('held work (#1)')
        git(self.repo, 'branch', '-f', 'dev', 'HEAD^')
        self.head = self.ready_merge()
        self.assertEqual(self.check('merge', '--branch', 'dev', '--commit', held)['verdict'], 'allow')
        self.write(self.repo / '.lat/preauth-holds.json', json.dumps(dict(holds=[dict(
            commit=held, decision='D1', by='orch', at='2026-12-24T00:00:00+00:00', released=None)])))
        self.assertEqual(self.check('merge', '--branch', 'dev', '--commit', held)['verdict'], 'ask')

    def test_failures_and_held_work_still_stop_a_granted_action(self):
        self.granted()
        for name, ready in dict(
                tests=dict(passed=False), no_tests=dict(passed=None),
                qa=dict(mutate=lambda doc: doc['items'][1].update(qa_counts={'pass': 1, 'fail': 1, 'unproven': 0})),
                finding=dict(problem=True)).items():
            with self.subTest(name):
                self.no_gate_records()
                self.assertNotEqual(self.verdict(**ready)['verdict'], 'allow')
                self.do(None, fail=True)

    def test_a_project_told_to_ask_later_asks_again(self):
        self.granted()
        self.write(self.project_file, self.project_file.read_text().replace(
            '[actions.merge]\n', '[actions.merge]\nallow = false\n'))
        self.assertEqual(self.verdict()['verdict'], 'ask')
        self.assertIn('not in effect', self.run_tool('show').stdout)

    def test_it_outranks_a_project_ask_the_card_showed(self):
        self.write(self.project_file, '# mine\n[actions.merge]\nallow = false\nbranches = ["x"]\nsource = "P-1"\n')
        _, card = self.granted()
        self.assertIn('優先於專案與全域設定的「要問」', card)
        self.assertEqual(self.entries()[0]['kinds'], ['allow-false', 'branch-list'])
        self.assertEqual(self.verdict()['verdict'], 'allow')
        self.assertTrue(self.project_file.read_text().startswith(
            '# mine\n[actions.merge]\nallow = false\nbranches = ["x"]\nsource = "P-1"\n'))

    # 8: closing it.
    def test_closing_it_asks_again_and_restarts_the_count(self):
        key, _ = self.granted()
        self.close('dev')
        self.assertIn('closed', self.run_tool('show').stdout)
        self.assertEqual(self.verdict()['verdict'], 'ask')
        # The old answer does not write it again.
        self.run_tool('do', '--action', 'merge', '--branch', 'dev', '--commit', self.head, '--question', key, '--', 'true')
        self.assertIn('closed_at', self.entries()[0])
        import time
        time.sleep(1.1)  # closing and answers are kept in whole seconds
        self.yes(3)
        key, card = self.question()
        self.assertIn(OPTION, card)
        self.answer(key, 'C')
        self.do(key)
        self.assertEqual(self.verdict()['verdict'], 'allow')
        self.assertEqual(len(self.entries()), 1)

    def test_the_same_answer_run_again_after_closing_writes_nothing(self):
        self.yes(3)
        key, _ = self.question()
        self.answer(key, 'C')
        self.do(key)
        self.close('dev')
        self.assertIn('no new standing yes', self.do(key))
        self.assertIn('closed_at', self.entries()[0])

    def test_closing_one_leaves_the_others(self):
        self.granted()
        text = self.project_file.read_text()
        other = 'branch = "main", kinds = ["unset"], source = "D9", at = "2026-01-01T00:00:00+00:00"'
        self.write(self.project_file, text.replace('always = [', 'always = [{' + other + '}, '))
        self.close('dev')
        self.assertEqual([(e['branch'], 'closed_at' in e) for e in self.entries()], [('main', False), ('dev', True)])

    # The write comes first.
    def test_a_failed_action_keeps_it_and_a_failed_write_stops_the_action(self):
        self.yes(3)
        key, _ = self.question()
        self.answer(key, 'C')
        self.do(key, command='raise SystemExit(3)', fail=True)
        self.assertEqual(len(self.entries()), 1)
        self.write(self.project_file, '[actions]\nmerge = {allow = false}\n')
        key, _ = self.question()
        self.answer(key, 'A 不要再問')
        self.do(key, fail=True)
        self.assertEqual(self.ran(), 0)

    def test_a_no_after_the_answer_keeps_it_from_being_written(self):
        key, _ = self.question()
        head = self.head
        self.answer(key, 'A 不要再問')
        later, _ = self.question()
        self.later = self.head
        self.answer(later, 'B')
        git(self.repo, 'reset', '-q', '--hard', head)
        self.head = self.ready_merge()
        self.write(self.decisions / f'{later}.md', (self.decisions / f'{later}.md').read_text().replace(
            self.later, git(self.repo, 'commit-tree', '-m', 'unrelated', git(
                self.repo, 'hash-object', '-t', 'tree', '-w', '/dev/null'))))
        self.assertIn('covers only this time', self.do(key))
        self.assertEqual(self.entries(), [])

    def test_answers_older_than_thirty_days_do_not_count(self):
        self.yes(3)
        path = self.decisions / 'D1.md'
        text = path.read_text()
        path.write_text(re.sub(r'(## 答覆（r1，聊天，)[^）]+', r'\g<1>2026-01-01T00:00:00+00:00', text))
        self.assertNotIn(OPTION, self.question()[1])

    def test_the_settings_refuse_an_entry_that_would_cover_more(self):
        entry = dict(branch='dev', kinds=['unset'], source='D1', at='2026-01-01T00:00:00+00:00')
        import lat_preauth
        for change in (dict(kinds=['condition']), dict(kinds=['*']), dict(kinds=['recorded-failure']), dict(at='x'),
                       dict(target='t'), dict(extra='1')):
            text = f'[actions.merge]\nalways = {lat_preauth.toml_value([{**entry, **change}])}\n'
            self.write(self.project_file, text)
            with self.subTest(change):
                self.assertEqual(self.check('merge', '--branch', 'dev')['reason_kinds'], ['error'])
        good = f'always = {lat_preauth.toml_value([entry])}\n'
        for path, text in ((self.global_file, '[actions.merge]\n' + good),
                           (self.project_file, '[actions.install-host]\n' + good)):
            self.project_file.unlink(missing_ok=True)
            self.global_file.unlink(missing_ok=True)
            self.write(path, text)
            self.assertEqual(self.check('merge', '--branch', 'dev')['reason_kinds'], ['error'])

    # F1 of #1070: a merge without records shows the failures a ledger holds.
    def hidden(self, change):
        def mutate(doc):  # no row covers this commit, so the readiness check alone names only the missing row
            doc['items'] = [dict(row, evidence={'commit': ['0' * 40]}) for row in doc['items']]
            change(doc)
        return mutate

    def test_a_merge_without_records_lists_recorded_failures_and_offers_nothing(self):
        self.write(self.global_file, '[actions.merge]\nallow = true\nbranches = ["dev"]\n')
        cases = {'QA of #1 ended with FAIL': lambda doc: doc['items'][1].update(qa_counts={'pass': 1, 'fail': 1, 'unproven': 0}),
                 '(甲) is unresolved': lambda doc: doc.update(problems=[dict(id=1, row=2, level='甲', resolution=None)]),
                 '(乙) is unresolved': lambda doc: doc.update(problems=[dict(id=1, row=2, level='乙', resolution=None)])}
        self.yes(3, reviewer=None)
        for words, change in cases.items():
            with self.subTest(words):
                before = self.ran()
                key, card = self.question(mutate=self.hidden(change))
                self.assertIn(words, card)
                self.assertNotIn(OPTION, card)
                self.answer(key, 'A 不要再問')
                self.do(key)  # listed, so the user's yes runs it, once
                self.assertEqual((self.ran(), self.entries()), (before + 1, []))

    def test_a_yes_to_a_card_that_did_not_list_the_failure_runs_nothing(self):
        self.write(self.global_file, '[actions.merge]\nallow = true\nbranches = ["dev"]\n')
        key, card = self.question(mutate=self.hidden(lambda doc: None))
        self.assertNotIn('FAIL', card)
        self.answer(key, 'A')
        self.ready_merge(mutate=self.hidden(
            lambda doc: doc['items'][1].update(qa_counts={'pass': 1, 'fail': 1, 'unproven': 0})))
        self.assertIn('ended with FAIL', self.do(key, fail=True))
        self.assertEqual(self.ran(), 0)


class Shipping(ReleaseCases):
    """Pushes and deploys: `main` with and without a release flow, held and ticketless commits, targets."""
    run_cli, cli, answer = RoutingCases.run_cli, RoutingCases.cli, RoutingCases.answer
    translated, CARD = RoutingCases.translated, Always.CARD
    entries = Always.entries

    def setUp(self):
        super().setUp()
        self.write(self.global_file, 'version = 1\nintegration_branch = "dev"\n[actions.push]\nallow = false\n')

    def no_release_flow(self):
        flow = {key: value for key, value in FLOW.items() if key != 'release_flow'}
        (self.repo / '.suite-gate.json').write_text(json.dumps(flow))
        self.commit('no release flow (#1)', 'flow.txt')
        git(self.repo, 'push', '-q', 'origin', 'dev:main', 'dev')

    def question(self, action, head):
        out = self.translated(('ask', '--client', 'claude', '--category', 'other', '--subject', 'publish', '--action',
                               f'{action} {head}', '--confirm-option', 'A'))
        key = re.search(r'DECIDE: (D\d+)', out)[1]
        return key, (self.decisions / f'{key}.md').read_text()

    def fourth(self, action, message='work (#1)'):
        for number in range(3):
            key, text = self.question(action, self.commit(f'{message} {number}'))
            self.assertNotIn(f'- C. 同意，{OPTION}', text.replace('\\n', '\n'))
            self.answer(key, 'A')
        self.head = self.commit(f'{message} last')
        key, text = self.question(action, self.head)
        return key, text

    def run_do(self, action, key, *extra):
        return self.run_tool('do', '--action', action, *extra, '--commit', self.head, *(
            ('--question', key) if key else ()), '--', 'true')

    def test_a_push_to_main_with_a_release_flow_is_asked_every_time(self):
        self.ready_merge(passed=None)
        self.preview('dev')
        for spelled in ('main', 'HEAD:main'):
            with self.subTest(spelled):
                for number in range(4):
                    self.head = self.commit(f'{spelled} {number} (#1)')
                    self.preview(self.head)
                    key, text = self.question(f'push {spelled}', self.head)
                    self.assertNotIn(OPTION, text)
                    self.assertIn('- always-never: 有發布流程', text)
                    self.answer(key, 'A 不要再問' if number == 3 else 'A')
        result = self.run_do('push', key, '--branch', 'main')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('covers only this time', result.stdout)
        self.assertEqual(self.entries('push'), [])

    def test_a_push_without_a_release_flow_is_offered_until_the_project_gains_one(self):
        self.no_release_flow()
        self.ready_merge(passed=None)
        key, text = self.fourth('push main', 'work without a ticket')
        self.assertIn('提交沒有本專案的票號', text)
        self.answer(key, 'C')
        result = self.run_do('push', key, '--branch', 'main')
        self.assertEqual(result.returncode, 0, result.stderr)
        verdict = self.push_check('main', self.commit('more without a ticket'))
        self.assertEqual(verdict['verdict'], 'allow', verdict)
        self.assertIn('(no ticket)', ' '.join(verdict['notes']))
        held = git(self.repo, 'rev-parse', 'HEAD')
        holds = self.repo / '.lat/preauth-holds.json'
        self.write(holds, json.dumps(dict(holds=[dict(commit=held, decision='D1', by='orch',
                                                      at='2026-12-24T00:00:00+00:00', released=None)])))
        self.assertEqual(self.push_check('main', held)['verdict'], 'ask')
        holds.unlink()
        (self.repo / '.suite-gate.json').write_text(json.dumps(FLOW))
        head = self.commit('flow (#1)')
        self.preview(head)
        verdict = self.push_check('main', head)
        self.assertEqual((verdict['verdict'], set(verdict['reason_kinds'])), ('ask', {'release'}))

    def deployed(self, action, target, commit):
        path = self.repo / '.lat/deploy-history.jsonl'
        self.write(path, (path.read_text() if path.exists() else '') + json.dumps(dict(
            action=action, target=target, commit=commit, result='succeeded')) + '\n')

    def hidden(self, change):
        """Ticket #2 has the failure; its commit is not the last one shipped."""
        def mutate(doc):
            doc['items'].append(dict(doc['items'][1], id=3, ticket='#2', evidence={'commit': ['0' * 40]}))
            change(doc)
        self.ready_merge(passed=None, mutate=mutate)

    HIDDEN = {'乙': lambda doc: doc.update(problems=[dict(id=1, row=3, level='乙', resolution=None)]),
              '甲': lambda doc: doc.update(problems=[dict(id=1, row=3, level='甲', resolution=None)]),
              'FAIL': lambda doc: doc['items'][2].update(qa_counts={'pass': 1, 'fail': 1, 'unproven': 0})}

    def test_a_push_reads_failures_of_commits_another_remote_branch_already_has(self):
        self.no_release_flow()
        self.ready_merge(passed=None)
        key, text = self.fourth('push dev2')
        self.assertIn(OPTION, text)
        self.answer(key, 'C')
        self.assertEqual(self.run_do('push', key, '--branch', 'dev2').returncode, 0)
        self.commit('flawed (#2)')
        head = self.commit('later (#1)')
        git(self.repo, 'push', '-q', 'origin', 'dev')  # on origin/dev, not yet on origin/dev2
        self.assertEqual(self.push_check('dev2', head)['verdict'], 'allow')
        for name, change in self.HIDDEN.items():
            with self.subTest(name):
                self.hidden(change)
                verdict = self.push_check('dev2', head)
                self.assertEqual((verdict['verdict'], set(verdict['reason_kinds'])),
                                 ('ask', {'recorded-failure', 'allow-false', 'unset'}))
        self.ready_merge(passed=None)
        self.write(self.repo / '.lat/preauth-holds.json', json.dumps(dict(holds=[dict(
            commit=head, decision='D1', by='orch', at='2026-12-24T00:00:00+00:00', released=None)])))
        self.assertIn('held commits', ' '.join(self.push_check('dev2', head)['reasons']))

    def test_a_first_deploy_is_never_offered_and_a_later_one_reads_every_commit(self):
        self.no_release_flow()
        self.ready_merge(passed=None)
        self.write(self.project_file, '[actions.deploy-prod]\nallow = false\ntarget = "one"\n')
        base = git(self.repo, 'rev-parse', 'HEAD')
        self.commit('flawed (#2)')
        self.head = self.commit('later (#1)')
        key, text = self.question('deploy-prod', self.head)
        self.assertIn('- always-never:', text)
        self.answer(key, 'A 不要再問')
        result = self.run_do('deploy-prod', key)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.entries('deploy-prod'), [])
        (self.repo / '.lat/deploy-history.jsonl').unlink()
        self.deployed('deploy-prod', 'one', base)
        self.assertIn('- always-scope:', self.question('deploy-prod', self.head)[1])
        for name, change in self.HIDDEN.items():
            with self.subTest(name):
                self.hidden(change)
                self.assertIn('- always-never:', self.question('deploy-prod', self.head)[1])

    def test_an_open_entry_never_makes_a_check_stricter_than_none(self):
        self.no_release_flow()
        self.ready_merge(passed=None)
        base = git(self.repo, 'rev-parse', 'HEAD')
        entry = 'always = [{%s, kinds = ["allow-false"], source = "D9", at = "2026-12-24T00:00:00+00:00", over = ["project"]}]\n'
        self.commit('flawed (#2)')
        self.head = self.commit('later (#1)')

        def same(action, table, place, *args):
            found = []
            for extra in ('', entry % place):
                self.write(self.project_file, f'[actions.{action}]\n{table}\n{extra}')
                verdict = self.check(action, *args, '--commit', self.head)
                found.append((verdict['verdict'], verdict['reasons'], verdict['reason_kinds'], verdict['basis']))
            self.assertEqual(found[0], found[1])
            return found[0][0]
        push = ('push', 'allow = true\nbranches = ["dev2"]', 'branch = "dev2"', '--branch', 'dev2')
        self.hidden(self.HIDDEN['乙'])
        self.assertEqual(same(*push), 'allow')  # allowed anyway: no extra checks
        self.ready_merge(passed=None)
        newer = self.commit('newer (#1)')
        git(self.repo, 'reset', '-q', '--hard', self.head)
        history = self.repo / '.lat/deploy-history.jsonl'
        for name, record in (('first', None), ('failed', dict(commit=base, result='failed')),
                             ('rollback', dict(commit=newer, result='succeeded'))):
            history.unlink(missing_ok=True)
            if record:
                self.write(history, json.dumps(dict(action='deploy-prod', target='one', **record)) + '\n')
            for allow, expected in (('true', None), ('false', 'ask')):
                with self.subTest(name, allow=allow):
                    verdict = same('deploy-prod', f'allow = {allow}\ntarget = "one"', 'target = "one"')
                    self.assertEqual(verdict, expected or verdict)

    def test_a_deploy_counts_and_is_covered_by_target(self):
        self.no_release_flow()
        self.ready_merge(passed=None)
        for target in ('one', 'two'):
            self.deployed('deploy-prod', target, git(self.repo, 'rev-parse', 'HEAD'))
        project = '[actions.deploy-prod]\nallow = false\ntarget = "{}"\n'
        self.write(self.project_file, project.format('one'))
        key, text = self.fourth('deploy-prod')
        self.assertIn('部署正式站 one', text)
        self.write(self.project_file, project.format('two'))
        self.assertNotIn(OPTION, self.question('deploy-prod', self.head)[1])
        self.answer(key, 'C')
        moved = self.run_do('deploy-prod', key)
        self.assertEqual(self.entries('deploy-prod'), [], moved)
        self.write(self.project_file, project.format('one'))
        result = self.run_do('deploy-prod', key)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.entries('deploy-prod')[0]['target'], 'one')
        self.assertEqual(self.check('deploy-prod')['verdict'], 'allow')
        self.write(self.project_file, self.project_file.read_text().replace('target = "one"\n', 'target = "two"\n', 1))
        self.assertEqual(self.check('deploy-prod')['verdict'], 'ask')


# The base classes' own cases run in their modules.
del RoutingCases, ReleaseCases

if __name__ == '__main__':
    unittest.main()
