"""The board's ledger view: what it shows and how often it asks git."""
import argparse
from collections import Counter
import contextlib
from datetime import datetime
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'herdr-panel'))
import ledger_view
from ledger_view import lat_ledger

import _journal


class LedgerView(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.workspace, self.project = self.root / 'workspace', self.root / 'project'
        clean = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        env = patch.dict(os.environ, dict(clean, HOME=tmp.name, XDG_STATE_HOME=tmp.name,
                                          GIT_CONFIG_NOSYSTEM='1'), clear=True)
        env.start()
        self.addCleanup(env.stop)
        for repo in (self.workspace, self.project):
            subprocess.run(['git', 'init', '-q', '-b', 'main', str(repo)], check=True)
            self.git(repo, 'commit', '--allow-empty', '-qm', f'base of {repo.name}')
        self.merged = self.git(self.project, 'rev-parse', 'HEAD')
        self.git(self.project, 'checkout', '-qb', 'work')
        self.git(self.project, 'commit', '--allow-empty', '-qm', 'not merged')
        self.unmerged = self.git(self.project, 'rev-parse', 'HEAD')
        self.git(self.project, 'checkout', '-q', 'main')

    def git(self, repo, *args):
        return subprocess.check_output(['git', '-C', str(repo), '-c', 'user.name=Test',
                                        '-c', 'user.email=t@example.org', *args], text=True).strip()

    def ledger(self, rows):
        """A ledger whose closed implementation rows are (worktree, commit), one ticket each."""
        with contextlib.redirect_stdout(io.StringIO()):
            path = Path(lat_ledger.activate(self.workspace, 'sid', 'orch', 'main')[1])
            with _journal.locked(path):
                tip, doc, _ = _journal.load(path)
                for number, (worktree, commit) in enumerate(rows, 1):
                    args = dict.fromkeys((key.replace('-', '_') for key in lat_ledger.CARD))
                    args.update(ticket=f'T{number}', agent='worker', stage='impl', depends=[], files=[],
                                evidence=['commit'], tiny=False, worktree=str(worktree))
                    with patch.object(lat_ledger, 'issue', return_value=None):
                        lat_ledger.add(doc, argparse.Namespace(**args))
                    doc['items'][-1].update(
                        status='done', evidence=dict(commit=[commit]),
                        history=[dict(action='done', at='2029-12-31T00:00:00+00:00')])
                _journal.append(path, tip, doc, 'add')
        return path

    def show(self, path):
        """(the view at a fixed time, git's questions about which checkout owns a path)."""
        asked = Counter()
        run_cli = ledger_view.run_cli

        def counted(command, **kwargs):
            if '--git-common-dir' in command:
                asked[command[command.index('-C') + 1]] += 1
            return run_cli(command, **kwargs)

        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                return cls(2030, 1, 1, tzinfo=tz)
        with patch.object(ledger_view, 'run_cli', counted), patch.object(ledger_view, 'datetime', Clock):
            return ledger_view.show(path), asked

    def test_rows_of_one_checkout_ask_git_for_its_owner_once(self):
        gone, outside = self.project / '.worktrees/gone', self.root / 'no-repo'
        path = self.ledger([(self.project, self.merged), (self.project, self.unmerged),
                            (gone, self.merged), (gone, self.unmerged),
                            (outside, self.merged), (outside, self.merged)])
        view, asked = self.show(path)
        self.assertEqual({t['key']: t['state'] for t in view['tickets']},
                         dict(T1='merged', T2='done', T3='merged', T4='done', T5='done', T6='done'))
        self.assertIn(str(self.project), asked)
        self.assertEqual(set(asked.values()), {1}, asked)
        with patch.object(ledger_view.Lookups, 'owner', lambda _, place: ledger_view.owning_checkout(place)):
            every_time, asked = self.show(path)
        self.assertGreater(max(asked.values()), 1)
        self.assertEqual(view, every_time)

    def test_the_next_read_asks_again(self):
        path = self.ledger([(self.project / '.worktrees/gone', self.unmerged)])
        self.assertEqual(self.show(path)[0]['tickets'][0]['state'], 'done')
        self.git(self.project, 'merge', '-q', '--ff-only', 'work')
        view, asked = self.show(path)
        self.assertEqual(view['tickets'][0]['state'], 'merged')
        self.assertEqual(asked[str(self.project)], 1)


if __name__ == '__main__':
    unittest.main()
