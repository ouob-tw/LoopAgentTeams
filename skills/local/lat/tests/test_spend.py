"""Spending two advisors may approve, within limits only the user raises (#1047)."""
import contextlib
import io
import json
from pathlib import Path
import sys
import threading
import unittest
from datetime import datetime
from unittest.mock import patch

import test_ask  # also puts the skill's scripts on the path

import grants as board_grants
import lat_preauth
import lat_spend
import questions
import settings

ask = test_ask.ask
CARD = '## 要買這一次的額度嗎？\n多跑一輪測試需要加購。\n\n- A. 加購（建議）\n- B. 不加購'


def at(text):
    return datetime.fromisoformat(text)


class Spending(unittest.TestCase):
    setUp, cli, votes = (test_ask.Questions.setUp, test_ask.Questions.cli, test_ask.Questions.votes)

    def save(self, values, layer='global'):
        """The user's save on the board."""
        view = settings.board_settings(self.root)['layers'][layer]
        result = settings.board_write(layer, self.root, view['sha256'], {'spend': values})
        self.assertEqual(result['status'], 'ok', result)
        return result

    def limits(self, case=5, month=20):
        self.save(dict(per_case_usd=case, per_month_usd=month))

    def file(self, layer='global'):
        return Path(settings.board_settings(self.root)['layers'][layer]['path'])

    def buy(self, cost='3', card=CARD, confirm='A', subject='spend'):
        flags = ['--cost-usd', cost] if cost is not None else []
        return self.cli('ask', '--subject', subject, '--category', 'other', '--confirm-option', confirm,
                        *flags, card=card)

    def used(self):
        return lat_spend.summary()['used_usd']

    def stored(self, key):
        return (self.decisions / f'{key}.md').read_text()

    def card_of(self, key):
        return json.loads(self.stored(key).split('\n## Card\n\n    ', 1)[1].splitlines()[0])

    def test_two_votes_within_the_limits_settle_and_book_the_cost(self):
        self.limits()
        calls = self.votes(codex='A', claude='A', agy='B')
        self.assertEqual(self.buy('3.5'), 'D1 advisor-resolved A\n')
        self.assertEqual(self.used(), 3.5)
        self.assertIn('- cost-usd: 3.50\n', self.stored('D1'))
        self.assertIn('new charge of US$3.50', calls[0][1])
        archive = next((self.lat / 'questions').glob('*-archive.md')).read_text()
        self.assertIn('花費 US$3.50', archive)
        [card] = board_grants.review(self.root, 'sid', 1, [], self.root / 'x')['view']['settlements']
        self.assertEqual((card['cost'], card['state_label']), ('3.50', '參謀 2:1 定案'))

    def test_an_option_that_spends_nothing_books_nothing(self):
        self.limits()
        self.votes('B')
        self.assertEqual(self.buy(), 'D1 advisor-resolved B\n')
        self.assertEqual(self.used(), 0)

    def test_over_one_charge_or_over_the_month_asks_the_user(self):
        self.limits(case=5, month=8)
        calls = self.votes('AA')
        self.assertIn('DECIDE:', self.buy('5.01'))
        self.assertEqual(calls, [])
        self.assertIn('超過單次上限 US$5.00', self.card_of('D1'))
        self.assertIn('advisor-resolved', self.buy('5'))
        self.assertIn('DECIDE:', self.buy('3.01'))
        self.assertIn('超過每月上限 US$8.00', self.card_of('D3'))
        self.assertIn('advisor-resolved', self.buy('3'))
        self.assertEqual(self.used(), 8)

    def test_two_charges_at_once_cannot_pass_the_month_limit_together(self):
        self.limits(case=5, month=8)
        barrier, results = threading.Barrier(8), []

        def charge():
            barrier.wait()
            results.append(lat_spend.book(self.root, 500, 'x'))

        threads = [threading.Thread(target=charge) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(sum(bool(booking) for booking, _ in results), 1)
        self.assertEqual(self.used(), 5)

    def test_a_charge_that_fits_no_longer_when_the_vote_ends_asks_the_user(self):
        self.limits(case=5, month=5)
        self.votes('A')
        real = lat_spend.book

        def another_first(*args):
            real(self.root, 400, 'another controller')
            return real(*args)

        with patch('lat_spend.book', side_effect=another_first):
            self.assertIn('DECIDE:', self.buy('3'))
        self.assertEqual(self.used(), 4)

    def test_a_missing_or_broken_limit_or_an_unknown_cost_asks_the_user(self):
        calls = self.votes('A')
        self.assertIn('DECIDE:', self.buy())  # no limit yet: the tool has no default
        self.limits()
        self.assertIn('DECIDE:', self.buy(cost=None))
        for bad in ('unknown', '-1', '0'):
            with self.assertRaises(ValueError):
                self.buy(cost=bad)
        for text in ('[spend]\nper_case_usd = "5"\nper_month_usd = 20\n', '[spend\n', '[spend]\nper_case_usd = 5\n'):
            self.file().write_text(text)
            self.assertIn('DECIDE:', self.buy())
        self.assertEqual(calls, [])
        self.file().write_text('[spend]\nper_case_usd = 5\nper_month_usd = 20\n')
        lat_spend.ledger_path().write_text('not a record\n')
        self.assertIn('DECIDE:', self.buy())
        self.assertIsNone(self.used())

    def test_editing_the_file_can_only_lower_a_limit(self):
        self.file().parent.mkdir(parents=True, exist_ok=True)
        self.file().write_text('[spend]\nper_case_usd = 50\nper_month_usd = 200\n')
        with self.assertRaisesRegex(ValueError, 'on the board'):
            lat_spend.limits(self.root)
        self.limits()
        self.file().write_text('[spend]\nper_case_usd = 50\nper_month_usd = 200\n')
        self.assertEqual(list(lat_spend.limits(self.root).values()), [500, 2000, None])
        self.file().write_text('[spend]\nper_case_usd = 1\nper_month_usd = 0\n')
        self.assertEqual(list(lat_spend.limits(self.root).values()), [100, 0, None])
        # The next question uses what the user saves.
        self.save(dict(per_case_usd=7, per_month_usd=30))
        self.assertEqual(list(lat_spend.limits(self.root).values()), [700, 3000, None])

    def test_a_project_can_only_be_lower_and_counts_its_own_month(self):
        self.limits()
        self.save(dict(per_case_usd=50, per_month_usd=4), layer='project')
        self.assertEqual(list(lat_spend.limits(self.root).values()), [500, 2000, 400])
        self.file('project').write_text('[spend]\nper_month_usd = 400\n')
        self.assertEqual(lat_spend.limits(self.root)['project_month_usd'], 400)
        self.assertIsNone(lat_spend.book(self.root, 500, 'x')[0])
        other = self.root / 'other'
        other.mkdir()
        self.assertTrue(lat_spend.book(other, 500, 'x')[0])
        self.assertTrue(lat_spend.book(self.root, 400, 'x')[0])
        self.assertIn('專案每月上限', lat_spend.book(self.root, 1, 'x')[1])
        # Every project counts toward the global month.
        self.assertEqual(self.used(), 9)

    def test_the_month_starts_over_at_midnight_in_taipei(self):
        self.limits(case=5, month=5)
        december, january = at('2026-12-31T15:59:00+00:00'), at('2026-12-31T16:00:00+00:00')
        self.assertTrue(lat_spend.book(self.root, 500, 'x', december)[0])
        self.assertIsNone(lat_spend.book(self.root, 1, 'x', december)[0])
        self.assertTrue(lat_spend.book(self.root, 500, 'x', january)[0])
        self.assertEqual(lat_spend.summary(january), dict(month='2027-01', used_usd=5.0))

    def test_new_subscriptions_and_payment_methods_stay_with_the_user(self):
        self.limits()
        calls = self.votes('A')
        for option in ('訂閱每月方案', '升級到付費版本', '綁定信用卡後加購', 'Subscribe to the plan'):
            self.assertIn('DECIDE:', self.buy(card=CARD.replace('加購（建議）', option)))
        self.assertEqual(calls, [])
        for item in ('new-payment', 'unknown-cost', 'delete-user-data'):
            self.votes('A', agy=[dict(vote='A', reason='x', must_ask=item)])
            self.assertIn('DECIDE:', self.buy())
        self.assertEqual(self.used(), 0)

    def test_switching_accounts_and_paid_quota_need_two_votes(self):
        card = '## 要切換帳號繼續嗎？\n用已付費的額度。\n\n- A. 切換帳號\n- B. 先停'
        self.votes(codex='A', claude=[dict(vote='A', reason='x', must_ask='account-quota')], agy='B')
        self.assertEqual(self.buy(cost=None, card=card, subject='account-quota'), 'D1 advisor-resolved A\n')
        self.votes('A')
        self.assertIn('DECIDE:', self.buy(cost=None, card=card, subject='none'))

    def grant(self, key, case='5', month='20'):
        parser = test_ask.argparse.ArgumentParser()
        lat_preauth.register(parser.add_subparsers(required=True))
        args = parser.parse_args(['preauth', 'grant', '--session-id', 'sid', '--workspace', str(self.root),
                                  '--layer', 'global', '--action', 'spend', '--per-case-usd', case,
                                  '--per-month-usd', month, '--source', key])
        with contextlib.redirect_stdout(io.StringIO()):
            return lat_preauth.cmd_grant(args)

    def test_only_the_users_own_answer_raises_a_limit_from_the_command_line(self):
        self.votes('A')
        self.cli('ask', '--subject', 'none', '--category', 'requirement', card=CARD.replace('要買', '上限提高到 50？要買'))
        self.cli('ask', '--subject', 'spend', '--category', 'other', card='## 上限設多少？\n\n- A. 5 與 20\n- B. 不要')
        grant = '\n## 核准範圍\n\n- grant: global spend per_case_usd=5 per_month_usd=20\n'
        for key in ('D1', 'D2'):
            (self.decisions / f'{key}.md').write_text(self.stored(key) + grant)
            with self.assertRaises(ValueError):  # an advisor settlement, then an unanswered question
                self.grant(key)
        questions.record_chat_answer(self.panel, self.decisions, 'D2', 'A', 'chat')
        with self.assertRaisesRegex(ValueError, 'matches'):
            self.grant('D2', case='50')
        self.grant('D2')
        self.assertEqual(list(lat_spend.limits(self.root).values()), [500, 2000, None])

    def test_an_action_question_carries_the_users_recent_replies(self):
        self.votes('A')
        self.cli('ask', '--subject', 'spend', '--category', 'other', card='## 現在上線嗎？\n\n- A. 上線\n- B. 先不要')
        questions.record_chat_answer(self.panel, self.decisions, 'D1', 'B. 先不要，等我試過', 'chat')
        [entry] = ask.recent_user_answers(self.root)
        self.assertEqual((entry['id'], entry['answer']), ('D1', 'B. 先不要，等我試過'))
        calls = self.votes('A', agy=[dict(vote='A', reason='x', must_ask='user-refused')])
        context = dict(direct_ticket=False, action='deploy-prod abc', user_answers=[entry])
        choice, _, _ = test_ask.ask_votes.consult(context, {'A': '上線'}, False, ['spend'], True)
        self.assertEqual(choice, 'human')
        self.assertIn('先不要，等我試過', calls[0][1])

    def test_an_overruled_settlement_stays_listed_as_overruled(self):
        self.votes('A')
        self.cli('ask', '--subject', 'none', '--category', 'requirement', card='## 要換個做法嗎？\n\n- A. 換\n- B. 不換')
        self.cli('ask', '--reopen', 'D1')
        questions.record_chat_answer(self.panel, self.decisions, 'D1', 'B. 不換', 'chat')
        [card] = board_grants.review(self.root, 'sid', 1, [], self.root / 'x')['view']['settlements']
        self.assertEqual((card['state'], card['answer'], card['state_label']),
                         ('overturned', 'B. 不換', '參謀 3:0 定案'))
        self.assertTrue(card['answered_at'])


if __name__ == '__main__':
    unittest.main()
