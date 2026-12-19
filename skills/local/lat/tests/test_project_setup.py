"""Exercise the activation CLI in an isolated Git repository with a strict gh fake."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

CLI = Path(__file__).resolve().parents[1] / 'scripts/lat.py'


class ProjectSetup(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='lat-setup-')
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        self.root = home / 'repo'
        self.root.mkdir()
        self.docs = self.root / 'docs/agents'
        self.tracker = self.docs / 'issue-tracker.md'
        self.env = dict(HOME=tmp.name, XDG_STATE_HOME=tmp.name, CODEX_THREAD_ID='setup',
                        PATH=f"{home}:{os.environ['PATH']}", GIT_CONFIG_NOSYSTEM='1')
        gh = home / 'gh'
        gh.write_text(f'#!{sys.executable}\n' + """
import os
import sys

args = sys.argv[1:]
assert len(args) == 6 and args[:3] == ['api', '--hostname', 'github.com'], args
assert args[4:] == ['--jq', '.visibility'], args
repo = args[3]
assert repo in ('repos/acme/app', 'repos/acme/app-work'), args
result = os.environ['WORK' if repo.endswith('-work') else 'ORIGIN']
if result == 'MISSING':
    sys.exit('gh: Not Found (HTTP 404)')
if result == 'ERROR':
    sys.exit('gh: connection failed')
print(result.lower())
""")
        gh.chmod(0o755)

    def git(self, *args):
        return subprocess.run(['git', *args], cwd=self.root, env=self.env, check=True,
                              text=True, capture_output=True).stdout

    def init(self, origin=None, work=None, url='https://github.com/acme/app.git'):
        self.git('init', '-q')
        if origin:
            self.git('remote', 'add', 'origin', url)
            self.env.update(ORIGIN=origin, WORK=work or 'ERROR')

    def cli(self, action='activate', *args):
        return subprocess.run([sys.executable, CLI, 'session', action, *args], cwd=self.root,
                              env=self.env, check=True, text=True, capture_output=True)

    def test_private_github_uses_origin(self):
        self.init('PRIVATE')
        result = self.cli()
        self.assertIn('docs/agents/issue-tracker.md', result.stderr)
        self.assertIn('gh issue create -R acme/app', self.tracker.read_text())
        self.assertEqual(self.git('rev-list', '--all'), '')

    def test_public_github_with_private_work_uses_work(self):
        self.init('PUBLIC', 'PRIVATE', 'git@github.com:acme/app.git')
        self.cli()
        self.assertIn('gh issue create -R acme/app-work', self.tracker.read_text())

    def test_public_github_without_private_work_creates_pending_decision(self):
        self.init('PUBLIC', 'MISSING')
        result = self.cli()
        self.assertFalse(self.docs.exists())
        self.assertIn('DECIDE: D1 r1', result.stderr)
        decision = self.root / '.lat/decisions/D1.md'
        self.assertIn('- status: pending', decision.read_text())
        self.assertIn('acme/app-work', decision.read_text())
        self.assertEqual(self.git('remote'), 'origin\n')

    def test_legacy_activation_publishes_pending_decision(self):
        self.init('PUBLIC', 'MISSING')
        legacy = self.root.parent / '.agents/skills/lat-legacy/scripts/lat-session.py'
        legacy.parent.mkdir(parents=True)
        legacy.write_text('import sys\nassert sys.argv[1] == "activate"\n')
        result = self.cli('activate', '--legacy')
        self.assertIn('DECIDE: D1 r1', result.stderr)
        self.assertFalse(self.tracker.exists())

    def test_public_work_does_not_receive_tracker(self):
        self.init('PUBLIC', 'PUBLIC')
        self.assertIn('DECIDE: D1 r1', self.cli().stderr)
        self.assertFalse(self.tracker.exists())

    def test_lookup_error_does_not_open_decision(self):
        self.init('PUBLIC', 'ERROR')
        self.assertIn('could not verify', self.cli().stderr)
        self.assertFalse(self.tracker.exists())
        self.assertFalse(list(self.root.glob('.lat/decisions/D*.md')))

    def test_no_remote_uses_local_markdown_without_activation(self):
        self.init()
        self.cli('setup-project')
        self.assertIn('Local Markdown', self.tracker.read_text())
        self.assertFalse((self.root / '.lat').exists())
        self.assertTrue((self.root / 'CLAUDE.md').exists())

    def test_existing_tracker_leaves_workspace_settings_alone(self):
        self.init()
        self.docs.mkdir(parents=True)
        self.tracker.write_text('keep')
        self.cli()
        self.assertEqual(self.tracker.read_text(), 'keep')
        self.assertFalse((self.docs / 'domain.md').exists())

    def test_existing_claude_block_and_other_docs_are_preserved(self):
        self.init()
        self.docs.mkdir(parents=True)
        domain = self.docs / 'domain.md'
        domain.write_text('keep')
        claude = self.root / 'CLAUDE.md'
        claude.write_text('## Agent skills\n\nkeep\n')
        self.cli()
        self.assertEqual(domain.read_text(), 'keep')
        self.assertEqual(claude.read_text(), '## Agent skills\n\nkeep\n')
        self.assertTrue(self.tracker.exists())

    def test_existing_agents_instructions_keep_original_bytes(self):
        self.init()
        instructions = self.root / 'AGENTS.md'
        instructions.write_bytes(b'# Rules\r\n  keep  ')
        self.cli()
        self.assertTrue(instructions.read_bytes().startswith(b'# Rules\r\n  keep  \n\n## Agent skills'))
        self.assertFalse((self.root / 'CLAUDE.md').exists())

    def test_non_git_directory_gets_no_project_settings(self):
        self.cli()
        self.assertFalse(self.docs.exists())
        self.assertFalse((self.root / 'CLAUDE.md').exists())


if __name__ == '__main__':
    unittest.main()
