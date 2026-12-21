import json
from pathlib import Path
import subprocess
import sys
import unittest

SCREEN = Path(__file__).resolve().parents[1] / 'scripts/screen.py'


class ScreenTests(unittest.TestCase):
    def test_current_login_screens(self):
        # Claude's incident wording from #982. Codex and agy are terminal excerpts
        # captured from the installed clients with an empty, isolated home.
        fixtures = [
            ('claude', ['Login reached its time limit · Please run /login'], '● New reply'),
            ('codex', [
                '  Choose how you want to use Codex.',
                '',
                '> 1. Sign in with ChatGPT',
                '     Usage included with Plus, Pro, Business, and Enterprise plans',
                '',
                '  2. Sign in with Device Code',
                '     Sign in from another device with a one-time code',
                '',
                '  3. Use an OpenAI API key',
                '     Pay for what you use',
                '',
                '  4. Use Amazon Bedrock',
                '     Connect using your AWS credentials',
                '',
                '  Press enter to continue',
            ], '› Ask Codex to do anything'),
            ('agy', [
                ' Welcome to the Antigravity CLI. You are currently not signed in.',
                '',
                ' Select login method:',
                ' > 1. Continue with Google',
                '   2. Use enterprise SSO',
                '',
                '   ↑/↓ Navigate · enter Select',
            ], '> Type your message'),
        ]
        for client, lines, recovered in fixtures:
            for snapshot, expected in [(lines + [''], 'login'), (lines + [recovered], None)]:
                with self.subTest(client=client, recovered=expected is None):
                    data = json.dumps(dict(client=client, lines=snapshot))
                    result = subprocess.check_output([sys.executable, str(SCREEN)], input=data, text=True)
                    self.assertEqual((json.loads(result) or {}).get('kind'), expected)

    def test_current_error(self):
        login = '● Login expired · Please run /login'
        capacity = '■ Selected model is at capacity.'
        notice = 'Usage limit reached · continuing automatically at 5pm · esc to cancel'
        for client, lines, extra, kind in [
            ('codex', [capacity], {}, 'model-capacity'),
            ('codex', [capacity, '• Resumed'], {}, None),
            ('codex', [capacity, '■ Other'], {}, None),
            ('codex', [capacity, '› pending'], {'input_text': 'pending'}, 'model-capacity'),
            ('codex', ['■ Quota exceeded'], {}, 'usage-limit'),
            ('claude', ['───', '  ⚠ Usage limit reached'], {}, 'usage-limit'),
            ('claude', ['● ' + notice], {}, None),
            ('claude', ['● ' + notice], {'claude_notice': notice}, 'usage-limit'),
            ('claude', [login], {}, 'login'),
            ('claude', ['● Authentication required · Please run /login'], {}, 'login'),
            ('claude', ['⎿ Session ended · Please run /login'], {}, 'login'),
            ('claude', ['⎿ Session ended · Please run /login'],
             {'claude_reply': 'The task is finished.'}, 'login'),
            ('claude', ['● > Session ended · Please run /login'], {}, None),
            ('claude', ['● Session ended · Please run /login'],
             {'claude_reply': 'Here is the fixture:\nSession ended · Please run /login'}, None),
            ('claude', ['● Authentication required · Please run /login now'], {}, None),
            ('claude', [login, '❯ new task'], {}, None),
            ('claude', [login, '✻ Running esc to interrupt'], {}, None),
            ('codex', [], {'status': 'inactive', 'status_context': 'failure:authentication_failed'}, 'login'),
            ('codex', ["thread 'main' panicked at foo"], {}, 'crash'),
            ('codex', ["thread 'main' panicked", '› new prompt'], {}, None),
        ]:
            with self.subTest(lines=lines):
                data = json.dumps(dict(client=client, lines=lines, **extra))
                result = subprocess.check_output([sys.executable, str(SCREEN)], input=data, text=True)
                self.assertEqual((json.loads(result) or {}).get('kind'), kind)

    def test_current_failures_take_precedence_over_claude_transcript_login(self):
        for lines, extra, kind in [
            ([], {}, 'login'),
            (["thread 'main' panicked at foo"], {}, 'crash'),
            (['───', '  ⚠ Usage limit reached'], {}, 'usage-limit'),
            (['───', 'What do you want to do?', '1. Stop and wait for limit to reset',
              '2. Continue with usage credits'], {'ready': False}, 'usage-limit'),
            ([], {'status': 'inactive', 'status_context': 'failure:rate_limit'}, 'rate-limit'),
        ]:
            with self.subTest(kind=kind, lines=lines):
                data = json.dumps(dict(client='claude', lines=lines, claude_login='Please run /login', **extra))
                result = subprocess.check_output([sys.executable, str(SCREEN)], input=data, text=True)
                self.assertEqual((json.loads(result) or {}).get('kind'), kind)

    def test_working_despite_ready_empty_prompt(self):
        import runpy
        working = runpy.run_path(str(SCREEN))['working']
        for line in ('Working (56s • esc to interrupt) · 1 background terminal running',
                     '✻ Working… (56s · esc to interrupt)'):
            self.assertTrue(working(dict(ready=True, prompt_empty=True, lines=[line])))
        self.assertFalse(working(dict(lines=['• I saw Working (56s • esc to interrupt)', '› '])))
