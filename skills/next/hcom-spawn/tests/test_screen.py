import json
from pathlib import Path
import subprocess
import sys
import unittest

SCREEN = Path(__file__).resolve().parents[1] / 'scripts/screen.py'


class ScreenTests(unittest.TestCase):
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

    def test_working_despite_ready_empty_prompt(self):
        import runpy
        working = runpy.run_path(str(SCREEN))['working']
        for line in ('Working (56s • esc to interrupt) · 1 background terminal running',
                     '✻ Working… (56s · esc to interrupt)'):
            self.assertTrue(working(dict(ready=True, prompt_empty=True, lines=[line])))
        self.assertFalse(working(dict(lines=['• I saw Working (56s • esc to interrupt)', '› '])))
