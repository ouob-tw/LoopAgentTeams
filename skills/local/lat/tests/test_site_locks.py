"""Acceptance locks of shared sites (ouob-tw/LoopAgentTeams-work#1152) through the public preauth CLI, with real
processes, a temporary repository and a bare remote."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
import hashlib
import json
import os
import time
import unittest

from test_branch_targets import Case, branch, site
from test_preauth import SCRIPTS, git

LAT = f'uv run --no-project python {SCRIPTS / "lat.py"}'


class Locks(Case):
    """dev and preview share ai-dev; main has a site of its own, as Morari does."""

    def setUp(self):
        super().setUp()
        self.file = self.repo / '.lat/site-locks.json'
        self.settle_shared()
        self.head = self.commit('feature (#1)')
        self.preview(self.head)

    def settle_shared(self, command='true', **dev):
        run = f'echo "$LAT_DEPLOY_COMMIT" >> {self.log}; {command}; : {{commit}}'
        self.settings(site('ai-dev', deploy=f'set -e; {run}', rollback='true {commit}'),
                      site('ai-prod', deploy='true {commit}'),
                      branch('dev', True, True, True, 'ai-dev', False, **dev),
                      branch('preview', True, True, True, 'ai-dev', True),
                      branch('main', True, deploy=True, to='ai-prod', full=True))

    def entries(self):
        return json.loads(self.file.read_text())

    def entry(self):
        return self.entries().get('ai-dev')

    def sha(self):
        return hashlib.sha256(self.file.read_bytes()).hexdigest()

    def lock(self):
        self.deploy('preview', self.head)
        self.assertEqual(self.entry()['status'], 'locked')
        return self.entry()

    def newer(self):
        self.head = self.commit(f'newer {time.monotonic_ns()} (#1)')
        self.preview(self.head)
        return self.head

    def unlock(self, *args, code=0):
        result = self.run_tool('site-unlock', *args)
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        return json.loads(result.stdout)

    def until(self, ready):
        deadline = time.monotonic() + 20
        while not ready():
            self.assertLess(time.monotonic(), deadline, 'timed out')
            time.sleep(0.02)


class Deploying(Locks):
    def test_the_preview_is_protected_before_its_command_runs_and_locked_after(self):
        self.settle_shared(f'cp {self.file} {self.root}/during')
        locked = self.lock()
        during = json.loads((self.root / 'during').read_text())['ai-dev']
        self.assertEqual((during['status'], during['branch'], during['commit']), ('deploying', 'preview', self.head))
        self.assertGreater(locked['revision'], during['revision'])
        self.assertEqual({key: locked[key] for key in ('site', 'status', 'branch', 'commit', 'locked_by')},
                         dict(site='ai-dev', status='locked', branch='preview', commit=self.head, locked_by='orch'))
        self.assertEqual(datetime.fromisoformat(locked['locked_at']).utcoffset(), timedelta(0))

    def test_a_locked_site_refuses_dev_whatever_allows_it_while_merge_and_push_go_on(self):
        lock = self.lock()
        self.settle_shared(always=[])  # auto_deploy stays true
        text = self.project_file.read_text().replace('always = []', (
            'always = [{action = "deploy", site = "ai-dev", kinds = ["allow-false"], source = "D1", '
            'at = "2026-12-30T00:00:00+00:00"}]'))
        self.project_file.write_text(text)
        self.assertEqual(self.run_tool('show').stdout.count('Problems (every check asks'), 0)
        verdict = self.deploy_check('dev', self.head)
        self.assertNotEqual(verdict['verdict'], 'allow')
        self.assertIn(f'--site ai-dev --expected-revision {lock["revision"]}', json.dumps(verdict))
        self.decision('D1')
        for question in ((), ('--question', 'D1')):
            self.assertIn('is under acceptance on the shared site', self.deploy('dev', self.head, *question, fail=True))
        self.assertEqual((len(self.ran()), self.entry()), (1, lock))
        head = self.ready()
        for action in ('merge', 'push'):
            self.assertEqual(self.check(action, '--branch', 'dev', '--commit', head)['verdict'], 'allow')
        pushed = self.run_tool('do', '--action', 'push', '--branch', 'dev', '--commit', head, '--', 'git', 'push',
                               '-q', 'origin', 'dev')
        self.assertEqual(pushed.returncode, 0, pushed.stderr)
        self.assertEqual(self.entry(), lock)

    def test_two_controllers_take_turns_on_one_site(self):
        go = self.root / 'go'
        self.settle_shared(f'while [ ! -e {go} ]; do sleep 0.02; done')
        for first, second in (('dev', 'preview'), ('preview', 'dev'), ('preview', 'preview')):
            with self.subTest(first=first, second=second), ThreadPoolExecutor() as pool:
                go.unlink(missing_ok=True)
                before = len(self.ran())
                running = pool.submit(self.deploy, first, self.head)
                try:
                    self.until(lambda: len(self.ran()) > before)
                    self.assertEqual(self.entry()['status'] if first == 'preview' else self.file.exists(),
                                     'deploying' if first == 'preview' else False)
                    refused = self.deploy(second, self.head, fail=True)
                    self.assertRegex(refused, r'in use by the deploy of \w+ \w{12} by orch \(pid \d+|is being deployed to')
                    self.assertEqual(len(self.ran()), before + 1)
                    if first == 'preview':  # nor may an unlock take the protection from under it
                        self.assertEqual(self.unlock('--site', 'ai-dev', '--expected-revision',
                                                     str(self.entry()['revision']), code=1)['error'], 'busy')
                finally:
                    go.touch()
                running.result()

    def test_simultaneous_starts_never_overlap(self):
        self.settle_shared(f'mkdir {self.root}/one; sleep 0.3; rmdir {self.root}/one')  # mkdir fails on an overlap
        with ThreadPoolExecutor() as pool:
            results = list(pool.map(lambda name: self.run_tool(
                'do', '--action', 'deploy', '--branch', name, '--commit', self.head), ('dev', 'preview') * 3))
        self.assertGreaterEqual(sum(result.returncode == 0 for result in results), 1)
        self.assertTrue(all(entry['result'] == 'succeeded' for entry in self.history()), self.history())
        self.assertEqual(len(self.ran()), len(self.history()))

    def test_the_preview_redeploys_onto_its_own_lock_with_a_new_revision(self):
        first = self.lock()
        head = self.newer()
        self.commit('dev is ahead (#1)')
        second = self.lock()
        self.assertEqual(second['commit'], head)
        self.assertGreater(second['revision'], first['revision'])
        self.assertNotIn('previous', second)

    def test_a_failed_redeploy_brings_the_earlier_lock_back(self):
        first = self.lock()
        self.newer()
        self.settle_shared(f'cp {self.file} {self.root}/during; false')
        self.deploy('preview', self.head, fail=True)
        self.assertEqual(json.loads((self.root / 'during').read_text())['ai-dev']['previous'], first)
        back = self.entry()
        self.assertGreater(back['revision'], first['revision'])
        self.assertEqual(dict(back, revision=0), dict(first, revision=0))
        self.assertIn('under acceptance', self.deploy('dev', self.head, fail=True))

    def test_a_failed_first_deploy_stays_protected_until_a_retry_succeeds(self):
        self.settle_shared('false')
        for _ in range(2):
            self.deploy('preview', self.head, fail=True)
            self.assertEqual(self.entry()['status'], 'deploying')
            self.assertIn('failed (exit 1)', self.entry()['last_error'])
        self.assertIn('is being deployed to', self.deploy('dev', self.head, fail=True))
        self.settle_shared()
        self.assertNotIn('last_error', self.lock())

    @unittest.skipIf(os.geteuid() == 0, 'root writes to a read-only folder')
    def test_a_lock_that_cannot_be_written_after_the_deploy_leaves_the_protection_and_fails(self):
        lat = self.repo / '.lat'
        self.addCleanup(lat.chmod, 0o755)
        self.settle_shared(f'chmod a-w {lat}')
        said = self.deploy('preview', self.head, fail=True)
        lat.chmod(0o755)
        self.assertIn('stays protected as `deploying`', said)
        self.assertEqual(self.entry()['status'], 'deploying')
        self.assertIn('is being deployed to', self.deploy('dev', self.head, fail=True))

    @unittest.skipIf(os.geteuid() == 0, 'root writes to a read-only folder')
    def test_a_protection_that_cannot_be_written_stops_the_deploy(self):
        self.lock()
        lat = self.repo / '.lat'
        self.addCleanup(lat.chmod, 0o755)
        lat.chmod(0o555)
        self.deploy('preview', self.head, fail=True)
        lat.chmod(0o755)
        self.assertEqual(len(self.ran()), 1)

    def test_a_killed_deploy_leaves_the_protection_and_frees_the_site_for_a_retry(self):
        self.settle_shared('kill -9 $PPID')
        self.deploy('preview', self.head, fail=True)
        self.assertEqual(self.entry()['status'], 'deploying')
        self.assertIn('is being deployed to', self.deploy('dev', self.head, fail=True))
        self.settle_shared()
        self.lock()

    def test_a_site_of_one_branch_is_never_locked_nor_held_by_a_corrupt_file(self):
        self.settle()
        self.deploy('dev', self.head)
        self.deploy('preview', self.head)
        self.assertFalse(self.file.exists())
        self.file.write_text('{')
        self.deploy('dev', self.head)
        self.assertEqual(self.file.read_text(), '{')

    def test_dev_alone_leaves_no_lock(self):
        self.deploy('dev', self.head)
        self.assertFalse(self.file.exists())

    def test_anything_corrupt_refuses_the_deploy_and_names_the_repair(self):
        lock = self.lock()
        broken = [dict(lock, **change) for change in (
            dict(status='open'), dict(revision='1'), dict(revision=True), dict(revision=0), dict(commit='abc'),
            dict(branch=''), dict(branch='preview '), dict(branch='pre view'), dict(branch='previww'),
            dict(branch='dev'), dict(branch='refs/heads/preview'), dict(previous=dict(lock, branch='previww')),
            dict(site='other'), dict(locked_at='2026-12-31T00:00:00'), dict(locked_by=None),
            dict(locked_at='2026-12-31T00:00:00+08:00'), dict(previous='x'), dict(previous=dict(lock, status='x')))]
        cases = [*((json.dumps({'ai-dev': entry}), '--repair-entry') for entry in (*broken, None, [], 'x', {})),
                 *((text, '--reset-corrupt') for text in ('', '{', '[]', 'null', '"x"', '[' * 100000))]
        for text, flag in cases:
            with self.subTest(text[:300]):
                self.file.write_text(text)
                for name in ('dev', 'preview') if text in ('{', '{"ai-dev": null}') else ('dev',):
                    said = self.deploy(name, self.head, fail=True)
                    self.assertIn(f'{flag} --expected-sha256 {self.sha()}', said)
                self.assertEqual(self.file.read_text(), text)
        self.file.write_bytes(b'{"\xff": 1}')
        self.assertIn('--reset-corrupt', self.deploy('dev', self.head, fail=True))
        self.assertEqual(len(self.ran()), 1)

    def test_a_third_branch_outside_the_release_flow_does_not_make_dev_lock_the_site(self):
        self.project_file.write_text(self.project_file.read_text() + branch('qa', True, True, True, 'ai-dev', False))
        self.deploy('dev', self.head)
        self.assertFalse(self.file.exists())
        lock = self.lock()
        git(self.repo, 'push', '-q', 'origin', f'{self.head}:refs/heads/qa')
        for name in ('dev', 'qa'):
            self.assertIn('is under acceptance', self.deploy(name, self.head, fail=True))
        self.unlock('--site', 'ai-dev', '--expected-revision', str(lock['revision']))
        for name in ('qa', 'dev', 'preview'):
            self.deploy(name, self.head)
        self.assertEqual(self.entry()['branch'], 'preview')

    def linked(self, make, name):
        """Have the lock file `name` made another name of a file that must survive."""
        kept, path = self.root / 'kept.txt', self.repo / '.lat' / name
        kept.write_text('keep me')
        path.unlink(missing_ok=True)
        make(kept, path)
        yield
        self.assertEqual(kept.read_text(), 'keep me')
        path.unlink()

    def test_a_lock_file_that_is_a_link_is_refused_and_its_target_kept(self):
        lock = self.lock()
        for make in (os.symlink, os.link):
            for name in ('site-deploy-ai-dev.lock', 'site-locks.lock'):
                with self.subTest(make=make.__name__, name=name):
                    for _ in self.linked(make, name):
                        self.assertIn('remove it', self.deploy('preview', self.head, fail=True))
                        for args in (('--expected-revision', str(lock['revision'])), ('--expected-revision', '1'),
                                     ('--repair-entry', '--expected-sha256', self.sha())):
                            self.assertEqual(self.unlock('--site', 'ai-dev', *args, code=1)['error'], 'lock-file')
                    self.assertEqual((len(self.ran()), self.entry()), (1, lock))

    def test_the_release_flow_orders_the_branches(self):
        flow = json.loads((self.repo / '.suite-gate.json').read_text())
        flow['release_flow'].update(preview='staging')
        self.write(self.repo / '.suite-gate.json', json.dumps(flow))
        self.head = self.commit('renamed (#1)')
        git(self.repo, 'push', '-q', 'origin', 'dev:staging')
        self.project_file.write_text(self.project_file.read_text().replace('branch_targets.preview', 'branch_targets.staging'))
        self.deploy('staging', self.head)
        self.assertEqual((self.entry()['status'], self.entry()['branch']), ('locked', 'staging'))
        self.assertIn('is under acceptance', self.deploy('dev', self.head, fail=True))


class Shipping(Locks):
    def push(self, commit, *command, fail=False):
        self.ready_merge(passed=None)
        self.approval('D1', commit, 'push', '--branch', 'main', '--commit', commit, branch='main')
        result = self.run_tool('do', '--action', 'push', '--branch', 'main', '--commit', commit, '--question', 'D1', '--',
                               *(command or ('git', 'push', '-q', 'origin', f'{commit}:refs/heads/main')))
        self.assertEqual(result.returncode != 0, fail, result.stdout + result.stderr)
        self.assertNotIn('refused, nothing changed', result.stderr)  # the command did run
        return result.stdout + result.stderr

    def test_only_a_production_push_that_ships_the_locked_commit_unlocks(self):
        lock = self.lock()
        self.push(self.head, 'false', fail=True)
        self.assertEqual(self.entry(), lock)
        self.push(self.head, 'true')  # it ended 0, but the remote does not have the commit
        self.assertEqual(self.entry(), lock)
        self.assertIn('unlocked site ai-dev', self.push(self.head))
        self.assertEqual(self.entries(), {})
        self.deploy('dev', self.head)

    def test_a_local_merge_and_a_push_elsewhere_keep_the_lock(self):
        lock = self.lock()
        self.ready()
        git(self.repo, 'switch', '-qc', 'main', self.released)
        merged = self.run_tool('do', '--action', 'merge', '--branch', 'main', '--commit', self.head, '--',
                               'git', 'merge', '-q', '--ff-only', self.head)
        self.assertEqual(merged.returncode, 0, merged.stderr)
        self.assertEqual(git(self.repo, 'rev-parse', 'main'), self.head)
        self.assertEqual(self.entry(), lock)
        git(self.repo, 'switch', '-q', 'dev')
        self.ready()
        pushed = self.run_tool('do', '--action', 'push', '--branch', 'dev', '--commit', self.head, '--', 'git', 'push',
                               '-q', 'origin', 'dev')
        self.assertEqual(pushed.returncode, 0, pushed.stderr)
        self.assertEqual(self.entry(), lock)

    def test_a_production_push_without_the_locked_commit_keeps_the_lock(self):
        lock = self.lock()
        git(self.repo, 'reset', '-q', '--hard', self.released)
        other = self.commit('unrelated (#1)', 'b.txt')
        git(self.repo, 'push', '-qf', 'origin', f'{other}:refs/heads/preview')
        self.push(other)
        self.assertEqual(self.remote_main(), other)
        self.assertEqual(self.entry(), lock)

    def test_a_production_push_keeps_the_protection_of_a_failed_deploy(self):
        self.settle_shared('false')
        self.deploy('preview', self.head, fail=True)
        failed = self.entry()
        self.assertIn('never finished', self.push(self.head))
        self.assertEqual(self.remote_main(), self.head)
        self.assertEqual((self.entry(), failed['status']), (failed, 'deploying'))
        self.unlock('--site', 'ai-dev', '--expected-revision', str(failed['revision']))

    def test_a_command_that_ships_nothing_keeps_the_lock_of_a_commit_shipped_before(self):
        shipped = self.head
        git(self.repo, 'push', '-q', 'origin', f'{shipped}:refs/heads/main')
        lock = self.lock()
        newer = self.newer()
        for command in (('git', 'push', '--dry-run', 'origin', f'{newer}:refs/heads/main'), ('true',)):
            with self.subTest(command):
                self.assertIn('did not bring', self.push(newer, *command))
                self.assertEqual((self.remote_main(), self.entry()), (shipped, lock))
        self.assertIn('unlocked site ai-dev', self.push(newer))
        self.assertEqual(self.entries(), {})

    def test_a_lock_file_that_cannot_be_used_does_not_fail_the_push(self):
        self.lock()
        good = self.entries()
        for text in ('{', json.dumps({'gone': 3, **good})):
            with self.subTest(text[:20]):
                git(self.repo, 'push', '-qf', 'origin', f'{self.released}:refs/heads/main')
                self.file.write_text(text)
                self.assertIn('site locks were left', self.push(self.head))
        self.assertEqual(self.entries(), {'gone': 3})


class Unlocking(Locks):
    OTHER = dict(site='other', status='locked', branch='preview', commit='a' * 40, revision=7,
                 locked_at='2026-12-30T00:00:00+00:00', locked_by='someone')

    def test_only_the_revision_that_was_seen_unlocks(self):
        old = self.lock()
        self.newer()
        lock = self.lock()
        self.file.write_text(json.dumps({**self.entries(), 'other': self.OTHER}))
        stale = self.unlock('--site', 'ai-dev', '--expected-revision', str(old['revision']), code=1)
        self.assertEqual((stale['ok'], stale['error']), (False, 'stale'))
        shown = stale['state']['sites']['ai-dev']
        self.assertEqual({key: shown[key] for key in ('shared', 'status', 'branch', 'commit', 'revision', 'corrupt', 'error')},
                         dict(shared=True, status='locked', branch='preview', commit=self.head,
                              revision=lock['revision'], corrupt=False, error=None))
        self.assertEqual((stale['state']['file_sha256'], stale['state']['file_corrupt']), (self.sha(), False))
        self.assertEqual(stale['command'], f'{LAT} preauth site-unlock --site ai-dev --expected-revision {lock["revision"]}')
        self.assertEqual(self.entry(), lock)
        done = self.unlock('--site', 'ai-dev', '--expected-revision', str(lock['revision']))
        self.assertEqual((done['ok'], done['did'], done['released']), (True, 'unlocked', lock))
        self.assertEqual(self.entries(), {'other': self.OTHER})
        self.assertEqual(self.unlock('--site', 'ai-dev', '--expected-revision', str(lock['revision']), code=1)['error'],
                         'not-locked')
        self.deploy('dev', self.head)

    def test_a_revision_is_not_used_again_after_an_unlock_or_a_reset(self):
        seen = self.lock()['revision']
        self.unlock('--site', 'ai-dev', '--expected-revision', str(seen))
        self.assertGreater(self.lock()['revision'], seen)
        seen = self.entry()['revision']
        self.file.write_text('{')
        self.unlock('--reset-corrupt', '--expected-sha256', self.sha())
        self.assertGreater(self.lock()['revision'], seen)
        self.unlock('--site', 'ai-dev', '--expected-revision', str(seen), code=1)

    def test_flags_that_skip_or_mix_the_checks_are_refused(self):
        lock, sha = self.lock(), self.sha()
        for args in ((), ('--site', 'ai-dev'), ('--expected-revision', '1'), ('--site', 'ai-dev', '--repair-entry'),
                     ('--reset-corrupt',), ('--site', 'ai-dev', '--reset-corrupt', '--expected-sha256', sha),
                     ('--site', 'ai-dev', '--expected-sha256', sha),
                     ('--site', 'ai-dev', '--expected-revision', str(lock['revision']), '--expected-sha256', sha)):
            with self.subTest(args):
                self.assertEqual(self.unlock(*args, code=1)['error'], 'usage')
        self.assertEqual(self.unlock('--site', '../x', '--expected-revision', '1', code=1)['error'], 'invalid')
        forced = self.run_tool('site-unlock', '--site', 'ai-dev', '--expected-revision', str(lock['revision']), '--force')
        self.assertIn('--force', forced.stderr)
        self.assertNotEqual(forced.returncode, 0)
        self.assertEqual(self.entry(), lock)

    def test_a_repair_removes_only_the_corrupt_entry_of_the_file_that_was_seen(self):
        lock = self.lock()
        self.file.write_text(json.dumps({'ai-dev': lock, 'other': self.OTHER}))
        self.assertEqual(self.unlock('--site', 'ai-dev', '--repair-entry', '--expected-sha256', self.sha(), code=1)['error'],
                         'not-corrupt')
        self.file.write_text(json.dumps({'ai-dev': dict(lock, revision='x'), 'other': self.OTHER}))
        seen = self.sha()
        refused = self.unlock('--site', 'ai-dev', '--expected-revision', str(lock['revision']), code=1)
        self.assertEqual((refused['error'], refused['command']), (
            'entry-corrupt', f'{LAT} preauth site-unlock --site ai-dev --repair-entry --expected-sha256 {seen}'))
        self.assertTrue(refused['state']['sites']['ai-dev']['corrupt'])
        self.assertIn('revision', refused['state']['sites']['ai-dev']['error'])
        self.assertEqual(self.unlock('--site', 'ai-dev', '--repair-entry', '--expected-sha256', seen)['did'], 'repaired')
        self.assertEqual(self.entries(), {'other': self.OTHER})
        for holder in ('preview ', 'pre view', 'previww'):
            with self.subTest(holder=holder):
                self.file.write_text(json.dumps({'ai-dev': dict(lock, branch=holder), 'other': self.OTHER}))
                self.unlock('--site', 'ai-dev', '--expected-revision', str(lock['revision']), code=1)
                self.unlock('--site', 'ai-dev', '--repair-entry', '--expected-sha256', self.sha())
                self.assertEqual(self.entries(), {'other': self.OTHER})
        # Another page still shows the corrupt entry; meanwhile the preview was deployed again.
        lock = self.lock()
        late = self.unlock('--site', 'ai-dev', '--repair-entry', '--expected-sha256', seen, code=1)
        self.assertEqual((late['error'], late['state']['file_sha256']), ('stale', self.sha()))
        self.assertEqual(self.entry(), lock)

    def test_a_reset_keeps_the_corrupt_file_and_only_takes_the_one_that_was_seen(self):
        lock = self.lock()
        self.assertEqual(self.unlock('--reset-corrupt', '--expected-sha256', self.sha(), code=1)['error'], 'not-corrupt')
        self.file.write_text('{"ai-dev": ')
        seen = self.sha()
        for args in (('--site', 'ai-dev', '--expected-revision', str(lock['revision'])),
                     ('--site', 'ai-dev', '--repair-entry', '--expected-sha256', seen)):
            refused = self.unlock(*args, code=1)
            self.assertEqual((refused['error'], refused['state']['file_corrupt'], refused['command']), (
                'file-corrupt', True, f'{LAT} preauth site-unlock --reset-corrupt --expected-sha256 {seen}'))
        self.assertEqual(self.unlock('--reset-corrupt', '--expected-sha256', 'f' * 64, code=1)['error'], 'stale')
        done = self.unlock('--reset-corrupt', '--expected-sha256', seen)
        backup, = self.file.parent.glob('site-locks.json.corrupt.*')
        self.assertEqual((done['backup'], backup.read_text(), self.entries()), (str(backup), '{"ai-dev": ', {}))
        self.assertRegex(backup.name, r'\.corrupt\.\d{8}T\d{6}\.\d{6}Z$')
        lock = self.lock()
        self.assertEqual(self.unlock('--reset-corrupt', '--expected-sha256', seen, code=1)['error'], 'stale')
        self.assertEqual(self.entry(), lock)
        self.file.unlink()
        self.assertEqual(self.unlock('--reset-corrupt', '--expected-sha256', 'missing', code=1)['error'], 'not-corrupt')

    def test_one_of_many_simultaneous_requests_succeeds(self):
        lock = self.lock()
        def together(*args):
            with ThreadPoolExecutor() as pool:
                results = list(pool.map(lambda _: self.run_tool('site-unlock', *args), range(6)))
            self.assertEqual(sorted(result.returncode for result in results), [0, 1, 1, 1, 1, 1],
                             [result.stdout for result in results])
        together('--site', 'ai-dev', '--expected-revision', str(lock['revision']))
        self.file.write_text('{')
        together('--reset-corrupt', '--expected-sha256', self.sha())
        self.assertEqual(len(list(self.file.parent.glob('site-locks.json.corrupt.*'))), 1)

    def test_a_reset_waits_for_no_running_deploy(self):
        go = self.root / 'go'
        self.settle_shared(f'while [ ! -e {go} ]; do sleep 0.02; done')
        with ThreadPoolExecutor() as pool:
            running = pool.submit(self.run_tool, 'do', '--action', 'deploy', '--branch', 'preview', '--commit', self.head)
            try:
                self.until(self.ran)
                self.file.write_text('{')
                self.assertEqual(self.unlock('--reset-corrupt', '--expected-sha256', self.sha(), code=1)['error'], 'busy')
            finally:
                go.touch()
            self.assertIn('stays protected', running.result().stderr)
        self.assertNotEqual(running.result().returncode, 0)
        self.assertEqual(self.file.read_text(), '{')


if __name__ == '__main__':
    unittest.main()
