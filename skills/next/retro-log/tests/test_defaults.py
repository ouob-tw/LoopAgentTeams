import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

CLI = Path(__file__).resolve().parents[1] / 'scripts/retro-log.py'


class Defaults(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        self.env = dict(HOME=tmp.name, PATH=os.environ['PATH'], CODEX_THREAD_ID='session-a',
                        RETRO_BACKLOG_DIR=str(home / 'backlog'))
        self.cwd = home / 'feature'
        repo = home / 'project'
        for command in (['init', str(repo)], ['-C', str(repo), '-c', 'user.name=test',
                        '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'init'],
                        ['-C', str(repo), 'worktree', 'add', str(self.cwd)]):
            subprocess.run(['git', *command], env=self.env, check=True, capture_output=True)

    def cli(self, *args, ok=True):
        p = subprocess.run([sys.executable, CLI, *args], env=self.env, cwd=self.cwd,
                           capture_output=True, text=True)
        self.assertEqual(p.returncode == 0, ok, p.stderr)
        return p.stdout if ok else p.stderr

    def test_defaults_in_linked_worktree_and_overrides(self):
        self.cli('add', '--title', 'bug', '--description', 'lost', '--suggestion', 'save',
                 '--evidence', 'occurred')
        self.assertIn('+00:00 | project | codex | session-a | occurred', self.cli('show', '1'))
        self.env.pop('CODEX_THREAD_ID')
        self.env['CLAUDE_CODE_SESSION_ID'] = 'session-b'
        self.cli('occur', '1', '--evidence', 'again')
        self.assertIn('project | claude | session-b', self.cli('show', '1'))
        self.cli('occur', '1', '--client', 'codex', '--session', 'imported', '--project', 'another',
                 '--time', '2026-01-01T00:00:00Z', '--evidence', 'old')
        self.assertIn('another | codex | imported', self.cli('show', '1'))

    def test_summary_tracks_session_and_ranks_ready_entries(self):
        for n in range(4):
            self.cli('add', '--title', f'issue {n}', '--description', 'lost', '--suggestion', 'save',
                     '--evidence', 'example', '--severe', 'data loss')
        self.env['CODEX_THREAD_ID'] = 'session-b'
        self.cli('occur', '2', '--evidence', 'again')
        result = self.cli('list', '--summary', '--issue', 'org/repo#3')
        for part in ('本次寫入', '開 issue：org/repo#3', '新開：無', '併入舊條目：retro #2',
                     '拿不準：無', '略過：無', '未列入選單：無', '沒勾：無', '可處理前三名',
                     '1. retro #2', '3. retro', '推薦先做**：retro #2'):
            self.assertIn(part, result)
        self.assertNotIn('4. retro', result)
