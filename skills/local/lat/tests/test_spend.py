"""Spending two advisors may approve, within limits only the user raises (#1047)."""
import contextlib
import io
import json
import shlex
from pathlib import Path
import sys
import threading
import unittest
from datetime import datetime, timedelta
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
        flags = ['--option-cost', f'A={cost}', '--option-cost', 'B=0'] if cost is not None else []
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
        self.assertIn('charges per option: A US$3.50, B US$0.00', calls[0][1])
        self.assertNotIn('Use spend for any cost', calls[0][1])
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
        self.assertIn('DECIDE:', self.buy(cost='unknown'))
        for bad in ('-1', '$5'):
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
        self.assertEqual(lat_spend.summary(january), dict(month='2027-01', used_usd=5.0, unknown=[]))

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
        self.cli('ask', '--subject', 'spend', '--category', 'other', '--confirm-option', 'A', card='## 上限設多少？\n\n- A. 單次 5 美元、每月 20 美元\n- B. 不要')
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
        self.cli('ask', '--subject', 'spend', '--category', 'other', '--confirm-option', 'A', card='## 現在上線嗎？\n\n- A. 上線\n- B. 先不要')
        questions.record_chat_answer(self.panel, self.decisions, 'D1', 'B. 先不要，等我試過', 'chat')
        [entry], _, _ = ask.recent_user_answers(self.root)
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


    def answer(self, key, text):
        questions.record_chat_answer(self.panel, self.decisions, key, text, 'chat')

    def command(self, *words):
        parser = test_ask.argparse.ArgumentParser()
        lat_preauth.register(parser.add_subparsers(required=True))
        args = parser.parse_args(['preauth', words[0], '--session-id', 'sid', '--workspace', str(self.root), *words[1:]])
        with contextlib.redirect_stdout(io.StringIO()):
            return lat_preauth.cmd_spend(args)

    def test_a_charge_the_user_approves_is_booked_once_even_over_the_limits(self):
        self.limits(case=5, month=8)
        self.votes('A')
        self.buy('30')
        self.assertEqual(self.used(), 0)
        self.answer('D1', 'A')
        self.assertEqual(self.used(), 30)
        self.assertEqual([entry['by'] for entry in lat_spend.entries()], ['user'])
        self.command('book-spend', '--source', 'D1')  # already counted
        self.assertEqual(self.used(), 30)
        self.buy('30')
        self.answer('D2', 'B')  # no
        self.assertEqual(self.used(), 30)
        self.buy('2')  # over the month now
        self.answer('D3', '就買第一個')  # chooses no option the tool can read
        self.assertEqual(self.used(), 30)
        with self.assertRaisesRegex(ValueError, 'ask the user once more'):
            self.command('book-spend', '--source', 'D3')
        self.assertEqual(self.used(), 30)

    def test_an_approved_charge_of_unknown_amount_is_listed_beside_the_total(self):
        self.votes('A')
        self.buy(cost=None)
        self.answer('D1', 'A')
        found = lat_spend.summary()
        self.assertEqual((found['used_usd'], found['unknown']), (0, ['要買這一次的額度嗎？']))

    def test_an_overruled_booking_is_released_with_its_reason(self):
        self.limits()
        self.votes('A')
        self.buy('3')
        with self.assertRaisesRegex(ValueError, 'not reopened'):
            self.command('release-spend', '--source', 'D1', '--reason', '沒有買')
        self.cli('ask', '--reopen', 'D1')
        self.answer('D1', 'B')
        self.command('release-spend', '--source', 'D1', '--reason', '還沒付款就取消')
        self.assertEqual(self.used(), 0)
        self.assertIn('US$3.00 不計入本月；還沒付款就取消', self.stored('D1'))
        self.assertEqual(lat_spend.entries()[0]['released']['reason'], '還沒付款就取消')
        with self.assertRaisesRegex(ValueError, 'no booking to release'):
            self.command('release-spend', '--source', 'D1', '--reason', '再一次')

    def test_a_settled_charge_approved_again_after_reopening_stays_booked_once(self):
        self.limits()
        self.votes('A')
        self.buy('3')
        self.cli('ask', '--reopen', 'D1')
        self.answer('D1', 'A')
        self.assertEqual(self.used(), 3)
        with self.assertRaisesRegex(ValueError, 'approved'):
            self.command('release-spend', '--source', 'D1', '--reason', 'x')


    def choose(self, card, *costs, vote):
        self.votes(vote)
        flags = [word for cost in costs for word in ('--option-cost', cost)]
        return self.cli('ask', '--subject', 'spend', '--category', 'other', '--confirm-option', 'A',
                        *flags, card=card)

    two = '## 要買哪一個服務？\n\n- A. 買甲服務\n- B. 買乙服務\n- C. 不買'

    def test_the_winning_option_is_the_one_checked_and_booked(self):
        self.limits()
        self.assertIn('DECIDE:', self.choose(self.two, 'A=4', 'B=50', 'C=0', vote='B'))
        self.assertIn('超過單次上限', self.card_of('D1'))
        self.assertEqual(self.used(), 0)
        self.assertIn('advisor-resolved B', self.choose(self.two, 'A=4', 'B=2', 'C=0', vote='B'))
        self.assertEqual(self.used(), 2)
        self.assertIn('- cost-usd: 2.00\n', self.stored('D2'))
        self.assertIn('DECIDE:', self.choose(self.two, 'A=4', 'B=unknown', 'C=0', vote='B'))
        with self.assertRaisesRegex(ValueError, 'every option'):
            self.choose(self.two, 'A=4', vote='A')
        self.answer('D3', 'B')
        self.assertEqual(lat_spend.summary()['unknown'], ['要買哪一個服務？'])

    def test_a_card_that_names_more_than_declared_asks_the_user(self):
        self.limits()
        for card in (CARD.replace('需要加購', '要花 100 美元'), CARD.replace('需要加購', '之後每月自動續約，會扣信用卡'),
                     CARD.replace('加購（建議）', '加購 US$4.5')):
            self.assertIn('DECIDE:', self.buy('3', card=card))
        self.assertEqual(self.used(), 0)

    def test_the_users_money_entry_is_checked_against_the_limits_by_the_tool(self):
        policy = self.file()
        self.limits()
        policy.write_text(policy.read_text() + '[advisor]\nmust_ask = ["超過花費上限或金額不明的花費"]\n')
        mark = dict(vote='A', reason='x', must_ask='超過花費上限或金額不明的花費')
        self.votes(codex=[mark], claude=[mark], agy='A')
        self.assertIn('advisor-resolved A', self.buy('3'))

    def test_paid_quota_wording_needs_the_account_subject(self):
        self.votes('A')
        card = '## 要用已付費的額度嗎？\n\n- A. 用\n- B. 不用'
        self.assertIn('DECIDE:', self.cli('ask', '--subject', 'none', '--category', 'other', card=card))

    def test_every_recent_refusal_reaches_the_advisors_by_answer_time(self):
        self.decisions.mkdir(parents=True)
        now = lat_spend.now()
        for number in range(1, 16):
            answered = (now - timedelta(hours=number)).isoformat()
            asked = (now - timedelta(days=30)).isoformat()
            (self.decisions / f'D{number}.md').write_text(
                f'# D{number}\n\n- status: answered\n- asked-at: {asked}\n- options: A 做 / B 先不要\n\n'
                f'## 答覆（r1，面板，{answered}）\n\n- 答覆：{"B" if number == 15 else "A"}\n')
        entries, left_out, lost = ask.recent_user_answers(self.root)
        self.assertEqual((len(entries), left_out, lost, entries[0]['id']), (15, 0, False, 'D1'))
        with patch.object(ask, 'ANSWER_BUDGET', 200):
            entries, left_out, lost = ask.recent_user_answers(self.root)
            self.assertEqual(([entry['id'] for entry in entries][-1], lost), ('D15', False))
            self.assertEqual(len(entries) + left_out, 15)
        with patch.object(ask, 'ANSWER_BUDGET', 10):
            self.assertEqual(ask.recent_user_answers(self.root)[1:], (15, True))

    def test_a_no_never_writes_a_limit(self):
        self.votes('A')
        self.cli('ask', '--subject', 'spend', '--category', 'other', '--confirm-option', 'A',
                 card='## 上限提高到 100 與 500？\n\n- A. 提高\n- B. 不要')
        (self.decisions / 'D1.md').write_text(
            self.stored('D1') + '\n## 核准範圍\n\n- grant: global spend per_case_usd=100 per_month_usd=500\n')
        self.answer('D1', 'B. 不要')
        with self.assertRaisesRegex(ValueError, 'not a yes'):
            self.grant('D1', '100', '500')


    # D173 as it stands on this host: the one existing source of the limits.
    D173 = ('# D173 參謀可以自己決定花多少錢？\n\n- status: answered\n- subject: account-quota\n'
            '- options: A 單次 5 美元、每月 20 美元以內（建議） / B 單次 20 美元、每月 100 美元以內 / '
            'C 不能產生新費用，只能用已付費的額度 / D 做法要改（請寫哪裡）\n\n'
            '## 答覆（r1，面板，2026-12-23T09:06:57+00:00）\n\n- 答覆：其他：A 然後PREAUTH 可以調整限額 如何\n'
            '- 來源：面板，x\n\n## 核准範圍\n\n- grant: global spend per_case_usd={} per_month_usd={}\n')

    def test_a_limit_must_be_named_by_the_option_the_user_chose(self):
        self.decisions.mkdir(parents=True)
        record = self.decisions / 'D173.md'
        def stored(case, month):
            return self.D173.format(case, month).replace('- options:', '- confirm-option: A 單次 5 美元、每月 20 美元以內\n- options:') \
                .replace('其他：A 然後PREAUTH 可以調整限額 如何', 'A')

        for case, month in (('20', '100'), ('20', '5'), ('5', '100')):
            record.write_text(stored(case, month))
            with self.assertRaisesRegex(ValueError, 'does not name'):
                self.grant('D173', case, month)
        record.write_text(stored('5', '20').replace('單次 5 美元、每月 20 美元以內（建議）', '藍色'))  # unrelated, added by hand
        with self.assertRaisesRegex(ValueError, 'does not name'):
            self.grant('D173')
        # The host's record stores no yes letter.
        record.write_text(self.D173.format('5', '20'))
        with self.assertRaisesRegex(ValueError, 'stores no yes option'):
            self.grant('D173')
        record.write_text(stored('5', '20'))
        self.grant('D173')
        self.assertEqual(list(lat_spend.limits(self.root).values()), [500, 2000, None])


    # Answers as they stand in this host's decision records, and the cases of review round 2.
    ANSWERS = [
        ('A. 已完成', 'option', 'A'), ('a', 'option', 'A'), ('C. 1.35', 'option', 'C'),
        ('C. A 和 B 都做', 'option', 'C'), ('其他：B 給我看DEMO', 'option', 'B'),
        ('其他：A 然後PREAUTH 可以調整限額 如何', 'option', 'A'), ('好 B 原間距', 'option', 'B'),
        ('好 a 但也能用b 顯示', 'option', 'A'), ('其他：B，麻煩了', 'option', 'B'),
        ('「好 都做」', 'yes', ''), ('好修正 必須修  and 5 3 2 也修', 'yes', ''), ('ok accept', 'yes', ''),
        ('安裝並推送', 'yes', ''), ('沒問題', 'yes', ''), ('對', 'yes', ''), ('行', 'yes', ''), ('就照你說的', 'yes', ''),
        ('其他：先不動', 'no', ''), ('A 先不要，下個月再買', 'no', 'A'), ('B. 不要', 'no', 'B'),
        ('其他：get from pd', 'unreadable', ''), ('其他：B + PASSKEY驗證？', 'unreadable', ''),
        ('其他：C 會不會最簡單?', 'unreadable', ''), ('其他：a＋b or b？', 'ambiguous', ''),
        ('其他：a+C', 'ambiguous', ''), ('陰天', 'unreadable', ''), ('移除', 'unreadable', ''),
        ('DONE', 'unreadable', ''), ('用 B1-1', 'unreadable', ''), ('「直接部署上線」', 'unreadable', ''),
        ('行不通', 'unreadable', ''), ('A，不用再問我', 'option', 'A'), ('A 但不要超過 40 美元', 'ambiguous', ''),
        ('好，不用再問', 'yes', ''), ('A 不要', 'no', 'A'),
    ]

    def test_a_paid_option_is_a_yes_whatever_its_words_say(self):
        labels = ('不要大包，改買小包', '不用訂閱，單買一次', '取消舊方案，改買能不能用的小包')
        self.limits(case=5, month=10)
        for number, label in enumerate(labels, 1):
            with self.subTest(label=label):
                self.cli('ask', '--subject', 'spend', '--category', 'other', '--confirm-option', 'A',
                         '--option-cost', 'A=30', '--option-cost', 'B=7',
                         card=f'## 要買哪一個？\n\n- A. 大包\n- B. {label}')
                self.answer(f'D{number}', f'B. {label}')
                self.assertEqual(self.used(), 7 * number)

    def test_the_words_of_an_option_are_never_read_as_a_refusal(self):
        data = {'options': 'A 大包 / B 不要大包，改買小包', 'yes-option': 'A 大包'}
        for answer, kind, letter in (('B', 'option', 'B'), ('B. 不要大包，改買小包', 'option', 'B'),
                                     ('其他：不要大包，改買小包', 'option', 'B'), ('不要大包', 'ambiguous', ''),
                                     ('B. 不要大包，不過要藍色', 'option', 'B'), ('B 先不要', 'no', 'B')):
            with self.subTest(answer=answer):
                self.assertEqual(lat_preauth.read_choice(answer, data), (kind, letter))

    def test_typed_answers_that_are_unclear_or_refuse_are_never_a_yes(self):
        data = {'options': 'A 現在買大包，不用等 / B 不要大包，改買小包 / C 先不要買，下個月再說', 'yes-option': 'A 現在買大包，不用等'}
        for answer, kind in (
                ('A 或 B', 'ambiguous'), ('A或B', 'ambiguous'), ('A 跟 B', 'ambiguous'), ('選 A 或者選 B', 'ambiguous'),
                ('好，A 還是 B', 'ambiguous'), ('B 不要', 'ambiguous'), ('B. 不', 'ambiguous'),
                ('A. 現在買大包，不要', 'no'), ('B 不要大包，改天', 'no'), ('其他：先不要買', 'ambiguous'), ('先不要', 'no'), ('Ａ 或 Ｂ', 'ambiguous'), ('A,B', 'ambiguous'),
                ('先不要買，下個月', 'ambiguous'),
                # Board picks read as before.
                ('A. 現在買大包，不用等', 'option'), ('B. 不要大包，改買小包', 'option'), ('C. 先不要買，下個月再說', 'option'),
                ('B 不要大包', 'ambiguous')):
            with self.subTest(answer=answer):
                self.assertEqual(lat_preauth.read_choice(answer, data)[0], kind)

    def test_being_told_not_to_ask_is_not_a_refusal(self):
        data = {'options': 'A 大包 / B 照舊，不用問', 'yes-option': 'A 大包'}
        for answer, kind, letter in (
                ('A，不用再問我', 'option', 'A'), ('好，不用再問', 'yes', ''), ('A 不要再問', 'option', 'A'),
                ('A 不要問我', 'option', 'A'), ('A 別問了', 'option', 'A'), ('A 你自己決定', 'option', 'A'),
                ('直接做不用問', 'yes', ''), ('直接做', 'yes', ''), ('直接做，不要問我', 'yes', ''), ('直接做完再問我', 'unreadable', ''), ('直接做成網頁給我看', 'unreadable', ''),
                ('不要問我', 'unreadable', ''), ('你自己決定', 'unreadable', ''),
                ('B. 照舊，不用問', 'option', 'B'), ('A 不用再問，但先不要買', 'ambiguous', ''),
                ('A 不用訂閱', 'no', 'A')):
            with self.subTest(answer=answer):
                self.assertEqual(lat_preauth.read_choice(answer, data), (kind, letter))

    def test_part_of_another_option_never_counts_for_the_yes_option(self):
        text = ('# D9 q\n\n- options: A 提高到單次 8 美元 / B 不提高，維持原狀\n- confirm-option: A 提高到單次 8 美元\n'
                '- status: answered\n\n## 答覆\n\n- 答覆：{}\n')
        for answer in ('不提高', '維持原狀', '其他：不提高'):
            with self.subTest(answer=answer):
                self.assertTrue(lat_preauth.yes_problems(text.format(answer)))
        self.assertEqual(lat_preauth.yes_problems(text.format('提高到單次 8 美元')), [])

    def test_no_piece_of_another_option_passes_for_the_yes_option(self):
        cards = (('加購', '不加購，先停'), ('加購', '不加購，維持現狀'), ('提高到單次 8 美元', '不提高，維持原狀'),
                 ('提高', '不提高，維持原狀'), ('同意照做', '不同意'), ('現在買大包', '改買小包', '都不買'))
        for labels in cards:
            letters = 'ABC'[:len(labels)]
            text = ('# D9 q\n\n- options: ' + ' / '.join(f'{k} {v}' for k, v in zip(letters, labels))
                    + f'\n- confirm-option: A {labels[0]}\n- status: answered\n\n## 答覆\n\n- 答覆：{{}}\n')
            pieces = {label[start:end] for label in labels[1:] for start in range(len(label))
                      for end in range(start + 1, len(label) + 1)}
            for piece in sorted(pieces):
                if not lat_preauth.AROUND.sub('', lat_preauth.bare(piece)) or lat_preauth.bare(piece) == lat_preauth.bare(labels[0]):
                    continue
                for before, after in (('', ''), ('其他：', ''), ('', '！'), ('', '了'), ('好，', ''), ('就', '吧'), ('A ', '')):
                    if before == 'A ' and lat_preauth.bare(piece) in lat_preauth.bare(labels[0]):
                        continue  # the letter and the yes option's own words
                    answer = before + piece + after
                    with self.subTest(card=labels, answer=answer):
                        try:
                            refused = lat_preauth.yes_problems(text.format(answer))
                        except ValueError:
                            refused = True
                        self.assertTrue(refused)
            for number, label in enumerate(labels):
                with self.subTest(card=labels, whole=label):
                    self.assertEqual(lat_preauth.read_choice(label, {
                        'options': ' / '.join(f'{k} {v}' for k, v in zip(letters, labels)),
                        'confirm-option': 'A'}), ('option', letters[number]))

    def test_an_options_own_words_reworded_do_not_make_an_answer_ambiguous(self):
        data = {'options': 'A 直接跳過再跑一次，不用問 / B A＋B：先修正式站再開票'}
        self.assertEqual(lat_preauth.read_choice('A. 直接標暫時跳過，不用問', data), ('option', 'A'))
        self.assertEqual(lat_preauth.read_choice('B. A＋B：先清正式站同時開票', data), ('option', 'B'))

    def test_an_unclear_answer_books_and_grants_nothing_and_goes_back_to_the_user(self):
        self.votes('AAA')
        for _ in range(2):
            self.cli('ask', '--subject', 'spend', '--category', 'other', '--confirm-option', 'A',
                     '--option-cost', 'A=30', '--option-cost', 'B=7',
                     card='## 要買哪一個？\n\n- A. 大包\n- B. 不要大包，改買小包')
        for key, answer in (('D1', 'A 或 B'), ('D2', 'B 不要')):
            self.answer(key, answer)
            self.assertEqual(self.used(), 0)
            with self.assertRaisesRegex(ValueError, 'ask the user once more'):
                self.command('book-spend', '--source', key)
            self.assertIn('ask the user once more', str(self.yes_or_why(key)))

    def test_a_refusing_option_typed_in_full_grants_nothing_on_a_card_without_a_yes_letter(self):
        text = ('- options: A 照做 / B 維持現狀，不要推送\n- status: answered\n\n## 答覆\n\n- 答覆：{}\n')
        for answer in ('維持現狀，不要推送', '其他：維持現狀，不要推送'):
            with self.subTest(answer=answer):
                self.assertTrue(lat_preauth.yes_problems(text.format(answer)))

    def test_the_printed_command_asks_the_user_again_and_their_clear_answer_books_once(self):
        self.votes('AAA')
        self.limits()
        self.cli('ask', '--subject', 'spend', '--category', 'other', '--confirm-option', 'A',
                 '--option-cost', 'A=30', '--option-cost', 'B=7',
                 card='## 要買哪一個？\n多跑一輪要加購。\n\n- A. 大包\n- B. 小包\n\n➡️ 建議 B：比較便宜。')
        self.answer('D1', 'A 或 B')
        with self.assertRaises(ValueError) as caught:
            self.command('book-spend', '--source', 'D1')
        command, _, card = str(caught.exception).split(':\n', 1)[1].partition(" <<'CARD'\n")
        words = shlex.split(command)
        self.assertIn('DECIDE: D2 r1', self.cli(*words[words.index('ask'):], card=card.removesuffix('\nCARD')))
        self.assertIn('D1', self.card_of('D2'))
        self.answer('D2', 'B. 小包')
        self.assertEqual(self.used(), 7)

    def yes_or_why(self, key):
        try:
            return lat_preauth.yes_problems(self.stored(key))
        except ValueError as error:
            return error

    def test_one_reading_of_an_answer(self):
        data = {'options': 'A 甲 / B 乙 / C A 和 B 都做'}
        for answer, kind, letter in self.ANSWERS:
            with self.subTest(answer=answer):
                self.assertEqual(lat_preauth.read_choice(answer, data), (kind, letter))

    def test_a_changed_option_counts_both_until_the_uncharged_one_is_released(self):
        self.limits()
        self.choose(self.two, 'A=4', 'B=2', 'C=0', vote='B')
        self.cli('ask', '--reopen', 'D1')
        self.answer('D1', 'A')
        self.assertEqual(self.used(), 6)  # B may have been bought already
        self.command('release-spend', '--source', 'D1', '--reason', '乙服務沒有買')
        self.assertEqual(self.used(), 4)
        with self.assertRaisesRegex(ValueError, 'approved'):
            self.command('release-spend', '--source', 'D1', '--reason', 'x')

    def test_a_reworded_yes_after_reopening_keeps_the_booking(self):
        self.limits()
        self.choose('## 要買哪一個？\n\n- A. 現在買大包，不用等\n- B. 不買', 'A=5', 'B=0', vote='A')
        self.cli('ask', '--reopen', 'D1')
        with contextlib.redirect_stderr(io.StringIO()):
            self.answer('D1', 'A 直接買，不用等')  # not the option's words: unclear, and still booked
        with self.assertRaisesRegex(ValueError, 'approved|unclear'):
            self.command('release-spend', '--source', 'D1', '--reason', 'x')
        self.assertEqual(self.used(), 5)

    def test_a_card_without_a_stored_yes_writes_nothing_whatever_is_named(self):
        card = ('# D9 q\n\n- status: answered\n- options: A 直接推送 / B 維持現狀\n\n'
                '## 答覆（r1，面板，x）\n\n- 答覆：{}\n')
        for answer in ('A. 直接推送', 'B. 維持現狀', 'A', '好'):
            with self.subTest(answer=answer):
                [problem] = lat_preauth.yes_problems(card.format(answer))
                self.assertIn('stores no yes option', problem)
                self.assertIn('--confirm-option', problem)

    def test_the_template_for_a_card_without_a_stored_yes_is_filled_in_by_the_controller(self):
        cards = dict(free_text='自由作答', action_only='A 已完成', checkbox='多選：甲 / 乙',
                     keep_first='A 維持現狀 / B 直接推送')
        for number, (shape, options) in enumerate(cards.items(), 1):
            record = (f'# commerce-main-merge-15 q\n\n- status: answered\n- subject: none\n- options: {options}\n\n'
                      '## 答覆（r1，面板，x）\n\n- 答覆：B. 直接推送\n')
            with self.subTest(shape):
                [problem] = lat_preauth.yes_problems(record)
                self.assertIn('the one that allows the thing', problem)
                self.assertIn('commerce-main-merge-15', problem.split("<<'CARD'", 1)[1])
                self.assertNotIn('直接推送', problem)  # the tool writes no option and guesses no yes
                command, card = problem.split('\n', 1)[1].split(" <<'CARD'\n")
                words = shlex.split(command)[shlex.split(command).index('ask'):]
                card = card.removesuffix('\nCARD')
                filled = card.replace('（填入：選項一的意思）', '維持現狀').replace('（填入：選項二的意思）', '直接推送')
                chosen = [word if word != 'YES_LETTER' else 'B' for word in words]
                for bad_words, bad_card in ((words, card), (words, filled), (chosen, card)):
                    with self.assertRaisesRegex(ValueError, 'Fill in the template'):
                        self.cli(*bad_words, card=bad_card)
                self.votes('AA')
                out = self.cli(*chosen, card=filled)
                self.assertIn(f'DECIDE: D{number}', out)
                self.assertIn('- yes-option: B 直接推送\n', (self.decisions / f'D{number}.md').read_text())

    def test_words_that_choose_no_option_grant_and_book_nothing(self):
        card = ('# D9 q\n\n- status: answered\n- subject: spend\n- confirm-option: A 買甲\n'
                '- options: A 買甲 / B 不買\n\n## 答覆（r1，面板，x）\n\n- 答覆：{}\n')
        for answer in ('等我回來', '如果測試過了', '作廢', '那就 A，等我回來', '就買甲吧，等一下', '其他：之後再說'):
            with self.subTest(answer=answer):
                self.assertTrue(lat_preauth.yes_problems(card.format(answer)))

    def test_a_remark_after_the_advisors_booked_is_reported_and_releases_nothing(self):
        self.limits()
        self.choose('## 要買哪一個？\n\n- A. 現在買大包\n- B. 不買', 'A=5', 'B=0', vote='A')
        self.cli('ask', '--reopen', 'D1')
        with contextlib.redirect_stderr(io.StringIO()) as said:
            self.answer('D1', 'A，作廢')
        self.assertIn('作廢', said.getvalue())
        with self.assertRaisesRegex(ValueError, 'more than which option|ask the user once more'):
            self.command('book-spend', '--source', 'D1')
        with self.assertRaisesRegex(ValueError, 'unclear'):
            self.command('release-spend', '--source', 'D1', '--reason', 'x')
        self.assertEqual(self.used(), 5)

    def test_two_ticked_options_are_no_choice(self):
        card = ('# D9 q\n\n- status: answered\n- subject: spend\n- confirm-option: A 直接推送\n'
                '- options: A 直接推送 / B 維持現狀\n\n## 答覆（r1，面板，x）\n\n- 答覆：{}\n')
        for answer in ('A. 直接推送；B. 維持現狀', 'B. 維持現狀；A. 直接推送', 'A；B', '直接推送；維持現狀'):
            with self.subTest(answer=answer):
                try:
                    problems = lat_preauth.yes_problems(card.format(answer))
                except lat_preauth.Refused:
                    continue
                self.assertTrue(problems)

    # A remark that is not clearly harmless, whether typed after the option or in the 備註.
    MORE = ('作廢', '撤回', '如果測試過了', '等我回來', '明天再說', '先不要買', '但先不要', '可以嗎', '只買一半', '改買 B')

    def test_a_remark_or_a_note_that_is_not_harmless_grants_and_books_nothing(self):
        card = ('# D9 q\n\n- status: answered\n- subject: spend\n- confirm-option: A 買甲\n'
                '- options: A 買甲 / B 不買\n\n## 答覆（r1，面板，x）\n\n- 答覆：{}\n{}- 來源：面板\n')
        for word in self.MORE:
            for answer, note in ((f'A，{word}', ''), (f'A {word}', ''), (f'A. 買甲，{word}', ''), (f'好，{word}', ''),
                                 (f'A\n\n  {word}', ''), (f'A\u2028{word}', ''), (f'A\x0c- {word}', ''),
                                 ('A. 買甲', word), ('A', f'好\n\n  {word}'), ('A', f'好\x85{word}')):
                text = card.format(answer, f'- 備註：{note}\n' if note else '')
                with self.subTest(answer=answer, note=note):
                    self.assertTrue(lat_preauth.yes_problems(text))
        for answer, note in (('A', ''), ('A. 買甲', ''), ('好', ''), ('A 不要再問', ''), ('A', '謝謝'),
                             ('A. 買甲', '記得回報'), ('A，麻煩了', '')):
            with self.subTest(answer=answer, note=note):
                self.assertEqual(lat_preauth.yes_problems(
                    card.format(answer, f'- 備註：{note}\n' if note else '')), [])

    def test_a_note_on_a_board_pick_stops_the_booking_and_is_shown(self):
        self.limits()
        self.votes('A')
        self.cli('ask', '--subject', 'spend', '--category', 'other', '--confirm-option', 'A',
                 '--option-cost', 'A=40', '--option-cost', 'B=0', card='## 要買哪一個？\n\n- A. 甲\n- B. 不買')
        path = self.decisions / 'D1.md'
        questions._write_decision_answer(path, dict(id='D1', revision=1), 'A. 甲', '先不要買', channel='看板',
                                         source='test', recorded_by='test')
        with contextlib.redirect_stderr(io.StringIO()) as said:
            questions._book_approved_charge(path)
        self.assertEqual(self.used(), 0)
        self.assertIn('備註「先不要買」', said.getvalue())
        with self.assertRaisesRegex(ValueError, '備註「先不要買」'):
            self.command('book-spend', '--source', 'D1')
        self.assertEqual(self.used(), 0)

    def test_a_later_line_of_the_answer_is_read_too(self):
        self.limits()
        self.votes('AAAA')
        for number, answer in enumerate(('A\n\n但先不要買', 'A\n但先不要買', 'A. 甲\n\n\n等下個月再說'), 1):
            self.cli('ask', '--subject', 'spend', '--category', 'other', '--confirm-option', 'A',
                     '--option-cost', 'A=40', '--option-cost', 'B=0', card='## 要買哪一個？\n\n- A. 甲\n- B. 不買')
            with self.subTest(answer=answer):
                self.answer(f'D{number}', answer)
                self.assertEqual(self.used(), 0)

    def test_every_writer_of_an_answer_keeps_the_later_lines_readable(self):
        offer = dict(letter='A', label='甲', version='r1', revision='r1', reasons=set())
        for channel in ('面板', '聊天', '看板'):
            for note in ('', '好\n\n但先不要買'):
                path = self.root / 'D9.md'
                path.write_text('# D9 q\n\n- status: pending\n- version: r1\n')
                answer = 'A' if note else 'A\n\n但先不要買'
                questions._write_decision_answer(path, dict(id='D9', revision=1), answer, note, channel=channel,
                                                 source='test', recorded_by='test')
                with self.subTest(channel=channel, note=note):
                    lines = path.read_text().splitlines()
                    if note:
                        self.assertEqual(lat_preauth.require_yes(path, offer), note)
                        self.assertEqual(lat_preauth.recorded(lines, '- 備註：'), note)
                    else:
                        self.assertRaises(lat_preauth.Refused, lat_preauth.require_yes, path, offer)
                        self.assertIn('但先不要買', lat_preauth.recorded(lines))

    def test_book_spend_asks_for_the_letter_only_when_it_cannot_read_one(self):
        self.votes('AAA')
        for _ in range(3):
            self.cli('ask', '--subject', 'spend', '--category', 'other', '--confirm-option', 'A',
                     '--option-cost', 'A=40', '--option-cost', 'B=20', '--option-cost', 'C=0',
                     card='## 要買哪一個？\n\n- A. 甲\n- B. 乙\n- C. 不買')
        self.answer('D1', '其他：B，麻煩了')
        self.assertEqual(self.used(), 20)
        for key, answer in (('D2', 'C. 不買'), ('D3', '好')):  # free; a yes that could be either paid one
            self.answer(key, answer)
        with self.assertRaisesRegex(ValueError, 'nothing that spends'):
            self.command('book-spend', '--source', 'D2')
        with self.assertRaisesRegex(ValueError, 'ask the user once more'):
            self.command('book-spend', '--source', 'D3')
        self.assertEqual(self.used(), 20)

    def test_a_reply_without_a_readable_time_does_not_count_as_recent_forever(self):
        self.decisions.mkdir(parents=True)
        for key, heading, asked in (('D1', '## 答覆（r1，聊天，2026-10-19）', ''),
                                    ('D2', '## 真人答覆', '- asked-at: 2026-01-01T00:00:00+00:00\n')):
            (self.decisions / f'{key}.md').write_text(
                f'# {key}\n\n- status: answered\n{asked}\n{heading}\n\n- 答覆：不要\n')
        self.assertEqual(ask.recent_user_answers(self.root)[0], [])


if __name__ == '__main__':
    unittest.main()
