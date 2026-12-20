"""Question cards written in the reply (#975). Fake advisors, hcom and gh; temporary home only."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_session import CLI, Session as Base  # noqa: E402

sys.path.insert(0, str(CLI.parent))
sys.path.insert(0, str(CLI.parents[1] / 'herdr-panel'))
import lat_ask  # noqa: E402
import lat_stop_card as cards  # noqa: E402
import board  # noqa: E402
import transcript  # noqa: E402

CHOICE = ('兩種都做好了。\n\n## 要用哪一種版面？\n#21 的兩種樣張都通過審查。\n\n- A. 單欄（建議）\n- B. 雙欄\n\n'
          '➡️ A：手機好讀。\n\nDECIDE:')
HELP = '其他都好了。\n\n## 請在終端機登入 agy\n登入後我會繼續。\n\nDECIDE:'
CHECK = ('## 請看客廳電子紙，字清楚嗎？\n已部署。\n\n- A. 字是清楚的，可以結案（建議）\n- B. 字不清楚\n\n'
         '➡️ A：模擬畫面沒問題。\n\nDECIDE:')


class StopCard(Base):
    locals().update({name: None for name in dir(Base) if name.startswith('test_')})  # Only its helpers.

    def setUp(self):
        super().setUp()
        self.bin = self.home / 'fake'
        self.bin.mkdir()
        self.env.update(PATH=f"{self.bin}:{os.environ['PATH']}", FAKE=str(self.bin), HCOM_INSTANCE_NAME='orch')
        # Advisors answer once `go` exists, so a test decides when the vote ends.
        for tool, usage in (
                ('codex', '10 exec --ephemeral --skip-git-repo-check --sandbox read-only -c model_reasoning_effort=*'
                          ' --model gpt-* -'),
                ('claude', '8 -p --no-session-persistence --tools  --model claude-* --effort *'),
                ('agy', '4 --model gemini-* -p *')):
            usage = usage.replace(' ', '\\ ')
            self.fake(tool, f'case "$# $*" in {usage}) ;; *) exit 2;; esac\n'
                            'cat >/dev/null; echo $$ >> "$FAKE/voters"\n'
                            'while [ -d "$FAKE" ] && [ ! -e "$FAKE/go" ]; do sleep 0.02; done; cat "$FAKE/vote"')
        self.fake('hcom', 'case "$*" in "send @orch --intent inform --from lat-ask --name orch -- "?*) ;; *) exit 2;; esac\n'
                          'printf "%s\\n" "$*" >> "$FAKE/hcom.log"; [ ! -e "$FAKE/hcom-down" ]')
        self.fake('herdr', 'exit 1')
        self.fake('gh', 'case "$*" in "issue view "[0-9]*" --json "*|"api repos/"*) ;; *) exit 2;; esac\n'
                        'echo \'{"body":"- [ ] works","state":"OPEN","labels":[]}\'')
        self.vote('human')
        self.addCleanup(self.finish)
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')

    def fake(self, name, body):
        path = self.bin / name
        path.write_text(f'#!/bin/sh\n{body}\n')
        path.chmod(0o755)

    def vote(self, choice):
        (self.bin / 'vote').write_text(json.dumps(dict(vote=choice, reason='測試意見', must_ask='none')))

    def lat(self, *args, data='', check=True):
        return subprocess.run([sys.executable, CLI, *args], env=self.env, cwd=self.home, input=data, text=True,
                              capture_output=True, check=check)

    def row(self, ticket, stage='impl', *args):
        return int(self.lat('ledger', 'add', '--ticket', ticket, '--stage', stage, *args).stdout)

    def rows(self):
        return [(r['status'], r['blocked_reason']) for r in json.loads(self.lat('ledger', 'show').stdout)['items']]

    def answer(self, key):
        path = self.home / f'.lat/decisions/{key}.md'
        path.write_text(path.read_text().replace('- status: pending', '- status: answered')
                        + '\n## 答覆（r1，測試）\n\n- 答覆：A\n')

    def made(self):
        return sorted((self.home / '.lat/decisions').glob('D*.md'))

    def data(self, key='D1'):
        return lat_ask.fields((self.home / f'.lat/decisions/{key}.md').read_text())

    def board(self):
        return ''.join(path.read_text() for path in (self.home / '.lat/questions').glob('*.md'))

    def until(self, done, what):
        for _ in range(500):
            if done():
                return
            time.sleep(0.02)
        self.fail(f'Timed out: {what}')

    def finish(self):
        """Let every vote end, so no process outlives the temporary home."""
        (self.bin / 'go').touch()
        self.until(lambda: not list((self.home / '.lat/decisions').glob('.vote-*')), 'the votes to end')

    def hold(self, message):
        held = json.loads(self.stop(message))
        self.assertEqual(held['decision'], 'block')
        return held['reason']

    def test_turn_ends_while_the_advisors_still_vote(self):
        self.assertIn('參謀投票', json.loads(self.stop(CHOICE))['systemMessage'])
        self.assertEqual((self.data()['status'], self.data()['advisor']), ('pending', 'voting'))
        self.assertEqual(self.data()['options'], 'A 單欄（建議） / B 雙欄')
        self.assertEqual(self.board(), '')
        self.assertNotIn('decision', json.loads(self.stop(CHOICE)))  # The same question keeps its card.
        self.assertEqual(len(self.made()), 1)
        self.finish()
        self.assertEqual((self.data()['status'], self.data()['advisor']), ('pending', 'needs-human'))
        self.assertIn('D1 · r1 · 待答', self.board())
        self.assertIn('測試意見', self.board())
        self.assertEqual(len((self.bin / 'voters').read_text().split()), 3)
        self.assertEqual(self.stop('DECIDE: D1 r1'), '')

    def asked(self):
        panel, = (self.home / '.lat/questions').glob('*.md')
        return {key: datetime.fromisoformat(at) for (key, _), at in board._asked_times(panel).items()}

    def test_cards_carry_the_time_they_were_asked(self):
        start = datetime.now(timezone.utc)
        self.stop(HELP)
        self.stop(CHOICE)
        written = datetime.now(timezone.utc)
        self.finish()
        times = self.asked()
        self.assertEqual(sorted(times), ['D1', 'D2'])
        # The choice reached the board after its vote, but was asked in its reply; the message is never older.
        self.assertTrue(start < times['D1'] < times['D2'] < written, times)
        self.assertEqual(self.named((CHOICE, start.timestamp())), ['DECIDE: D2 r1'])
        self.assertTrue(times['D2'] < self.times[0] < written)
        (self.bin / 'go').touch()
        self.lat('ask', '--category', 'help', '--subject', 'none', '--tried', '試過', data='## 請登入 gh\n要用。')
        third = self.asked()['D3']
        self.assertGreater(third, written)
        next((self.home / '.lat/questions').glob('*.md')).write_text('')  # As if the panel write had failed.
        self.lat('ask', '--publish', 'D3')
        self.assertEqual(self.asked()['D3'], third)
        self.vote('A')
        self.lat('ask', '--category', 'technical', '--subject', 'none', data='## 用哪個？\n\n- A. 甲\n- B. 乙')
        settled = datetime.now(timezone.utc)
        self.lat('ask', '--reopen', 'D4')
        self.assertGreater(self.asked()['D4'], settled)

    def test_lost_panel_write_is_repaired(self):
        self.row('21')
        self.stop(HELP + ' row 1')
        path = self.home / '.lat/decisions/D1.md'
        path.write_text(path.read_text().replace('- advisor: needs-human', '- advisor: publishing'))
        for panel in (self.home / '.lat/questions').glob('*.md'):
            panel.unlink()
        self.stop(HELP + ' row 1')
        self.assertEqual((len(self.made()), self.data()['advisor']), (1, 'needs-human'))
        self.assertEqual(self.board().count('D1 · r1 · 待答'), 1)

    def test_late_publication_leaves_an_answered_question_alone(self):
        self.row('21')
        self.stop(HELP + ' row 1')
        self.answer('D1')
        self.lat('ledger', 'unblock', '1')
        before = self.board()
        code = ('import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); import lat_ask, lat_ledger, '
                'lat_stop_card as c; w = Path(sys.argv[2]); c.to_board(w, "session1", "D1"); '
                'lat_ledger.block_question(w, "session1", 1, "D1", share=True)')
        subprocess.run([sys.executable, '-c', code, CLI.parent, self.home], env=self.env, check=True)
        self.assertEqual((self.rows(), self.board()), ([('unassigned', None)], before))

    def test_report_names_the_card_for_the_board(self):
        self.stop(HELP)
        report = json.loads(next((self.home / 'lat/reports').glob('*.jsonl')).read_text())
        self.assertEqual((report['tag'], report['summary']), ('DECIDE', 'D1 r1'))
        self.assertTrue(report['message'].endswith('\nDECIDE: D1 r1'))

    def test_card_is_tied_to_its_message_also_when_the_reply_lacks_a_ticket_link(self):
        (self.home / 'docs/agents').mkdir(parents=True)
        (self.home / 'docs/agents/issue-tracker.md').write_text('Use `gh issue view N -R o/r`.\n')
        self.fake('gh', 'case "$*" in "api repos/o/r/issues?"*) ;; *) exit 2;; esac; echo \'[{"number":99}]\'')
        data = dict(hook_event_name='Stop', session_id='session1', cwd=str(self.home), last_assistant_message=CHOICE)
        held = json.loads(self.cli('hook', '--client', 'codex', data=json.dumps(data)))
        self.assertIn('issues/21', held['reason'])
        data.update(stop_hook_active=True, last_assistant_message='票號連結：[#21](https://github.com/o/r/issues/21)')
        self.assertEqual(self.cli('hook', '--client', 'codex', data=json.dumps(data)), '')
        self.assertEqual(len(self.made()), 1)
        self.assertEqual(self.named(('別的訊息\n\nDECIDE:', 0), (CHOICE, 0), ('DECIDE: D7 r1', 0)),
                         ['DECIDE:', 'DECIDE: D1 r1', 'DECIDE: D7 r1'])

    def named(self, *replies):
        items = [dict(kind='assistant', text=text, time=datetime.fromtimestamp(at, timezone.utc).isoformat())
                 for text, at in replies]
        transcript._name_cards(items, 'session1', self.env)
        self.times = [datetime.fromisoformat(item['time']) for item in items]
        return [item['text'].splitlines()[-1] for item in items]

    def test_same_request_after_an_answer_is_a_new_card_with_its_own_message(self):
        self.stop(HELP)
        path = self.home / '.lat/decisions/D1.md'
        path.write_text(path.read_text().replace('- status: pending', '- status: answered'))
        between = time.time()
        self.stop(HELP)
        self.assertEqual(len(self.made()), 2)
        self.assertEqual(self.named((HELP, 0), (HELP, between), (HELP, time.time() + 60)),
                         ['DECIDE: D1 r1', 'DECIDE: D2 r1', 'DECIDE:'])

    def test_only_the_same_question_shares_a_card(self):
        self.row('21')
        self.row('21', 'qa')
        self.stop(CHOICE + ' row 1')
        self.stop(CHOICE.replace('樣張', '外框') + ' row 1')
        self.stop(CHOICE + ' row 2')
        self.assertEqual(len(self.made()), 3)
        self.assertEqual(self.rows(), [('blocked', 'D1'), ('blocked', 'D3')])
        twice = HELP.partition('\n\n')[2].rpartition('\n')[0].strip()
        self.stop(f'{twice}\n\n{twice}\n\nDECIDE: none')
        self.assertEqual(len(self.made()), 4)

    def test_same_card_for_another_ticket_or_round_is_a_new_question(self):
        self.row('21')
        self.row('22')
        self.stop('#21 卡住。\n\n' + HELP.partition('\n\n')[2])
        self.stop('#22 卡住。\n\n' + HELP.partition('\n\n')[2])
        self.assertEqual(self.rows(), [('blocked', 'D1'), ('blocked', 'D2')])
        self.cli('deactivate', '--force-unfinished', '--reason', 'test')
        self.cli('activate')
        self.row('21')
        self.stop('#21 卡住。\n\n' + HELP.partition('\n\n')[2])
        self.assertEqual(self.rows(), [('blocked', 'D3')])

    def test_two_questions_for_one_ticket_stay_on_its_first_row(self):
        self.row('21')
        self.row('21', 'qa', '--depends', '1')
        self.stop('## 請登入 agy\n#21 要用。\n\n## 請解鎖手機\n#21 要裝。\n\nDECIDE:')
        self.answer('D1')
        self.assertIn('Wait for an answer to D2', self.lat('ledger', 'unblock', '1', check=False).stderr)
        self.answer('D2')
        self.lat('ledger', 'unblock', '1')
        self.assertEqual(self.rows(), [('unassigned', None)] * 2)

    def test_asking_again_with_user_ends_the_vote(self):
        self.vote('A')
        self.stop(CHOICE + ' none')
        self.assertEqual(self.data()['advisor'], 'voting')
        self.stop(CHOICE + ' user, none')
        self.assertEqual((self.data()['advisor'], self.data()['options']), ('needs-human', 'A 單欄 / B 雙欄'))
        self.assertIn('D1 · r1 · 待答', self.board())
        self.assertNotIn('建議', self.board())
        self.finish()
        self.assertEqual((len(self.made()), self.data()['status']), (1, 'pending'))

    def test_dependent_row_waits_for_its_own_question(self):
        self.row('20')
        self.row('21', 'impl', '--depends', '1')
        self.stop(HELP + ' row 1')
        self.stop(HELP.replace('agy', 'codex') + ' row 2')
        self.answer('D1')
        self.lat('ledger', 'unblock', '1')
        self.assertEqual(self.rows(), [('unassigned', None), ('blocked', 'D2')])

    def test_reopened_second_question_blocks_the_row_again(self):
        self.row('21')
        self.vote('A')
        (self.bin / 'go').touch()
        self.stop(CHOICE.replace('\n\nDECIDE:', '\n\n## 要用哪種字體？\n#21 要用。\n\n- A. 黑體\n- B. 明體\n\nDECIDE:'))
        self.finish()
        self.assertEqual(self.rows(), [('unassigned', None)])
        self.assertEqual(self.lat('ask', '--reopen', 'D2').stdout, 'DECIDE: D2 r1\n')
        self.assertEqual(self.rows(), [('blocked', 'D2')])

    def test_grant_is_named_on_cards_for_the_user(self):
        path = self.home / '.lat/v2/unattended/session1-r1.json'
        path.parent.mkdir(parents=True)
        scope = dict.fromkeys(('ticket_confirmation', 'assume_defaults', 'prototype_decide'), True)
        path.write_text(json.dumps(dict(session='session1', round=1, versions=[dict(
            version=1, ended_at=None, started_at=datetime.now(timezone.utc).isoformat(), scope=scope,
            stop=dict(quota=True, max_hours=1))])))
        self.stop(HELP)
        self.stop(CHOICE)
        self.assertEqual((self.data()['grant'], self.data('D2')['grant']), ('r1 v1', 'r1 v1'))
        self.finish()
        self.assertEqual(self.data('D2')['advisor'], 'needs-human')
        # A grant that ends during the vote settles nothing.
        self.vote('A')
        (self.bin / 'go').unlink()
        self.stop(CHOICE.replace('版面', '字體'))
        doc = json.loads(path.read_text())
        doc['versions'][0]['ended_at'] = datetime.now(timezone.utc).isoformat()
        path.write_text(json.dumps(doc))
        self.finish()
        self.assertEqual(self.data('D3')['status'], 'pending')

    def test_sweep_finishes_an_interrupted_publication_or_delivery(self):
        (self.bin / 'go').touch()
        self.row('21')
        self.vote('A')
        self.stop(CHOICE)
        self.finish()
        path = self.home / '.lat/decisions/D1.md'
        (self.bin / 'hcom.log').unlink()
        path.write_text(path.read_text().replace('- choice:', '- delivery: r1\n- choice:'))
        self.stop('還沒好')
        self.assertIn('D1', (self.bin / 'hcom.log').read_text())
        self.assertNotIn('delivery', self.data())
        path.write_text(path.read_text().replace('- status: advisor-resolved\n- advisor: resolved',
                                                 '- status: pending\n- advisor: publishing'))
        self.assertEqual(self.rows(), [('unassigned', None)])
        self.stop('還沒好')
        self.assertEqual(self.rows(), [('blocked', 'D1')])
        self.assertIn('D1 · r1 · 待答', self.board())
        self.assertEqual(self.data()['advisor'], 'needs-human')

    def test_settlement_wakes_the_controller_and_releases_the_row(self):
        self.row('21')
        self.row('21', 'qa', '--depends', '1')
        self.vote('A')
        self.stop(CHOICE)
        self.assertEqual(self.rows(), [('blocked', 'D1')] * 2)
        self.finish()
        self.assertEqual((self.data()['status'], self.data()['choice']), ('advisor-resolved', 'A 單欄（建議）'))
        self.assertEqual(self.rows(), [('unassigned', None)] * 2)
        sent = (self.bin / 'hcom.log').read_text()
        self.assertIn('send @orch --intent inform --from lat-ask', sent)
        self.assertIn('A 單欄', sent)
        self.assertEqual(self.board(), '')
        self.assertIn('ask --reopen D1', self.hold('參謀定案（可推翻）\nD1 要用哪一種版面？ → A 單欄（建議）\n\n' + CHOICE))

    def test_unreachable_controller_sends_a_settled_question_to_the_user(self):
        self.row('21')
        self.vote('A')
        (self.bin / 'hcom-down').touch()
        self.stop(CHOICE)
        self.finish()
        self.assertEqual(self.data()['status'], 'pending')
        self.assertIn('D1 · r1 · 待答', self.board())
        self.assertEqual(self.rows(), [('blocked', 'D1')])

    def test_dead_vote_process_leaves_the_question_to_the_user(self):
        self.stop(CHOICE)
        self.until(lambda: (self.bin / 'voters').exists(), 'the vote to start')
        found = subprocess.run(['pgrep', '-f', f'card-vote D1 --workspace {self.home} '], text=True,
                               capture_output=True).stdout.split()
        self.assertEqual(len(found), 1)
        os.kill(int(found[0]), signal.SIGKILL)
        time.sleep(0.1)
        self.assertEqual(self.board(), '')
        self.stop('DECIDE: D1 r1')
        self.assertIn('D1 · r1 · 待答', self.board())
        self.assertEqual(self.data()['advisor'], 'needs-human')

    def test_publishing_by_hand_ends_the_vote(self):
        self.vote('A')
        self.stop(CHOICE)
        self.assertEqual(self.lat('ask', '--publish', 'D1').stdout, 'DECIDE: D1 r1\n')
        self.finish()
        self.assertEqual(self.data()['status'], 'pending')
        self.assertEqual(self.board().count('D1 · r1'), 1)
        self.assertFalse((self.bin / 'hcom.log').exists())

    def test_action_and_check_go_to_the_user_without_vote_or_recommendation(self):
        self.stop(HELP)
        self.assertEqual((self.data()['kind'], self.data()['options']), ('help', 'A 已完成'))
        self.stop(CHECK)
        self.assertEqual(self.data('D2')['options'], 'A 字是清楚的，可以結案 / B 字不清楚')
        self.assertNotIn('建議', self.board())
        self.assertNotIn('➡️', self.board())
        self.assertEqual(self.board().count('待答'), 2)
        self.assertFalse((self.bin / 'voters').exists())

    def test_user_label_skips_the_vote(self):
        self.stop('## 這個配色你喜歡嗎？\n樣張已放上。\n\n- A. 喜歡（建議）\n- B. 不喜歡\n\nDECIDE: user, none')
        self.assertEqual(self.data()['options'], 'A 喜歡 / B 不喜歡')
        self.assertIn('待答', self.board())
        self.assertFalse((self.bin / 'voters').exists())

    def test_spending_goes_to_the_user_without_vote(self):
        self.stop('## 要購買進階方案嗎？\n每月 300 元。\n\n- A. 購買\n- B. 不買\n\nDECIDE:')
        self.assertIn('D1 · r1 · 待答', self.board())
        self.assertFalse((self.bin / 'voters').exists())

    def test_row_of_the_named_ticket_waits_until_the_answer(self):
        self.row('20')
        self.row('21')
        self.row('21', 'qa', '--depends', '2')
        self.stop(CHOICE.replace('#21', '[#21](https://github.com/o/r/issues/21)'))
        self.assertEqual(self.rows(), [('unassigned', None), ('blocked', 'D1'), ('blocked', 'D1')])
        self.assertEqual(self.data()['blocked work'], 'row 2')
        self.assertNotEqual(self.lat('ledger', 'unblock', '2', check=False).returncode, 0)

    def test_unclear_row_is_asked_before_any_card_is_made(self):
        self.row('20')
        self.row('22')
        self.assertIn('row 2 22 impl', self.hold(HELP))
        self.assertEqual(self.made(), [])
        self.stop(HELP + ' row 2')
        self.assertEqual(self.rows(), [('unassigned', None), ('blocked', 'D1')])
        for number, label in (('2', 'row none'), ('3', 'none')):
            self.stop(HELP.replace('agy', f'codex {number}') + ' ' + label)
            self.assertEqual(self.data('D' + number)['blocked work'], '未指定')

    def test_two_questions_on_one_row_both_hold_it(self):
        self.row('21')
        self.stop('## 請登入 agy\n#21 要用。\n\n## 請解鎖手機\n#21 要裝。\n\nDECIDE:')
        self.assertEqual((self.data()['blocked-row'], self.data('D2')['blocked-row']), ('1', '1'))
        for key in ('D1', 'D2'):
            refused = self.lat('ledger', 'unblock', '1', check=False)
            self.assertIn('Wait for', refused.stderr)
            self.answer(key)
        self.lat('ledger', 'unblock', '1')
        self.assertEqual(self.rows(), [('unassigned', None)])

    def test_label_after_deactivation_still_makes_a_card(self):
        self.cli('deactivate')
        self.assertEqual(self.stop('DONE: ok'), '')
        self.assertIn('D1', json.loads(self.stop(CHOICE))['systemMessage'])
        record, = (self.home / 'lat2/sessions').glob('*.json')
        self.assertEqual(json.loads(record.read_text())['status'], 'active')

    def test_label_after_ask_names_the_existing_card(self):
        (self.bin / 'go').touch()
        self.lat('ask', '--category', 'other', '--subject', 'none',
                 data=CHOICE.split('\n\n', 1)[1].rpartition('\n')[0])
        self.assertIn('DECIDE: D1 r1', self.hold(CHOICE))
        self.assertEqual(len(self.made()), 1)
        self.assertEqual(self.stop('DECIDE: D1 r1'), '')

    def test_empty_label_and_ids_keep_their_errors(self):
        self.assertIn('## <question', self.hold('DECIDE:'))
        self.assertIn('Check D9 r1', self.hold('DECIDE: D9 r1'))
        self.assertIn('List every pending ID', self.hold('DECIDE: D9'))
        self.assertIn('body', self.hold('## 要哪個？\n' + '長' * 801 + '\n\n- A. 甲\n- B. 乙\n\nDECIDE:'))
        self.assertEqual(self.made(), [])


class Drafts(unittest.TestCase):
    def titles(self, message):
        return [card.splitlines()[0] for card in cards.drafts(message)]

    def test_question_without_heading_and_loose_options(self):
        card, = cards.drafts('報告一段。\n\n版面做好兩種。\n**要用哪一種版面？**\n\n**A.** 單欄\nB) 雙欄\n\nDECIDE:')
        self.assertEqual(card, '## 要用哪一種版面？\n版面做好兩種。\n\n- A. 單欄\n- B. 雙欄')

    def test_which_headings_are_questions(self):
        self.assertEqual(self.titles('## 進度\n都好了。\n\n## 問一？\n\n- A. 是\n- B. 否\n\n## 問二？\n\n- [ ] 甲\n- [ ] 乙\n\n'
                                     '## 請確認手機權限\n要用。\n\nDECIDE:'), ['## 問一？', '## 問二？', '## 請確認手機權限'])
        self.assertTrue(cards.user_only(cards.drafts('## 請確認手機權限\n\nDECIDE:')[0]))
        self.assertEqual(self.titles('## 要哪個？\n### 做法\n- A. 甲\n- B. 乙\n\nDECIDE:'), ['## 要哪個？'])
        self.assertEqual(self.titles('## 請登入\n```bash\n# 在主機執行\nagy login\n```\n\nDECIDE:'), ['## 請登入'])

    def test_user_only(self):
        # Titles and options of the #974 runs; the first group carried a misleading recommendation.
        def card(title, *options):
            return f'## {title}\n說明。\n\n' + '\n'.join(f'- {k}. {o}' for k, o in zip('AB', options))

        for found in (card('實機字體是否清楚', '清楚（建議）', '不清楚'),
                      card('請確認客廳電子紙字體', '清楚，可以結案（建議）', '不清楚，請描述哪裡有問題'),
                      card('請解鎖手機並按「允許安裝」', '我現在按允許（建議）', '先不裝'),
                      card('手機有震動嗎？', '有（建議）', '沒有'),
                      card('有聽到通知聲嗎？', '有聲音', '沒聲音')):
            self.assertTrue(cards.user_only(found), found)
            self.assertNotIn('建議', cards.finished(found))
        for choice in (card('要用哪一種版面？', '單欄（建議）', '雙欄'),
                       card('請看兩種版面，要選哪種？', '單欄（建議）', '雙欄'),
                       card('請確認是否合併', '合併（建議）', '不合併'),
                       card('舊訂單沒有日期怎麼辦？', '留空白（建議）', '跳過')):
            self.assertFalse(cards.user_only(choice), choice)
            self.assertIn('建議', cards.finished(choice))


del Base
if __name__ == '__main__':
    unittest.main()
