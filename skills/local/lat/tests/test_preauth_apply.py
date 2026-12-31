"""lat-preauth-apply.py (ouob-tw/LoopAgentTeams-work#1155) as its own process, against the real board write and the real
`preauth grant`. A process stops at a named step until the test lets it go on, and the test sees in /proc/locks that
another one waits for the lock, so no order here depends on time."""
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import tomllib
import unittest

from test_preauth import SCRIPTS, SESSION, git
from test_release_flow import ReleaseCase

PANEL = SCRIPTS.parent / 'herdr-panel'
APPLY, BOARD, LAT = SCRIPTS / 'lat-preauth-apply.py', PANEL / 'lat_panel.py', SCRIPTS / 'lat.py'
# argv: a script, then `module.function` and before|after (or `-`), then the script's own arguments.
STOP_AT = """
import importlib, runpy, sys
script, step, when = sys.argv[1:4]
sys.path[:0] = sys.argv[4:6]
if step != '-':
    module, name = step.split('.')
    module = importlib.import_module(module)
    real = getattr(module, name)
    def stop():
        print('stopped', flush=True)
        sys.stdin.readline()
    def stepped(*args, **kwargs):
        setattr(module, name, real)  # Only the first call stops.
        if when == 'before':
            stop()
        result = real(*args, **kwargs)
        if when == 'after':
            stop()
        return result
    setattr(module, name, stepped)
sys.argv = [script, *sys.argv[6:]]
main = importlib.import_module(script.rsplit('/', 1)[1][:-3]).main
sys.exit(main())
"""
OLD_LAT = '''version = 1
integration_branch = "dev"

[actions.push]
branches = ["dev", "preview"]
allow = true

[actions.deploy-prod]
allow = true
target = "7100 port"
rollback = "redeploy the last commit"

[actions.install-host]
allow = true

[spend]
per_case_usd = 1.0
'''
NEW_LAT = '''version = 1
integration_branch = "dev"

[sites.lat-preview]
url = "https://lat-preview.example"
production = false
deploy = "bash board/scripts/deploy-preview.sh {commit}"
rollback = "bash board/scripts/deploy-preview.sh {commit}"

[sites.lat-prod]
url = "https://lat.example"
production = true
deploy = "LAT_DEPLOY_COMMIT={commit} bash board/scripts/deploy.sh"
deploy_source = "uv run --no-project python scripts/release.py publish --commit {commit}"
rollback = "LAT_DEPLOY_COMMIT={commit} bash board/scripts/deploy.sh"
rollback_source = "uv run --no-project python scripts/release.py rollback --commit {commit}"
legacy_targets = ["7100 port"]

[branch_targets.dev]
site = "lat-preview"
require_full_suite = false
auto_merge = true
auto_push = true
auto_deploy = true

[branch_targets.preview]
site = "lat-prod"
require_full_suite = true
auto_merge = false
auto_push = true
auto_deploy = true

[branch_targets.main]
auto_merge = false
auto_push = false
auto_deploy = false

[actions.install-host]
allow = true

[spend]
per_case_usd = 1.0
'''
OLD_MORARI = '''integration_branch = "dev"

[actions.deploy-test]
allow = true
target = "測試站"
worktree = ".worktrees/review-site"
rollback = "scripts/review-site.sh"

[actions.deploy-prod]
rollback = "docs/deploy.md 的 Rollback 一節"
runbook = "docs/deploy.md"
'''
NEW_MORARI = '''integration_branch = "dev"

[sites.test]
url = "https://test.example"
production = false
worktree = ".worktrees/review-site"
deploy = "git checkout --detach {commit} && bash scripts/review-site.sh rebuild"
rollback = "git checkout --detach {commit} && bash scripts/review-site.sh rebuild"

[sites.preview]
url = "https://preview.example"
production = false
deploy = "SITE_HOME=/srv/preview bash scripts/preview-site.sh update {commit}"
rollback = '[ "$(tail -n 1 /srv/preview/good)" = {commit} ] && bash scripts/preview-site.sh rollback'

[sites.prod]
url = "https://prod.example"
production = true
deploy_mode = "runbook"
runbook = "docs/deploy.md"
rollback = "docs/deploy.md 的 Rollback 一節"
services = ["app", "agent"]

[branch_targets.dev]
site = "test"
require_full_suite = false
auto_merge = true
auto_push = true
auto_deploy = true

[branch_targets.preview]
site = "preview"
require_full_suite = true
auto_merge = false
auto_push = false
auto_deploy = true

[branch_targets.main]
site = "prod"
require_full_suite = true
auto_merge = false
auto_push = false
auto_deploy = false
'''


