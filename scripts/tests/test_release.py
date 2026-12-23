"""scripts/release.py against a throwaway repository, bare remote, home and stand-in board: the
install, restart and bunx steps are fakes, so nothing on the host is touched."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'release.py'
BUNX = """#!{python}
import os, shutil, sys
from pathlib import Path
args = sys.argv[1:]
if os.environ.get('BUNX_FAILS'):
    sys.exit(1)
home = Path(os.environ['HOME'])
for name in args[args.index('--skill') + 1:args.index('--global')]:
    for place in ('.agents/skills', '.claude/skills', '.gemini/config/skills'):
        target = home / place / name
        shutil.rmtree(target, ignore_errors=True)
        shutil.copytree(next(Path(args[2]).glob('skills/*/' + name)), target)
"""


class Login(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()

    def log_message(self, *args):
        pass


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='release-test-'))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        server = ThreadingHTTPServer(('127.0.0.1', 0), Login)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        bin_dir = self.tmp / 'bin'
        bin_dir.mkdir()
        for name, text in (('bunx', BUNX.format(python=sys.executable)),
                           ('trash', '#!/bin/sh\nrm -rf "$@"\n')):
            (bin_dir / name).write_text(text)
            (bin_dir / name).chmod(0o755)
        self.releases = self.tmp / 'release'
        # Built from nothing: no XDG, session bus or Git variable of the host reaches the script.
        self.env = dict(
            PATH=f"{bin_dir}{os.pathsep}{os.environ['PATH']}", HOME=str(self.tmp / 'home'),
            TMPDIR=str(self.tmp), GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM='1',
            GIT_AUTHOR_NAME='t', GIT_AUTHOR_EMAIL='t@t', GIT_COMMITTER_NAME='t',
            GIT_COMMITTER_EMAIL='t@t', SUITE_GATE_STATE_DIR=str(self.tmp / 'gate'),
            LAT_RELEASE_DIR=str(self.releases), LAT_RELEASE_INSTALL='true',
            LAT_RELEASE_RESTART='true', LAT_DEPLOY_INSTALL='true', LAT_DEPLOY_RESTART='true',
            LAT_DEPLOY_UNIT='lat-board-release-test', LAT_DEPLOY_WAIT='5',
            LAT_DEPLOY_BUILD='mkdir -p "$LAT_BOARD_BUILD_DIR" && cp source.txt "$LAT_BOARD_BUILD_DIR/index.js"',
            PORT=str(server.server_port))
        (self.tmp / 'home').mkdir()
        self.remote = self.tmp / 'remote.git'
        self.repo = self.tmp / 'repo'
        self.repo.mkdir()
        self.git('init', '-q', '--bare', str(self.remote))
        self.git('init', '-q', '-b', 'dev')
        self.git('remote', 'add', 'origin', str(self.remote))
        self.write('.gitignore', '.lat/\nboard/build*/\n__pycache__/\n')
        self.switch(True)

    def git(self, *args):
        return subprocess.run(['git', *args], cwd=self.repo, env=self.env, check=True,
                              capture_output=True, text=True).stdout.strip()

    def write(self, rel, text):
        path = self.repo / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def switch(self, on):
        self.write('.suite-gate.json', json.dumps(
            {'integration_branch': 'dev', 'full_suites': [{'command': 'true', 'cwd': '.'}], 'release_flow': {
                'integration': 'dev', 'preview': 'preview', 'production': 'main',
                'production_source': on}}))

    def version(self, text):
        """Commit a version of all three parts on dev."""
        self.write('board/source.txt', text)
        self.write('board/hooks/board-ask.py', f'# {text}\n')
        self.write('skills/local/alpha/SKILL.md',
                   f'---\nname: alpha\ndescription: {text}\n---\n')
        self.git('add', '-A')
        self.git('commit', '-qm', text)
        return self.git('rev-parse', 'HEAD')

    def to_main(self):
        self.git('push', '-q', 'origin', 'dev:main')

    def release(self, *args, **env):
        return subprocess.run([sys.executable, str(SCRIPT), *args, '--workspace', str(self.repo)],
                              env=dict(self.env, **env), capture_output=True, text=True)

    def ran(self, *args, **env):
        result = self.release(*args, **env)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result.stdout

    def running(self):
        """What each of the three parts holds on the host."""
        return ((self.repo / 'board/build/index.js').read_text(),
                (self.tmp / 'home/.agents/skills/alpha/SKILL.md').read_text().split('description: ')[1].split()[0],
                (self.releases / 'current/board/hooks/board-ask.py').read_text().split()[1])

    def test_host_files_move_only_with_a_release_and_the_checkout_is_left_alone(self):
        self.version('one')
        self.to_main()
        self.ran('publish')
        self.assertEqual(self.running(), ('one', 'one', 'one'))
        self.version('two')  # merged into dev, not released
        self.write('board/source.txt', 'uncommitted')
        before = self.git('status', '--porcelain'), self.git('branch', '--show-current')
        self.assertEqual(self.running(), ('one', 'one', 'one'))
        refused = self.release('publish', '--commit', 'HEAD')
        self.assertEqual(refused.returncode, 1, refused.stdout)
        self.assertEqual((self.git('status', '--porcelain'), self.git('branch', '--show-current')), before)
        self.git('checkout', '-q', 'board/source.txt')
        self.to_main()
        self.ran('publish')
        self.assertEqual(self.running(), ('two', 'two', 'two'))
        self.assertEqual(len(self.git('worktree', 'list').splitlines()), 1)

    def test_the_three_parts_roll_back_together_and_a_failure_names_each(self):
        first = self.version('one')
        self.to_main()
        self.ran('publish')
        second = self.version('two')
        self.to_main()
        self.ran('publish')
        self.assertIn(f'rollback target: {first}', self.ran('status'))
        failed = self.release('rollback', '--commit', first, BUNX_FAILS='1')
        self.assertEqual(failed.returncode, 1, failed.stdout)
        self.assertIn('failed at the host skills', failed.stdout)
        self.assertIn(f'host files: {first}', failed.stdout)
        self.assertIn(f'host skills: partly installed: was {second}, installing {first}', failed.stdout)
        self.assertIn(f'board: {second}', failed.stdout)
        self.assertIn(f'rollback target: {first}', self.ran('status'))
        self.ran('rollback', '--commit', first)
        self.assertEqual(self.running(), ('one', 'one', 'one'))

    def test_the_first_release_rolls_back_to_the_last_production_deploy(self):
        first = self.version('one')  # deployed from dev before the switch
        self.write('.lat/deploy-history.jsonl', json.dumps(
            dict(action='deploy-prod', commit=first, result='succeeded')) + '\n')
        self.version('two')
        self.to_main()
        self.ran('publish')
        self.assertIn(f'rollback target: {first}', self.ran('status'))
        never = self.version('never released')
        self.assertEqual(self.release('rollback', '--commit', never).returncode, 1)
        self.ran('rollback', '--commit', first)
        self.assertEqual(self.running(), ('one', 'one', 'one'))

    def test_with_the_switch_off_only_the_board_goes_back(self):
        self.switch(False)
        first = self.version('one')
        self.to_main()
        self.assertEqual(self.release('publish').returncode, 1)
        self.ran('rollback', '--commit', first)
        self.assertEqual((self.repo / 'board/build/index.js').read_text(), 'one')
        self.assertFalse(self.releases.exists())
        self.assertFalse((self.tmp / 'home/.agents').exists())


    def test_the_host_folder_is_a_link_to_versions_and_only_the_previous_is_kept(self):
        commits = []
        for text in ('one', 'two', 'three'):
            commits.append(self.version(text))
            self.to_main()
            self.ran('publish')
        current = self.releases / 'current'
        self.assertTrue(current.is_symlink())
        self.assertEqual(current.resolve().name, commits[2])
        self.assertEqual(sorted(path.name for path in (self.releases / 'versions').iterdir()),
                         sorted(commits[1:]))
        self.ran('publish')  # again: the running version stays where it is
        self.assertEqual(sorted(path.name for path in (self.releases / 'versions').iterdir()),
                         sorted(commits[1:]))

    def test_the_installers_write_the_fixed_path_not_the_version_behind_it(self):
        repo = SCRIPT.parents[1]
        current = self.tmp / 'current'
        current.symlink_to(repo)
        code = ("import importlib.util, sys\n"
                "from pathlib import Path\n"
                "def load(rel, name):\n"
                f"    spec = importlib.util.spec_from_file_location(name, Path({str(current)!r}) / rel)\n"
                "    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)\n"
                "    return module\n"
                "gate = load('skills/local/three-tier-testing/scripts/suite-gate.py', 'g')\n"
                "print(gate.unit_texts(Path('/r'), 'uv')[0])\n"
                "print(load('scripts/install-agent-restore.py', 'i').SCRIPT)\n"
                "print(load('board/hooks/board-ask.py', 'b').HOOK_COMMAND['claude'])\n")
        out = subprocess.run([sys.executable, '-c', code], env=self.env, check=True,
                             capture_output=True, text=True).stdout
        for rel in ('skills/local/three-tier-testing/scripts/suite-gate.py',
                    'scripts/lat-agent-restore', 'board/hooks/board-ask.py'):
            self.assertIn(str(current / rel), out)

    def installed(self):
        return self.tmp / 'home/.agents/skills/alpha/SKILL.md'

    def test_a_skill_changed_on_the_host_stops_the_release_until_kept_or_replaced(self):
        first = self.version('one')
        self.to_main()
        self.ran('publish')
        self.installed().write_text('the user\'s own edit\n')
        second = self.version('two')
        self.to_main()
        for args in (('publish',), ('rollback', '--commit', first)):
            stopped = self.release(*args)
            self.assertEqual(stopped.returncode, 1, stopped.stdout)
            self.assertIn('alpha', stopped.stderr)
            self.assertEqual((self.installed().read_text(), self.releases.joinpath('current').resolve().name,
                              (self.repo / 'board/build/index.js').read_text()),
                             ('the user\'s own edit\n', first, 'one'))
        self.ran('publish', '--keep-skill', 'alpha')
        self.assertEqual(self.installed().read_text(), 'the user\'s own edit\n')
        self.assertEqual(self.releases.joinpath('current').resolve().name, second)
        self.ran('publish', '--replace-skill', 'alpha')
        self.assertIn('description: two', self.installed().read_text())

    def test_the_first_release_compares_with_the_last_install_host(self):
        first = self.version('one')
        self.installed().parent.mkdir(parents=True)
        self.installed().write_text((self.repo / 'skills/local/alpha/SKILL.md').read_text())
        self.write('.lat/v2/preauth-records/s-r1.jsonl', json.dumps(dict(
            at='2026-12-01T00:00:00+00:00', action='install-host', commit=first,
            result='succeeded')) + '\n')
        self.version('two')
        self.to_main()
        self.ran('publish')
        self.assertIn('description: two', self.installed().read_text())

    def test_a_release_from_a_linked_worktree_is_refused(self):
        self.version('one')
        self.to_main()
        linked = self.tmp / 'linked'
        self.git('worktree', 'add', '-q', '--detach', str(linked))
        result = subprocess.run([sys.executable, str(SCRIPT), 'publish'], cwd=linked, env=self.env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn('main checkout', result.stderr)
        self.assertFalse(self.releases.joinpath('current').exists())

    def test_after_a_board_failure_the_rollback_target_is_the_last_full_release(self):
        first = self.version('one')
        self.to_main()
        self.ran('publish')
        second = self.version('two')
        self.to_main()
        self.ran('publish')
        third = self.version('three')
        self.to_main()
        failed = self.release('publish', LAT_DEPLOY_BUILD='false')
        self.assertEqual(failed.returncode, 1, failed.stdout)
        self.assertIn(f'rollback target: {second}', self.ran('status'))

    def test_a_kept_skill_is_named_and_an_edit_made_meanwhile_is_not_overwritten(self):
        self.version('one')
        self.to_main()
        self.ran('publish')
        self.installed().write_text('kept\n')
        self.version('two')
        self.to_main()
        self.assertIn('except alpha (kept', self.ran('publish', '--keep-skill', 'alpha'))
        self.assertIn('except alpha (kept', self.ran('status'))
        self.ran('publish', '--replace-skill', 'alpha')
        self.assertNotIn('except', self.ran('status'))
        third = self.version('three')
        self.to_main()
        # The user edits while the host files are being installed, after the first comparison.
        late = self.release('publish', LAT_RELEASE_INSTALL=f'echo late > {self.installed()}')
        self.assertEqual(late.returncode, 1, late.stdout)
        self.assertIn('alpha', late.stdout)
        self.assertEqual(self.installed().read_text(), 'late\n')

    def test_the_release_carries_only_the_commit_do_approved(self):
        first = self.version('one')
        self.to_main()
        proof = self.tmp / 'proof'
        refused = self.release('publish', LAT_RELEASE_COMMIT='0' * 40, LAT_RELEASE_PROOF=str(proof))
        self.assertEqual(refused.returncode, 1, refused.stdout)
        self.assertFalse(proof.exists())
        self.ran('publish', LAT_RELEASE_COMMIT=first, LAT_RELEASE_PROOF=str(proof))
        self.assertEqual(proof.read_text().split(), [first])

if __name__ == '__main__':
    unittest.main()
