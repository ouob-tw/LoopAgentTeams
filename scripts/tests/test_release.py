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


    def bind(self, branch, legacy=('7100 port',), more=''):
        """Move the project to [branch_targets], with `branch` shipping to the production site."""
        self.write('.lat/preauth.toml', f"""version = 1
integration_branch = "dev"
[sites.prod]
url = "https://prod.example"
production = true
deploy = "true {{commit}}"
rollback = "true {{commit}}"
legacy_targets = {json.dumps(list(legacy))}
[branch_targets.{branch}]
auto_merge = false
auto_push = false
auto_deploy = false
site = "prod"
require_full_suite = true
{more}""")

    def past(self, *entries):
        self.write('.lat/deploy-history.jsonl', ''.join(json.dumps(entry) + '\n' for entry in entries))

    def push(self, commit, branch):
        self.git('push', '-qf', 'origin', f'{commit}:refs/heads/{branch}')

    def refused(self, reason, *args, **env):
        result = self.release(*args, **env)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(reason, result.stderr)

    def test_the_release_branch_is_the_one_bound_to_the_production_site(self):
        first = self.version('one')
        self.push(first, 'main')
        for branch in ('preview', 'main'):  # LoopAgentTeams, Morari
            with self.subTest(branch):
                self.bind(branch)
                tip = self.version(f'{branch}-tip')
                self.push(tip, branch)
                ahead = self.version(f'{branch}-ahead')
                self.assertIn(f'release branch: {branch}', self.ran('status'))
                for commit in (first, ahead):
                    self.refused(f'not the tip of the remote `{branch}`', 'publish', '--commit', commit)
                self.ran('publish')
                self.assertEqual(self.running(), (f'{branch}-tip',) * 3)
                self.switch(False)
                self.git('commit', '-qam', 'off')
                self.refused('is off', 'publish', '--commit', tip)
                self.switch(True)
                self.git('commit', '-qam', 'on')

    def test_a_preview_without_the_hotfix_on_main_is_not_published(self):
        self.bind('preview')
        old = self.version('one')
        self.push(old, 'main')
        self.push(old, 'preview')
        self.git('switch', '-qc', 'hotfix/1-x')
        fix = self.version('fix')
        self.git('switch', '-q', 'dev')
        self.push(fix, 'main')
        self.refused('does not contain the latest remote `main`', 'publish')
        self.refused('--hotfix', 'publish', '--commit', fix)
        self.refused('--hotfix', 'publish', '--commit', fix, LAT_RELEASE_MODE='hotfix')  # not from `do`
        self.refused('--hotfix', 'publish', '--commit', fix, LAT_RELEASE_COMMIT=fix, LAT_RELEASE_MODE='normal')
        self.refused('not the tip of the remote `main`', 'publish', '--commit', old, LAT_RELEASE_COMMIT=old,
                     LAT_RELEASE_MODE='hotfix')
        self.assertFalse(self.releases.exists())
        self.ran('publish', '--commit', fix, LAT_RELEASE_COMMIT=fix, LAT_RELEASE_MODE='hotfix')
        self.assertEqual(self.running(), ('fix',) * 3)
        done = dict(action='deploy', site='prod', result='succeeded', partial=False)
        # The preview before the hotfix is not in it, and is still what to go back to.
        self.past(dict(done, commit=old), dict(done, commit=fix))
        self.assertIn(f'rollback target: {old}', self.ran('status'))
        self.ran('rollback', '--commit', old)
        self.assertEqual(self.running(), ('one',) * 3)
        self.git('merge', '-q', '--no-edit', 'hotfix/1-x')
        self.push('dev', 'preview')
        self.ran('publish')
        self.assertEqual(self.running(), ('fix',) * 3)

    def test_after_a_diverging_hotfix_the_release_before_it_is_the_rollback_target(self):
        self.bind('preview')
        base = self.version('base')
        self.push(base, 'main')
        waiting = self.version('feature')
        self.push(waiting, 'preview')
        self.ran('publish')
        self.git('switch', '-qc', 'hotfix/1-x', base)
        fix = self.version('fix')
        self.git('switch', '-q', 'dev')
        self.push(fix, 'main')
        self.ran('publish', '--commit', fix, LAT_RELEASE_COMMIT=fix, LAT_RELEASE_MODE='hotfix')
        done = dict(action='deploy', site='prod', result='succeeded', partial=False)
        self.past(dict(done, commit=waiting), dict(done, commit=fix))
        self.assertIn(f'rollback target: {waiting}', self.ran('status'))
        self.ran('rollback', '--commit', waiting)
        self.assertEqual(self.running(), ('feature',) * 3)

    def test_only_full_deploys_to_the_production_site_may_be_rolled_back_to(self):
        names = ('new', 'legacy', 'null', 'missing', 'elsewhere', 'other-target', 'partial', 'old-partial',
                 'failed', 'old-failed', 'never')
        commits = {name: self.version(name) for name in names}
        self.push(self.version('now'), 'preview')
        self.push(commits['never'], 'main')
        new, old = dict(action='deploy', site='prod', result='succeeded', partial=False), dict(
            action='deploy-prod', target='7100 port', result='succeeded')
        entries = {'new': new, 'legacy': old, 'null': dict(old, target=None),
                   'missing': {key: value for key, value in old.items() if key != 'target'},
                   'elsewhere': dict(new, site='lat-preview'), 'other-target': dict(old, target='7110 port'),
                   'partial': dict(new, partial=True), 'old-partial': dict(old, partial=True),
                   'failed': dict(new, result='failed'), 'old-failed': dict(old, result='failed')}
        self.past(*(dict(entry, commit=commits[name][:12]) for name, entry in entries.items()))
        self.bind('preview')
        for on in (True, False):
            self.switch(on)
            self.git('commit', '-qam', f'switch {on}', '--allow-empty')
            for name in names[4:]:
                with self.subTest(name, source=on):
                    self.refused('was not released to production', 'rollback', '--commit', commits[name])
            for name in names[:4]:
                with self.subTest(name, source=on):
                    self.ran('rollback', '--commit', commits[name])
                    self.assertEqual((self.repo / 'board/build/index.js').read_text(), name)
        # With a second production site an entry without a target belongs to neither.
        self.bind('preview', more="""[sites.second]
url = "https://second.example"
production = true
deploy = "true {commit}"
rollback = "true {commit}"
""")
        self.refused('was not released to production', 'rollback', '--commit', commits['null'])
        self.ran('rollback', '--commit', commits['legacy'])

    def test_settings_that_do_not_say_what_ships_stop_the_release(self):
        self.push(self.version('one'), 'main')
        self.bind('preview', more="""[branch_targets.main]
auto_merge = false
auto_push = false
auto_deploy = false
site = "prod"
require_full_suite = true
""")
        self.refused('cannot tell which branch', 'publish')
        self.bind('preview', more='surprise = 1\n')
        self.refused('surprise', 'publish')
        self.write('.lat/preauth.toml', '[broken')
        self.refused('malformed TOML', 'publish')
        self.assertFalse(self.releases.exists())

    def test_a_production_site_without_a_branch_publishes_nothing_but_an_approved_hotfix(self):
        self.bind('preview')
        path = self.repo / '.lat/preauth.toml'
        path.write_text(path.read_text().replace('site = "prod"\nrequire_full_suite = true\n', ''))
        tip = self.version('one')
        self.push(tip, 'main')
        self.push(tip, 'preview')
        for args in ((), ('--commit', tip)):
            self.refused('no branch in [branch_targets] deploys to the production site', 'publish', *args)
        self.assertFalse(self.releases.exists())
        self.assertIn('release branch: none', self.ran('status'))
        self.ran('publish', '--commit', tip, LAT_RELEASE_COMMIT=tip, LAT_RELEASE_MODE='hotfix')

    def test_a_board_deployed_alone_goes_back_to_the_release_before_it(self):
        self.bind('preview')
        first = self.version('one')
        self.push(first, 'preview')
        self.push(first, 'main')
        self.ran('publish')
        self.switch(False)
        second = self.version('two')
        self.push(second, 'preview')
        subprocess.run(['bash', str(SCRIPT.parents[1] / 'board/scripts/deploy.sh')], check=True, capture_output=True,
                       env=dict(self.env, LAT_DEPLOY_COMMIT=second, LAT_DEPLOY_BOARD_DIR=str(self.repo / 'board')))
        self.assertEqual(self.running(), ('two', 'one', 'one'))
        done = dict(action='deploy', site='prod', result='succeeded', partial=False)
        self.past(dict(done, commit=first), dict(done, commit=second))
        self.assertIn(f'rollback target: {first}', self.ran('status'))
        self.switch(True)  # on again, before the next publish
        self.git('commit', '-qam', 'on')
        self.assertIn(f'rollback target: {first}', self.ran('status'))
        self.switch(False)
        self.git('commit', '-qam', 'off')
        self.ran('rollback', '--commit', first)
        self.assertEqual(self.running(), ('one',) * 3)


if __name__ == '__main__':
    unittest.main()
