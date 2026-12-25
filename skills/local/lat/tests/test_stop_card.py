"""Answer and release cards left by old controllers using isolated state."""
from datetime import datetime, timedelta, timezone
import json
import subprocess
import sys

import test_session

CLI = test_session.CLI

sys.path.insert(0, str(CLI.parents[1] / 'herdr-panel'))
import transcript  # noqa: E402


class ExistingCards(test_session.Session):
    locals().update({name: None for name in dir(test_session.Session) if name.startswith('test_')})

    def setUp(self):
        super().setUp()
        self.env['HCOM_INSTANCE_NAME'] = 'orch'
        self.decisions = self.home / '.lat/decisions'
        self.decisions.mkdir(parents=True)
        self.cli('activate', '--duty-text', '測試', '--duty-expected', '通過')

    def lat(self, *args, check=True):
        return subprocess.run([sys.executable, CLI, *args], env=self.env, cwd=self.home,
                              text=True, capture_output=True, check=check)

    def historical_card(self, key, advisor):
        card = '## 請登入\n登入後繼續。\n\n- A. 已完成'
        path = self.decisions / f'{key}.md'
        path.write_text(
            f'# {key} 請登入\n\n- status: pending\n- advisor: {advisor}\n- session: session1\n'
            '- version: r1\n- kind: help\n- tried: 已確認登入狀態\n- question: 請登入\n'
            f'- label-card: {key}-digest\n- blocked-round: 1\n- blocked-row: 1\n'
            f'\n## Card\n\n    {json.dumps(card, ensure_ascii=False)}\n')
        return path

    def test_pending_label_cards_remain_answerable_and_hold_the_row(self):
        self.lat('ledger', 'add', '--ticket', '21', '--stage', 'impl')
        first = self.historical_card('D1', 'needs-human')
        second = self.historical_card('D2', 'voting')
        self.assertEqual(self.lat('ask', '--publish', 'D1').stdout.strip(), 'DECIDE: D1 r1')
        self.assertIn('L ask', json.loads(self.stop('DECIDE:'))['reason'])
        self.assertIn('- advisor: voting', second.read_text())
        self.assertIn('DECIDE: D1 r1', self.stop('DECIDE: D1 r1, D2 r1'))
        self.assertIn('NO REPLY:', self.stop('DECIDE: D2 r1'))
        self.assertEqual(self.stop('NO REPLY: 等候參謀 D2'), '')
        self.assertIn('- advisor: needs-human', second.read_text())
        self.assertEqual(self.stop('DECIDE: D1 r1, D2 r1'), '')

        panel, = (self.home / '.lat/questions').glob('*.md')
        for index, decision in enumerate((first, second)):
            if index:
                refused = self.lat('ledger', 'unblock', '1', check=False)
                self.assertIn('Wait for an answer to D2', refused.stderr)
            result = subprocess.run(
                [sys.executable, CLI.parents[1] / 'herdr-panel/lat_panel.py', 'question', 'record-chat',
                 '--questions', panel, '--decisions', self.decisions, '--id', decision.stem,
                 '--text', 'A', '--source', 'session1 fixture'],
                env=self.env, cwd=self.home, text=True, capture_output=True, check=True)
            self.assertEqual(json.loads(result.stdout)['status'], 'answered')
            self.assertIn('- status: answered', decision.read_text())
        self.lat('ledger', 'unblock', '1')
        self.assertEqual(json.loads(self.lat('ledger', 'show').stdout)['items'][0]['status'], 'unassigned')

    def test_historical_report_links_only_its_own_reply(self):
        directory = self.home / 'lat/reports'
        directory.mkdir(parents=True, exist_ok=True)
        base = datetime(2026, 1, 1, tzinfo=timezone.utc)

        def at(seconds):
            return (base + timedelta(seconds=seconds)).isoformat()

        body = '## 請登入\n登入後繼續。\n\n'
        old, bare, explicit = (body + ending for ending in ('DECIDE: D1 r1', 'DECIDE:', 'DECIDE: D2 r1'))
        (directory / 'session1.jsonl').write_text(
            '\n'.join(json.dumps(dict(tag='DECIDE', time=at(time), message=message))
                      for time, message in ((2, old), (5, explicit))))
        items = [dict(kind='assistant', time=at(time), text=message)
                 for time, message in ((1, bare), (3, bare), (4, explicit))]
        transcript._name_cards(items, 'session1', self.env)
        self.assertEqual([item['text'] for item in items], [old, bare, explicit])
