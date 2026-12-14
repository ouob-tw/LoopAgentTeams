"""CLI and old panel interoperability, adapted from test_lat_unattended_decisions."""
import argparse
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SKILL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SKILL / 'scripts'))
sys.path.insert(0, str(SKILL.parents[1] / 'local/lat/herdr-panel'))
import questions
from lat_decision_status import delegated_record_problems
import lat_ask as ask


class Questions(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.root = Path(home.name)
        self.lat = self.root / '.lat'
        self.panel = self.lat / 'questions/orch.md'
        self.decisions = self.lat / 'decisions'
        env = patch.dict(os.environ, dict(HOME=home.name, XDG_CONFIG_HOME=home.name,
                                        XDG_STATE_HOME=home.name, HCOM_INSTANCE_NAME='orch',
                                        CODEX_THREAD_ID='sid'), clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.record = dict(session_id='sid', client='codex', workspace=home.name,
                           round=1, status='active', version=2)
        session = self.root / 'lat2/sessions/codex-sid.json'
        session.parent.mkdir(parents=True)
        session.write_text(json.dumps(self.record))
        self.parser = argparse.ArgumentParser()
        ask.register(self.parser.add_subparsers(required=True))

    def cli(self, *args, card='## Pick\n\nA. Alpha\nB. Beta\nC. Gamma'):
        out = io.StringIO()
        with patch('sys.stdin', io.StringIO(card)), contextlib.redirect_stdout(out):
            ns = self.parser.parse_args(args)
            ns.func(ns)
        return out.getvalue()

    def test_card_limits_and_legacy_answer(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            self.cli('ask')
        for i, sizes in enumerate(((40, 800, 1500), (41, 800, 1500),
                                   (40, 801, 1500), (40, 800, 1501))):
            title, body, details = ['題' * n for n in sizes]
            card = f'## {title}\n\n{body}\n\n【詳細資訊】\n{details}\n【詳細資訊結束】'
            if i:
                with self.assertRaisesRegex(ValueError, '.*'.join(map(str, sizes))):
                    self.cli('ask', '--category', 'spend', card=card)
            else:
                self.cli('ask', '--category', 'spend', card=card)
                question, = questions.parse_questions(self.panel.read_text())
                self.assertEqual(questions.question_details(question), details)
                questions.record_chat_answer(self.panel, self.decisions, 'D1', 'Yes', 'chat')
                self.assertTrue(ask.answered(self.root, 'sid', 'D1'))
        self.assertEqual(len(list(self.decisions.glob('*.md'))), 1)

    def votes(self, choices):
        calls = []
        replies = iter(choices)

        def run(command, **kwargs):
            if command[0] == sys.executable:
                tool = command[-1].split('-')[1]
                model = 'gpt-test' if tool == 'codex' else 'claude-test'
                return subprocess.CompletedProcess(command, 0, json.dumps([[model, 'medium']]))
            prompt = command[command.index('-p') + 1] if command[0] == 'agy' else kwargs['input']
            calls.append((command[0], prompt))
            vote = next(replies)
            if isinstance(vote, Exception):
                raise vote
            result = dict(vote=vote, reason=f'{command[0]} reason {len(calls)}')
            return subprocess.CompletedProcess(command, 0, json.dumps(result))

        fake = patch('subprocess.run', side_effect=run)
        fake.start()
        self.addCleanup(fake.stop)
        return calls

    def test_independent_then_debate_and_override(self):
        calls = self.votes('ABBB')
        self.cli('ask', '--category', 'technical')
        self.assertFalse(self.panel.exists())
        self.assertEqual(calls[0][1], calls[1][1])
        self.assertIn('claude reason 2', calls[2][1])
        self.assertIn('codex reason 1', calls[3][1])
        message = ask.stop_reason('DONE: ok', self.record)
        self.assertIn('D1', message)
        self.assertIn('Beta', message)
        self.assertIsNone(ask.stop_reason(ask.summary(self.root, 'sid') + '\nDONE: ok', self.record))
        self.assertEqual(ask.summary(self.root, 'sid'), '')
        self.cli('ask', '--reopen', 'D1')
        self.assertEqual(ask.pending(self.root, 'sid'), ['D1'])
        questions.record_chat_answer(self.panel, self.decisions, 'D1', 'A', 'user correction')
        self.assertTrue(ask.answered(self.root, 'sid', 'D1'))
        self.assertNotIn('Beta', ask.summary(self.root, 'sid'))

    def test_third_vote_and_failure_modes(self):
        for i, vote in enumerate(('A', 'C', 'human', None, FileNotFoundError(),
                                  subprocess.CalledProcessError(1, 'agy'),
                                  subprocess.TimeoutExpired('agy', 10)), 1):
            calls = self.votes([*'ABABABAB', vote])
            self.cli('ask', '--category', 'technical', '--blocked-work', 'build')
            self.assertEqual([t for t, _ in calls], ['codex', 'claude'] * 4 + ['agy'])
            text = (self.decisions / f'D{i}.md').read_text()
            for expected in ('gpt-test', 'claude-test', 'gemini-', 'codex reason 7', 'claude reason 8'):
                self.assertIn(expected, text)
            if i == 1:
                self.assertIn('- status: advisor-resolved', text)
                self.assertFalse(self.panel.exists())
            else:
                self.assertIn('- status: pending', text)
                self.assertIn('- blocked work: build', text)
                for reason in ('codex reason 7', 'claude reason 8'):
                    self.assertIn(reason, questions.parse_questions(self.panel.read_text())[-1]['body'])

    def test_routes_and_global_override(self):
        calls = self.votes([*'AAAAAAAA', 'human', 'human'])
        for category in ('technical', 'assumption', 'sample', 'other'):
            self.cli('ask', '--category', category, '--authority', 'Spec §2')
        self.assertFalse(self.panel.exists())
        self.cli('ask', '--category', 'other')
        self.assertEqual(len(calls), 10)
        policy = self.root / 'lat/preauth.toml'
        policy.parent.mkdir()
        policy.write_text('[advisor]\nmust_ask=["custom"]\n')
        for action in ('spend', 'delete-user-data', 'custom'):
            self.cli('ask', '--category', 'technical', '--subject', action)
        self.assertEqual(len(calls), 10)
        self.assertEqual(len(ask.pending(self.root, 'sid')), 4)

    def test_grant_bound_to_answer_and_three_decisions(self):
        self.votes('A' * 12)
        self.cli('ask', '--category', 'ticket-confirmation')
        self.assertEqual(ask.pending(self.root, 'sid'), ['D1'])
        self.cli('unattended', 'request', '--goal', 'ship', '--done', 'green', '--max-hours', '2',
                 '--scope', 'ticket-confirmation', 'assumption', 'sample')
        with self.assertRaises(ValueError):
            self.cli('unattended', 'create', '--evidence', 'D2')
        questions.record_chat_answer(self.panel, self.decisions, 'D2', 'A', 'chat')
        self.cli('unattended', 'create', '--evidence', 'D2')
        self.assertEqual(json.loads(self.cli('unattended', 'status'))['version']['goal'], 'ship')
        for i, (category, status, flags) in enumerate((
                ('ticket-confirmation', 'proxy-confirmed', ['--match', 'green ← 「ship」 chat']),
                ('assumption', 'assumed', ['--assume-class', 'test', '--revert', 'Beta']),
                ('sample', 'prototype-decided', ['--sample', 'example.html'])), 3):
            self.cli('ask', '--category', category, *flags)
            path = self.decisions / f'D{i}.md'
            self.assertIn(f'- status: {status}', path.read_text())
            self.assertEqual(delegated_record_problems(path, status)[0], [])
        review = self.cli('unattended', 'review')
        self.assertIn('D3', review)
        self.assertNotIn('D4', review)
        self.cli('unattended', 'close', '--reason', 'quota')
        self.assertIsNone(json.loads(self.cli('unattended', 'status'))['version'])
        with self.assertRaises(ValueError):
            self.cli('unattended', 'create', '--evidence', 'D2')
        self.cli('ask', '--category', 'ticket-confirmation', '--authority', 'Spec')
        self.assertIn('D6', ask.pending(self.root, 'sid'))

    def test_spec_review_must_match_ticket(self):
        self.votes(['human'] * 4)
        spec = self.root / 'spec.md'
        spec.write_text('no reason')
        args = ('ask', '--category', 'spec-confirmation', '--ticket', '42', '--spec', str(spec))
        with patch.dict(sys.modules, lat_ledger=unittest.mock.Mock()) as modules:
            ledger = modules['lat_ledger']
            row = dict(stage='spec-review', status='done', ticket='43')
            ledger.read.return_value = dict(items=[row])
            with self.assertRaisesRegex(ValueError, 'spec-review'):
                self.cli(*args)
            row['ticket'] = '42'
            self.cli(*args)
            row['status'] = 'open'
            spec.write_text('- skip-review: one module, no format changes')
            self.cli(*args)
        self.assertEqual(len(ask.pending(self.root, 'sid')), 2)