def digest(raw):
    return sha256(raw).hexdigest()


class ApplyCase(ReleaseCase):
    def setUp(self):
        super().setUp()
        self.lock = self.project_file.with_name('.preauth.toml.lock')
        self.old = self.present(OLD_LAT)
        self.candidate = self.root / 'new.toml'
        self.write(self.candidate, NEW_LAT)

    def present(self, text):
        self.write(self.project_file, text)
        return self.project_file.read_bytes()

    def start(self, script, *args, stop='-', when='before'):
        env = dict(HOME=str(self.root / 'home'), XDG_CONFIG_HOME=str(self.config), XDG_STATE_HOME=str(self.root / 'state'),
                   CLAUDE_CODE_SESSION_ID=SESSION, SUITE_GATE_STATE_DIR=str(self.gate_state), GIT_CONFIG_NOSYSTEM='1',
                   GIT_CONFIG_GLOBAL=os.devnull, PATH=f'{self.bin}:{os.environ["PATH"]}')
        process = subprocess.Popen([sys.executable, '-c', STOP_AT, str(script), stop, when, str(SCRIPTS), str(PANEL),
                                    *map(str, args)], cwd=self.repo, env=env, text=True, stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(self.end, process)
        if stop != '-':
            self.assertEqual(process.stdout.readline(), 'stopped\n', process.poll())
        return process

    def end(self, process):
        if process.poll() is None:
            process.kill()
            process.communicate()

    def finish(self, process):
        """Let a stopped process go on; its exit status and output."""
        out, err = process.communicate('\n', timeout=60)
        return process.returncode, out, err

    def result(self, process, status):
        code, out, err = self.finish(process)
        found = json.loads(out)
        self.assertEqual((found['status'], code), (status, 0 if status == 'applied' else 1), out + err)
        return found

    def apply(self, expected=None, **kwargs):
        return self.start(APPLY, '--workspace', self.repo, '--candidate', self.candidate, '--expected-sha256',
                          expected or digest(self.old), **kwargs)

    def save(self, changes, seen=None, **kwargs):
        """The board's own save of the project layer."""
        return self.start(BOARD, 'board', 'preauth-write', '--layer', 'project', '--workspace', self.repo,
                          '--expected-sha256', digest(seen or self.old), '--changes', json.dumps(changes), **kwargs)

    def grant(self, action, allow='false', **kwargs):
        self.decision('D-1', [f'- grant: project {action} allow={allow}'])
        return self.start(LAT, 'preauth', 'grant', '--layer', 'project', '--action', action, '--allow', allow,
                          '--source', 'D-1', **kwargs)

    def waits(self, process):
        """Returns once the kernel shows the process waiting for exactly the project's settings lock."""
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            self.assertIsNone(process.poll(), 'it ended instead of waiting for the lock')
            waiting = re.search(rf'^\d+: -> FLOCK .* {process.pid} ', Path('/proc/locks').read_text(), re.M)
            if waiting and any(os.path.realpath(fd) == str(self.lock) for fd in Path(f'/proc/{process.pid}/fd').iterdir()):
                return
            os.sched_yield()
        self.fail('it never waited for the settings lock')

    def bytes(self):
        return self.project_file.read_bytes()

    def backups(self):
        return list(self.project_file.parent.glob('preauth.toml.bak.*'))


class Applied(ApplyCase):
    def test_both_kinds_of_project_are_switched_and_read_back_as_their_own_layer(self):
        for name, old, new, prod in (('command sites', OLD_LAT, NEW_LAT, 'lat-prod'),
                                     ('three sites and a runbook', OLD_MORARI, NEW_MORARI, 'prod')):
            with self.subTest(name):
                self.old = self.present(old)
                self.write(self.candidate, new)
                found = self.result(self.apply(), 'applied')
                self.assertEqual(self.bytes(), new.encode())
                self.assertEqual(Path(found['backup']).read_bytes(), old.encode())
                self.assertRegex(Path(found['backup']).name, r'^preauth\.toml\.bak\.\d{8}T\d+Z$')
                code, out, err = self.finish(self.start(BOARD, 'board', 'preauth-read', '--workspace', self.repo))
                shown = json.loads(out)
                self.assertEqual((code, shown['problems'], shown['schema_mode']), (0, [], 'branch_targets'), err)
                layer = shown['layers']['project']
                self.assertEqual((layer['path'], layer['sha256']), (str(self.project_file), digest(new.encode())))
                self.assertEqual({key: site['production'] for key, site in layer['sites'].items()},
                                 {key: key == prod for key in layer['sites']})
        self.assertNotIn('preauth.toml', git(self.repo, 'status', '--porcelain'))

    def test_a_worktree_of_the_project_switches_the_one_shared_file(self):
        tree = self.root / 'tree'
        git(self.repo, 'worktree', 'add', '-q', '--detach', str(tree))
        code, out, err = self.finish(self.start(APPLY, '--workspace', tree, '--candidate', self.candidate,
                                                '--expected-sha256', digest(self.old)))
        self.assertEqual((code, json.loads(out)['file']), (0, str(self.project_file)), err)
        self.assertEqual(self.bytes(), NEW_LAT.encode())


    def test_an_integration_branch_is_left_out_only_when_the_test_gate_names_the_same(self):
        self.write(self.candidate, NEW_LAT.replace('integration_branch = "dev"\n', ''))
        for name, gate, status in (('another', 'trunk', 'refused'), ('none', None, 'refused'), ('the same', 'dev', 'applied')):
            with self.subTest(name):
                self.write(self.repo / '.suite-gate.json', json.dumps({'integration_branch': gate} if gate else {}))
                self.result(self.apply(), status)
                self.assertEqual(self.bytes() == self.old, status == 'refused')


class Refused(ApplyCase):
    def test_nothing_is_touched_before_the_file_and_the_candidate_are_right(self):
        cases = {
            'another file than was read': (NEW_LAT, digest(b'older'), 'no longer the file you read'),
            'not TOML': ('[sites', None, 'not readable TOML'),
            'an unknown site': (NEW_LAT.replace('site = "lat-prod"', 'site = "gone"'), None, 'no [sites.gone]'),
            'main pushed by itself': (NEW_LAT.replace('auto_push = false', 'auto_push = true'), None, 'always asks the user'),
            'no branches': (OLD_LAT, None, 'has no [branch_targets]'),
            'a replaced action left': (NEW_LAT + '[actions.merge]\nallow = true\n', None, 'still has merge'),
            'a wider spending limit': (NEW_LAT.replace('per_case_usd = 1.0', 'per_case_usd = 9.0'), None, 'other than sites'),
            'another host permission': (NEW_LAT.replace('[actions.install-host]\nallow = true', ''), None, 'other than sites')}
        for name, (text, expected, reason) in cases.items():
            with self.subTest(name):
                self.write(self.candidate, text)
                self.assertIn(reason, self.result(self.apply(expected), 'refused')['reason'])
                self.assertEqual((self.bytes(), self.backups()), (self.old, []))

    def test_no_backup_no_write(self):
        folder = self.project_file.parent
        self.lock.touch()
        folder.chmod(0o500)
        self.addCleanup(folder.chmod, 0o700)
        self.assertIn('bak', self.result(self.apply(), 'refused')['reason'])
        self.assertEqual(self.bytes(), self.old)


class Together(ApplyCase):
    """The same lock as the board and `preauth grant`, in either order."""
    BEFORE_REPLACE = dict(stop='lat_preauth.write_text_atomic', when='before')
    BEFORE_READBACK = dict(stop='lat_preauth.write_text_atomic', when='after')

    def test_a_board_save_waits_and_then_finds_the_file_changed(self):
        for name, stop in (('backed up, not replaced', self.BEFORE_REPLACE), ('replaced, not read back', self.BEFORE_READBACK)):
            with self.subTest(name):
                self.old = self.present(OLD_LAT)
                applying = self.apply(**stop)
                saving = self.save({'actions': {'install-host': {'allow': False}}})
                self.waits(saving)
                self.result(applying, 'applied')
                self.result(saving, 'conflict')
                self.assertEqual(self.bytes(), NEW_LAT.encode())

    def test_a_grant_waits_and_then_changes_the_new_file(self):
        for name, stop in (('backed up, not replaced', self.BEFORE_REPLACE), ('replaced, not read back', self.BEFORE_READBACK)):
            with self.subTest(name):
                self.old = self.present(OLD_LAT)
                applying = self.apply(**stop)
                granting = self.grant('install-host')
                self.waits(granting)
                self.result(applying, 'applied')
                code, out, err = self.finish(granting)
                self.assertEqual(code, 0, out + err)
                found = tomllib.loads(self.bytes().decode())
                self.assertIs(found['actions']['install-host']['allow'], False)
                self.assertEqual(found['branch_targets'], tomllib.loads(NEW_LAT)['branch_targets'])

    def test_it_waits_for_a_board_save_or_a_grant_and_keeps_what_they_wrote(self):
        for name, writer in (
                ('board', lambda: self.save({'actions': {'install-host': {'allow': False}}}, stop='settings.save')),
                ('grant', lambda: self.grant('install-host', stop='lat_preauth.grant_locked'))):
            with self.subTest(name):
                self.old = self.present(OLD_LAT)
                writing = writer()
                applying = self.apply()
                self.waits(applying)
                code, out, err = self.finish(writing)
                self.assertEqual(code, 0, out + err)
                theirs = self.bytes()
                self.assertNotEqual(theirs, self.old)
                self.assertIn('no longer the file you read', self.result(applying, 'refused')['reason'])
                self.assertEqual((self.bytes(), self.backups()), (theirs, []))

    def test_a_write_that_takes_no_lock_is_never_overwritten(self):
        theirs = OLD_LAT.replace('per_case_usd = 1.0', 'per_case_usd = 0.5').encode()
        for name, stop, status, text in (
                ('backed up, not replaced', self.BEFORE_REPLACE, 'refused', theirs),
                ('replaced, not read back', self.BEFORE_READBACK, 'conflict', theirs),
                ('replaced, then edited well', self.BEFORE_READBACK, 'conflict', NEW_LAT.encode() + b'# mine\n'),
                ('replaced, then broken', self.BEFORE_READBACK, 'conflict', b'[broken')):
            with self.subTest(name):
                self.old = self.present(OLD_LAT)
                for path in self.backups():
                    path.unlink()
                applying = self.apply(**stop)
                self.project_file.write_bytes(text)
                self.result(applying, status)
                self.assertEqual(self.bytes(), text)
                self.assertEqual([path.read_bytes() for path in self.backups()], [self.old])


class Restored(ApplyCase):
    def test_settings_that_do_not_hold_here_give_the_exact_original_back(self):
        # Valid by itself; only this project's release flow makes `stable` its production branch.
        flow = json.loads((self.repo / '.suite-gate.json').read_text())
        flow['release_flow']['production'] = 'stable'
        (self.repo / '.suite-gate.json').write_text(json.dumps(flow))
        self.commit('stable is production (#1)')
        self.old = self.present('# 我的註解\r\n' + OLD_LAT + '\n\n')
        self.write(self.candidate, NEW_LAT.replace('[branch_targets.preview]', '[branch_targets.stable]'))
        found = self.result(self.apply(), 'restored')
        self.assertIn('always asks the user', ' '.join(found['problems']))
        self.assertEqual(self.bytes(), self.old)
        self.assertEqual(Path(found['backup']).read_bytes(), self.old)

    def test_a_global_file_that_breaks_meanwhile_gives_the_original_back(self):
        applying = self.apply(**Together.BEFORE_READBACK)
        self.write(self.global_file, '[broken')
        self.assertIn('malformed', ' '.join(self.result(applying, 'restored')['problems']))
        self.assertEqual(self.bytes(), self.old)


if __name__ == '__main__':
    unittest.main()
