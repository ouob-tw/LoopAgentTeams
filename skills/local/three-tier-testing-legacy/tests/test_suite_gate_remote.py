"""`run` goes to another host from the config's `hosts` when this host makes it wait. The other
hosts are directories under remotes/ reached through the fake `ssh` GateCase puts first on
PATH (see install_fake_ssh); no test reaches a real host or the real config."""
import fcntl
import json
import os
import re
import select
import shlex
import signal
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_suite_gate import GateCase, git  # noqa: E402
from test_suite_gate_rerun import RerunCase  # noqa: E402


class RemoteMixin:
    """This host braked (disk wait 90%, no floor), other hosts as remotes/<name>."""

    def brake_here(self, hosts=('s3',), **config):
        self.fake_host(io=90.0)
        self.set_config(min_slots=0, max_slots=2, remote_connect_seconds=1, hosts=list(hosts),
                        **config)

    def unbrake_here(self):
        self.fake_host(io=0.0)

    def add_host(self, name, io=0.0, cpu=0.0):
        """A reachable host: its home, pressure files and bin/ (a systemd-run that fails, so
        no test starts a real user scope through it)."""
        base = self.remotes / name
        (base / 'home').mkdir(parents=True, exist_ok=True)
        (base / 'bin').mkdir(exist_ok=True)
        self.addCleanup(self.end_jobs, name)
        self.host_tool(name, 'systemd-run', 'exit 1')
        self.host_pressure(name, io, cpu)
        return base

    def host_pressure(self, name, io=0.0, cpu=0.0):
        proc = self.remotes / name / 'proc/pressure'
        proc.mkdir(parents=True, exist_ok=True)
        for key, value in (('io', io), ('cpu', cpu)):
            (proc / key).write_text(f'some avg10={value:.2f} avg60=0.00 avg300=0.00 total=0\n')

    def host_tool(self, name, tool, body):
        path = self.remotes / name / 'bin' / tool
        path.write_text(f'#!/bin/sh\n{body}\n')
        path.chmod(0o755)

    def job_files(self, name, suffix):
        return sorted((self.remotes / name / 'home/.cache/suite-gate/remote')
                      .glob(f'*/*/job/job-*{suffix}'))

    def end_jobs(self, name):
        """Kill the process groups of the jobs and watchdogs this test left on name: only a
        group whose leader runs a job file of that host (a pid file a test planted is not
        followed)."""
        for path in [*self.job_files(name, '.pid'), *self.job_files(name, '.wpid')]:
            try:
                pid = int(path.read_text())
                command = Path(f'/proc/{pid}/cmdline').read_bytes()
            except (ValueError, OSError):
                continue
            if str(self.remotes / name).encode() in command:
                try:
                    os.killpg(pid, signal.SIGKILL)
                except OSError:
                    pass

    def results(self, name):
        return [path.read_text().split() for path in self.job_files(name, '.result')]

    def trees(self, name):
        return list((self.remotes / name / 'home/.cache/suite-gate/remote').glob('*/*/tree'))

    def tree(self, name):
        [tree] = self.trees(name)
        return tree

    def waiter_reasons(self):
        return [w.get('remote') or {} for w in self.status()['waiting']
                if w.get('kind') == 'slot']

    def read_until(self, proc, stream, text, timeout=20):
        """What proc's stdout/stderr (`stream`) has shown once it holds `text`, read while
        the process still runs: fails when it ends or the time is out first. It reads the
        pipe itself, so what it returned is not in finish()'s output."""
        fd, seen = getattr(proc, stream).fileno(), b''
        deadline = time.monotonic() + timeout
        while text.encode() not in seen:
            self.assertIsNone(proc.poll(), f'ended before showing {text!r}: {seen!r}')
            self.assertLess(time.monotonic(), deadline, f'{text!r} never shown: {seen!r}')
            if select.select([fd], [], [], 0.1)[0]:
                seen += os.read(fd, 4096)
        return seen.decode()

    def pid_alive(self, pid):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        return self.alive(pid)


class OffloadTests(RemoteMixin, GateCase):
    def setUp(self):
        super().setUp()
        (self.repo / 'ignored').mkdir()
        (self.repo / 'ignored/secret.txt').write_text('do not send\n')
        (self.repo / '.env.test').write_text('TOKEN=1\n')
        (self.repo / 'new.py').write_text('y = 2\n')  # unignored, not committed

    def test_missing_absolute_paths_keep_a_suite_here(self):
        self.add_host('s3')
        self.brake_here(report_seconds=20)
        missing_sdk = self.tmp / "local SDK's directory"
        missing_tool = self.tmp / 'local-tool'
        for path, suite in (
            (missing_sdk, f'env ANDROID_HOME={shlex.quote(str(missing_sdk))} /bin/true'),
            (missing_tool, f'{shlex.quote(str(missing_tool))} || test "$PWD" = {self.repo}'),
        ):
            with self.subTest(path=path):
                self.brake_here(report_seconds=20)
                proc = self.start('run', '--', suite)
                reason = f'missing absolute path(s): {shlex.quote(str(path))}'
                self.wait_until(
                    lambda: proc.poll() is not None or any(
                        h.get('remote', {}).get('s3') == reason for h in self.status()['waiting']),
                    timeout=20, message='a remote rejection for the missing path')
                self.unbrake_here()
                code, _, err = self.finish(proc)
                self.assertEqual(code, 0, err)
                self.assertIn(reason, err)
                self.assertIsNone(self.records()[-1]['host'])

    def test_nested_absolute_paths_are_checked(self):
        missing_tool = self.tmp / 'nested-tool'
        suite = f"/bin/sh -c {shlex.quote(str(missing_tool) + ' --check')}"
        self.assertEqual(self.gate_module().required_absolute_paths([suite]),
                         ["/bin/sh", str(missing_tool)])


    def test_wrapped_and_colon_paths_are_checked(self):
        gate = self.gate_module()
        cases = {
            'command -p /opt/lt/tool --check': ['/opt/lt/tool'],
            'env PATH=/opt/sdk/bin:$PATH flutter test': ['/opt/sdk/bin'],
            "timeout 600 bash -c 'JAVA_HOME=/opt/jdk ./gradlew test'": ['/opt/jdk'],
            "env FOO=1 sh -c '/opt/t'": ['/opt/t'],
            'xvfb-run -a /opt/lt/x': ['/opt/lt/x'],
            'time /opt/lt/t': ['/opt/lt/t'],
            'env FOO=bar timeout 30 /home/u/lt': ['/home/u/lt'],
            'PATH=/opt/sdk/bin:/usr/bin /bin/sh -c tool': ['/opt/sdk/bin', '/usr/bin', '/bin/sh'],
        }
        for suite, expected in cases.items():
            with self.subTest(suite=suite):
                got = gate.required_absolute_paths([suite])
                for path in expected:
                    self.assertIn(path, got)
        self.assertEqual(gate.required_absolute_paths(['API_URL=http://localhost:3000 /bin/true']), ['/bin/true'])

    def test_a_suite_with_existing_absolute_paths_still_goes(self):
        self.add_host('s3')
        self.brake_here()
        sdk = self.tmp / "shared SDK's directory"
        sdk.mkdir()
        suite = f"""env ANDROID_HOME={shlex.quote(str(sdk))} /bin/sh -c 'test -d "$ANDROID_HOME"'"""
        result = self.gate('run', '--', suite)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records()[-1]['host'], 's3')

    def test_without_a_host_list_a_braked_host_queues_as_before(self):
        for hosts in (None, [], [5, {'host': '-oProxyCommand=x'}, {'host': 's3', 'max_runs': 0}]):
            with self.subTest(hosts=hosts):
                self.fake_host(io=90.0)
                values = dict(min_slots=0, max_slots=2)
                if hosts is not None:
                    values['hosts'] = hosts
                self.set_config(**values)
                self.add_host('s3')
                proc = self.start('run', '--', f'{self.suite()} # {hosts}')
                self.wait_until(lambda: self.waiting_reason()
                                == ['brake on: disk wait 90%, above 40%'], message='queued')
                time.sleep(0.3)
                self.assertIsNone(proc.poll())
                self.unbrake_here()
                code, _, err = self.finish(proc)
                self.assertEqual(code, 0, err)
                self.assertEqual(self.ssh_calls(), [])
                self.assertIsNone(self.records()[-1]['host'])
                if hosts:
                    self.assertEqual(err.count('config hosts[0]=5 is not usable'), 1)
                    self.assertEqual(err.count('config hosts[1]='), 1)
                    self.assertEqual(err.count('config hosts[2]='), 1)

    def test_a_run_stays_here_when_this_host_is_free_though_another_host_is_listed(self):
        self.add_host('s3')
        self.fake_host(io=0.0)
        self.set_config(min_slots=0, max_slots=2, remote_connect_seconds=1, hosts=['s3'])
        result = self.gate('run', '--', self.suite())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('instead', result.stderr)
        self.assertEqual(self.runs(), 1)
        self.assertEqual(self.ssh_calls(), [])
        self.assertEqual(self.trees('s3'), [])
        self.assertIsNone(self.records()[-1]['host'])

    def test_output_reaches_this_host_while_the_suite_still_runs_there_on_either_brake(self):
        for brake in ('disk', 'CPU'):
            with self.subTest(brake=brake):
                self.add_host(f's3-{brake}')
                if brake == 'disk':
                    self.brake_here(hosts=[f's3-{brake}'])
                else:
                    self.fake_host(cpu=90.0)
                    self.set_config(min_slots=0, max_slots=2, remote_connect_seconds=1,
                                    hosts=[f's3-{brake}'])
                release = self.tmp / f'release-{brake}'
                proc = self.start('run', '--', f'echo early-{brake}; echo early-err-{brake} >&2; '
                                  f'while [ ! -f {release} ]; do sleep 0.05; done; '
                                  f'echo late-{brake}')
                self.assertIn(f'early-{brake}', self.read_until(proc, 'stdout',
                                                                f'early-{brake}'))
                self.assertIsNone(proc.poll(), 'the suite there has not ended yet')
                self.assertEqual([h['host'] for h in self.status()['remote']], [f's3-{brake}'])
                release.touch()
                code, out, err = self.finish(proc)
                self.assertEqual(code, 0, err)
                self.assertIn(f'late-{brake}', out)
                self.assertEqual(self.records()[-1]['host'], f's3-{brake}')

    def test_the_second_sending_makes_the_copy_there_match_this_tree_again(self):
        self.add_host('s3')
        self.brake_here()
        (self.repo / 'stable.py').write_text('s = 1\n')
        (self.repo / 'gone.py').write_text('g = 1\n')
        git(self.repo, 'add', 'stable.py', 'gone.py')
        self.commit(self.repo, 'more files')
        listing = ('find . -type f -not -path "./.git/*" | sort > {out}; '
                   'cat app.py new.py > {out}.text')

        def run(name):
            result = self.gate('run', '--', listing.format(out=self.tmp / name) + f' # {name}')
            self.assertEqual(result.returncode, 0, result.stderr)
            return (self.tmp / name).read_text().split(), (self.tmp / f'{name}.text').read_text()
        first, _ = run('first')
        self.assertEqual(self.records()[-1]['host'], 's3')
        for name in ('./app.py', './stable.py', './gone.py', './new.py'):
            self.assertIn(name, first)
        stable = (self.tree('s3') / 'stable.py').stat().st_ino
        (self.repo / 'app.py').write_text('x = 2  # changed tracked file\n')
        (self.repo / 'added.py').write_text('a = 1\n')  # new, not ignored
        (self.repo / 'gone.py').unlink()
        (self.repo / 'ignored/more.txt').write_text('still not sent\n')
        second, text = run('second')
        self.assertEqual(self.records()[-1]['host'], 's3')
        here = sorted(f'./{p.relative_to(self.repo)}' for p in self.repo.rglob('*')
                      if p.is_file() and '.git' not in p.relative_to(self.repo).parts
                      and p.relative_to(self.repo).parts[0] != 'ignored'
                      and p.name != '.env.test')
        self.assertEqual(sorted(second), here)
        self.assertIn('./added.py', second)
        self.assertNotIn('./gone.py', second)
        self.assertNotIn('./.env.test', second)
        self.assertFalse(any(name.startswith('./ignored') for name in second))
        self.assertIn('x = 2  # changed tracked file', text)
        # Only what changed was sent again: the unchanged file there was not rewritten.
        self.assertEqual((self.tree('s3') / 'stable.py').stat().st_ino, stable)

    def test_the_second_run_on_the_same_host_reuses_the_first_preparation(self):
        self.add_host('s3')
        (self.repo / 'bun.lock').write_text('{}\n')
        (self.repo / '.gitignore').write_text('ignored/\n.env.test\nnode_modules/\n')
        log = self.tmp / 'bun-log'
        # Installs only into a directory without node_modules, as a real install is a no-op there.
        self.host_tool('s3', 'bun', f'if [ -d node_modules ]; then echo reuse >> {log}; else '
                       f'mkdir node_modules && echo dep > node_modules/dep && '
                       f'echo install >> {log}; fi')
        self.brake_here()
        for number in (1, 2):
            result = self.gate('run', '--', f'cat node_modules/dep > {self.tmp}/dep-{number}; '
                                            f'echo {number} > {self.tmp}/n; # run {number}')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.records()[-1]['host'], 's3')
            if number == 1:
                marker = (self.tree('s3') / 'node_modules/dep').stat().st_ino
        self.assertEqual(log.read_text().split(), ['install', 'reuse'])
        self.assertEqual((self.tmp / 'dep-2').read_text(), 'dep\n')
        self.assertEqual((self.tree('s3') / 'node_modules/dep').stat().st_ino, marker)
        self.assertEqual(len(self.trees('s3')), 1)

    def test_status_shows_how_long_the_suite_has_run_there_and_it_grows(self):
        self.add_host('s3')
        self.brake_here()
        release = self.tmp / 'release'
        proc = self.start('run', '--', f'while [ ! -f {release} ]; do sleep 0.05; done')
        self.wait_until(lambda: [h.get('phase') for h in self.status()['remote']] == ['running'],
                        message='running on s3')

        def elapsed():
            line = next(line for line in self.gate('status').stdout.splitlines()
                        if line.startswith('  s3  running  t-tester  '))
            seconds = re.match(r'  s3  running  t-tester  (\d+)s ', line)
            self.assertTrue(seconds, line)
            return int(seconds.group(1))
        first = elapsed()
        self.wait_until(lambda: elapsed() >= first + 2, timeout=10, message='the time grew')
        release.touch()
        self.assertEqual(self.finish(proc)[0], 0)

    def test_two_work_trees_on_one_host_each_use_their_own_cache_at_once(self):
        self.add_host('s3')
        self.brake_here(hosts=[{'host': 's3', 'max_runs': 2}])
        other = self.tmp / 'other-tree'
        other.mkdir()
        git(other, 'init', '-q', '-b', 'main')
        (other / 'app.py').write_text('x = "other"\n')
        git(other, 'add', '-A')
        self.commit(other, 'init')
        release = self.tmp / 'release'
        procs = {}
        for name, cwd in (('mine', self.repo), ('other', other)):
            procs[name] = self.start(
                'run', '--', f'cp app.py {self.tmp}/seen-{name}; pwd -P > {self.tmp}/where-{name}; '
                             f'while [ ! -f {release} ]; do sleep 0.05; done; echo done-{name}',
                cwd=cwd)
        self.wait_until(lambda: len(self.status()['remote']) == 2
                        and all(h['phase'] == 'running' for h in self.status()['remote']),
                        message='both run on s3 at once')
        self.assertEqual(len({h['cache'] for h in self.status()['remote']}), 2)
        release.touch()
        for name in procs:
            code, out, err = self.finish(procs[name])
            self.assertEqual(code, 0, err)
            self.assertIn(f'done-{name}', out)
        self.assertEqual((self.tmp / 'seen-mine').read_text(), 'x = 1\n')
        self.assertEqual((self.tmp / 'seen-other').read_text(), 'x = "other"\n')
        wheres = {(self.tmp / f'where-{n}').read_text().strip() for n in procs}
        self.assertEqual(len(wheres), 2)
        self.assertEqual(wheres, {os.path.realpath(t) for t in self.trees('s3')})
        self.assertEqual({r['host'] for r in self.records()}, {'s3'})

    def test_a_braked_host_runs_the_suite_on_the_first_usable_host(self):
        self.add_host('s3')
        self.brake_here()
        suite = (f'pwd > {self.tmp}/where; ls -a > {self.tmp}/files; '
                 f'git ls-files > {self.tmp}/listed; git rev-parse --show-toplevel > '
                 f'{self.tmp}/top; {self.suite(code=3)}')
        result = self.gate('run', '--', suite)
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertIn('suite-out', result.stdout)
        self.assertIn('suite-err', result.stderr)
        self.assertIn('runs on s3 instead', result.stderr)
        self.assertEqual(self.runs(), 1)
        tree = self.tree('s3')
        self.assertEqual((self.tmp / 'where').read_text().strip(), str(tree))
        sent = (self.tmp / 'files').read_text().split()
        self.assertIn('new.py', sent)
        self.assertIn('app.py', sent)
        for name in ('ignored', '.env.test'):
            self.assertNotIn(name, sent)
        # A Git work tree there of the sent files, for tests that run `git` in the repo.
        listed = (self.tmp / 'listed').read_text().split()
        self.assertIn('new.py', listed)
        self.assertIn('app.py', listed)
        self.assertNotIn('ignored/secret.txt', listed)
        self.assertEqual((self.tmp / 'top').read_text().strip(), str(tree))
        self.assertFalse((tree / 'ignored').exists())
        [record] = self.records()
        self.assertEqual(record['host'], 's3')
        self.assertEqual(record['exit_code'], 3)
        self.assertIn('suite-out', record['output_tail'])
        self.assertEqual(record['fingerprint'],
                         self.gate_module().fingerprint(self.repo, [suite])['fingerprint'])
        self.assertEqual(self.status()['remote'], [])
        for call in self.ssh_calls('s3'):
            self.assertIn('BatchMode=yes', call['options'])
            self.assertTrue(any(o.startswith('ConnectTimeout=') for o in call['options']))

    def gate_module(self):
        try:
            return gate
        except NameError:
            from test_suite_gate import gate as loaded_gate
            return loaded_gate

    def test_a_pass_there_is_reused_here_and_status_shows_the_run_there(self):
        self.add_host('s3')
        self.brake_here()
        release = self.tmp / 'release'
        suite = f'echo run >> {self.counter}; while [ ! -f {release} ]; do sleep 0.05; done'
        proc = self.start('run', '--', suite)
        self.wait_until(lambda: [h.get('phase') for h in self.status()['remote']] == ['running'],
                        message='running on s3')
        [held] = self.status()['remote']
        self.assertEqual((held['host'], held['agent'], held['command']), ('s3', 't-tester', suite))
        shown = self.gate('status').stdout
        self.assertIn('On other hosts (1 running; hosts: s3):', shown)
        self.assertIn(f'  s3  running  t-tester  ', shown)
        release.touch()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertTrue(self.records()[-1]['reusable'])
        self.unbrake_here()
        again = self.gate('run', '--', suite)
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertIn('already passed', again.stdout)
        self.assertIn('ran on:      s3 (another host)', again.stdout)
        self.assertEqual(self.runs(), 1)

    def test_each_host_says_why_it_was_not_used_and_a_later_poll_sends_the_suite(self):
        self.add_host('lab', io=90.0)
        self.add_host('full')
        self.add_host('nochrome')
        (self.repo / '.suite-gate.json').write_text(json.dumps(
            {'remote_checks': {'.': ['test -x "$CHROME"']}}))
        self.brake_here(hosts=['gone', 'lab', {'host': 'full', 'max_runs': 1},
                               {'host': 'nochrome', 'env': {'CHROME': '/nowhere/chrome'}}])
        # `full` is busy with a run from another work tree of this host.
        other = self.tmp / 'other'
        other.mkdir()
        git(other, 'init', '-q', '-b', 'main')
        (other / 'a.py').write_text('a = 1\n')
        git(other, 'add', '-A')
        self.commit(other, 'init')
        release = self.tmp / 'release'
        self.set_config(min_slots=0, max_slots=2, remote_connect_seconds=1,
                        hosts=[{'host': 'full', 'max_runs': 1}])
        blocker = self.start('run', '--', f'while [ ! -f {release} ]; do sleep 0.05; done',
                             cwd=other)
        self.wait_until(lambda: [h.get('phase') for h in self.status()['remote']] == ['running'],
                        message='the other work tree runs on full')
        self.brake_here(hosts=['gone', 'lab', {'host': 'full', 'max_runs': 1},
                               {'host': 'nochrome', 'env': {'CHROME': '/nowhere/chrome'}}])
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: len(self.waiter_reasons()) == 1
                        and len(self.waiter_reasons()[0]) == 4, message='reasons')
        [reasons] = self.waiter_reasons()
        self.assertIn('cannot reach it over ssh', reasons['gone'])
        self.assertEqual(reasons['lab'], 'brake on: disk wait 90%, above 40%')
        self.assertEqual(reasons['full'],
                         'its limit is reached (1/1 suite(s) from this host running there)')
        # A check failing without an install is a gap (test_suite_gate_remote_needs.py).
        self.assertIn('the project check failed: test -x "$CHROME"', reasons['nochrome'])
        shown = self.gate('status').stdout
        self.assertIn('    not on lab: brake on: disk wait 90%, above 40%', shown)
        self.assertIsNone(proc.poll())
        self.assertEqual(self.runs(), 0)
        # The browser shows up on nochrome: the next poll sends the suite there.
        chrome = self.remotes / 'nochrome/chrome'
        chrome.write_text('#!/bin/sh\n')
        chrome.chmod(0o755)
        self.brake_here(hosts=['gone', 'lab', {'host': 'full', 'max_runs': 1},
                               {'host': 'nochrome', 'env': {'CHROME': str(chrome)}}])
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.records()[-1]['host'], 'nochrome')
        release.touch()
        self.assertEqual(self.finish(blocker)[0], 0)

    def test_one_work_tree_never_uses_its_cache_there_twice_at_once(self):
        self.add_host('s3')
        self.brake_here(hosts=[{'host': 's3', 'max_runs': 2}])
        release = self.tmp / 'release'
        first = self.start('run', '--', f'while [ ! -f {release} ]; do sleep 0.05; done')
        self.wait_until(lambda: len(self.status()['remote']) == 1, message='first on s3')
        second = self.start('run', '--', self.suite())
        self.wait_until(lambda: self.waiter_reasons() == [
            {'s3': 'another run of this work tree is using its cache there'}],
            message='second waits for the cache')
        release.touch()
        self.assertEqual(self.finish(first)[0], 0)
        code, _, err = self.finish(second)
        self.assertEqual(code, 0, err)
        self.assertEqual([r['host'] for r in self.records()], ['s3', 's3'])

    def test_a_fingerprint_with_ignored_files_stays_here_and_says_why(self):
        self.add_host('s3')
        (self.repo / '.suite-gate.json').write_text(json.dumps(
            {'fingerprint_include': ['.env.test']}))
        self.brake_here()
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: self.waiter_reasons() == [{'s3': (
            'its fingerprint takes in git-ignored files (fingerprint_include: .env.test), '
            'which are never sent to another host')}], message='not sent')
        self.assertEqual(self.ssh_calls(), [])
        self.unbrake_here()
        self.assertEqual(self.finish(proc)[0], 0)
        self.assertIsNone(self.records()[-1]['host'])

    def test_content_that_differs_after_sending_does_not_run_there(self):
        self.add_host('s3')
        # rsync on s3 changes a file after it lands, as a broken transfer would.
        self.host_tool('s3', 'rsync', '/usr/bin/rsync "$@"; code=$?\n'
                       'for f in "$HOME"/.cache/suite-gate/remote/*/*/tree/app.py; do '
                       '[ -f "$f" ] && echo tampered >> "$f"; done\nexit $code')
        self.brake_here()
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: 'differs from this work tree after sending it' in
                        (self.waiter_reasons() or [{}])[0].get('s3', ''), message='refused')
        self.assertEqual(self.runs(), 0)
        self.unbrake_here()
        self.assertEqual(self.finish(proc)[0], 0)
        self.assertIsNone(self.records()[-1]['host'])

    def test_the_suite_leaves_no_process_there_and_files_it_leaves_are_removed_next_time(self):
        self.add_host('s3')
        self.brake_here()
        pids = self.tmp / 'pids'
        result = self.gate('run', '--', f'sleep 60 & echo $! > {pids}; echo leftover > junk.txt')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.pid_alive(int(pids.read_text())))
        record = self.records()[-1]
        self.assertTrue(record['content_changed'], 'junk.txt is new content there')
        self.assertFalse(record['reusable'])
        self.assertTrue((self.tree('s3') / 'junk.txt').exists())
        result = self.gate('run', '--', f'ls > {self.tmp}/files')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('junk.txt', (self.tmp / 'files').read_text().split())
        self.assertTrue(self.records()[-1]['reusable'])

    def test_a_change_here_during_a_run_there_is_content_changed(self):
        self.add_host('s3')
        self.brake_here()
        result = self.gate('run', '--', f'echo z = 3 >> {self.repo}/app.py')
        self.assertEqual(result.returncode, 0, result.stderr)
        record = self.records()[-1]
        self.assertEqual(record['host'], 's3')
        self.assertTrue(record['content_changed'])
        self.assertFalse(record['reusable'])

    def test_a_scoped_suite_there_counts_only_changes_in_its_scope_as_here(self):
        """A registered suite with depends_on: an edit, deletion or rename outside its scope
        during the run there leaves the result reusable, as it would here; one inside does
        not."""
        (self.repo / 'web').mkdir()
        (self.repo / 'web/t.py').write_text('t = 1\n')
        (self.repo / 'docs').mkdir()
        (self.repo / 'docs/x.md').write_text('x\n')
        (self.repo / 'docs/y.md').write_text('y\n')
        (self.repo / 'web/u.py').write_text('u = 1\n')
        cases = (('echo z >> ../docs/x.md', False), ('rm ../docs/y.md', False),
                 ('mv ../docs/x.md ../docs/moved.md', False), ('echo z >> t.py', True),
                 ('rm u.py', True))
        (self.repo / '.suite-gate.json').write_text(json.dumps({'full_suites': [
            {'command': command, 'cwd': 'web', 'depends_on': []} for command, _ in cases]}))
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'suites')
        self.add_host('s3')
        self.brake_here()
        for command, changed in cases:
            with self.subTest(command=command):
                result = self.gate('run', '--reason', 'scope', '--', command,
                                   cwd=self.repo / 'web')
                self.assertEqual(result.returncode, 0, result.stderr)
                record = self.records()[-1]
                self.assertEqual(record['host'], 's3')
                self.assertEqual(record['content_changed'], changed)
                self.assertEqual(record['reusable'], not changed)

    def test_preparation_runs_there_and_a_failed_or_changing_one_is_no_test_result(self):
        self.add_host('s3')
        (self.repo / 'bun.lock').write_text('{}\n')
        log = self.tmp / 'bun-calls'
        self.host_tool('s3', 'bun', f'echo "$PWD $*" >> {log}; exit 1')
        # A failed preparation is a gap; kept for no time here, so the next poll tries again.
        self.brake_here(remote_gap_hours=0)
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: 'preparing . there failed (exit 1)' in
                        (self.waiter_reasons() or [{}])[0].get('s3', ''), message='prep failed')
        self.assertEqual(self.records(), [])
        self.assertEqual(self.runs(), 0)
        self.assertIn('install --frozen-lockfile', log.read_text())
        # A preparation that changes a sent file does not run there either.
        self.host_tool('s3', 'bun', 'echo changed >> app.py')
        self.wait_until(lambda: 'changed during the preparation' in
                        (self.waiter_reasons() or [{}])[0].get('s3', ''), message='prep changed')
        self.assertEqual(self.runs(), 0)
        # A preparation that only adds ignored files is fine; they stay for the next run.
        (self.repo / '.gitignore').write_text('ignored/\n.env.test\nnode_modules/\n')
        self.host_tool('s3', 'bun', 'mkdir -p node_modules && echo dep > node_modules/dep')
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.records()[-1]['host'], 's3')
        self.assertTrue(self.records()[-1]['reusable'])
        self.assertTrue((self.tree('s3') / 'node_modules/dep').exists())

    def test_a_preparation_that_never_ends_is_stopped_and_the_next_host_is_tried(self):
        self.add_host('slow')
        self.add_host('s3')
        (self.repo / 'bun.lock').write_text('{}\n')
        pids = self.tmp / 'bun-pid'
        self.host_tool('slow', 'bun', f'echo $$ > {pids}; exec sleep 60')
        self.host_tool('s3', 'bun', 'exit 0')
        self.brake_here(hosts=['slow', 's3'], remote_prepare_seconds=1)
        result = self.gate('run', '--', self.suite())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('did not finish within 1s; this is not a test result', result.stderr)
        self.assertEqual(self.records()[-1]['host'], 's3')
        self.assertFalse(self.pid_alive(int(pids.read_text())))

    def test_the_suite_sees_no_git_setting_of_the_gate_there(self):
        self.add_host('s3')
        self.brake_here()
        result = self.gate('run', '--', f'env > {self.tmp}/env; d=$(mktemp -d); cd "$d" && '
                           'git init -q && echo a > a && git add a && '
                           'git -c user.name=t -c user.email=t@t commit -qm x && '
                           f'git ls-files > {self.tmp}/listed')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records()[-1]['host'], 's3')
        self.assertEqual((self.tmp / 'listed').read_text(), 'a\n')
        env = (self.tmp / 'env').read_text()
        self.assertNotIn('GIT_INDEX_FILE=', env)
        self.assertNotIn('suite-gate-index', env)

    def test_a_missing_tool_the_preparation_needs_keeps_the_suite_off_that_host(self):
        self.add_host('s3')
        (self.repo / 'bun.lock').write_text('{}\n')
        self.host_tool('s3', 'bun', 'exit 0')
        self.brake_here()
        env_path = self.env['PATH']
        # Only s3's own bin and the basics: no bun anywhere but where the test puts it.
        self.env['PATH'] = f"{self.tmp / 'bin'}:/usr/bin:/bin"
        (self.remotes / 's3/bin/bun').unlink()
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: self.waiter_reasons() == [{'s3': 'missing bun'}],
                        message='missing bun')
        self.env['PATH'] = env_path
        self.unbrake_here()
        self.assertEqual(self.finish(proc)[0], 0)

    def test_interrupting_the_gate_ends_the_process_group_there(self):
        self.add_host('s3')
        self.brake_here()
        pids = self.tmp / 'pids'
        proc = self.start('run', '--', f'sleep 60 & echo $! > {pids}; sleep 60')
        self.wait_until(lambda: pids.exists() and pids.read_text().strip(), message='started')
        leftover = int(pids.read_text())
        self.assertTrue(self.pid_alive(leftover))
        proc.send_signal(signal.SIGINT)
        code, _, err = self.finish(proc)
        self.assertEqual(code, 128 + signal.SIGINT, err)
        self.wait_until(lambda: not self.pid_alive(leftover), timeout=10,
                        message='the group there ended')
        self.assertEqual(self.records(), [])
        self.assertEqual(self.status()['remote'], [])

    def test_a_timeout_ends_the_process_group_there(self):
        self.add_host('s3')
        self.brake_here()
        self.env['SUITE_GATE_SILENCE_SECONDS'] = '1'
        pids = self.tmp / 'pids'
        result = self.gate('run', '--', f'sleep 60 & echo $! > {pids}; sleep 60')
        self.assertEqual(result.returncode, 124, result.stderr)
        self.assertFalse(self.pid_alive(int(pids.read_text())))
        self.assertEqual(self.records()[-1]['host'], 's3')
        self.assertIn('timed_out', self.records()[-1])

    def test_the_light_path_and_affected_runs_stay_here(self):
        self.add_host('s3')
        self.brake_here()
        self.set_config(min_slots=0, max_slots=2, light_min_slots=1, hosts=['s3'])
        result = self.gate('light', '--', 'true')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.ssh_calls(), [])


class ReconnectTests(RemoteMixin, GateCase):
    """A run there outlives a cut connection: the gate reconnects and goes on, the limits are
    judged there, and a host it cannot get back is no test result."""

    def cut(self, name='s3'):
        (self.remotes / name / 'down').touch()

    def mend(self, name='s3'):
        (self.remotes / name / 'down').unlink()

    def limit_minutes(self, minutes):
        (self.repo / '.suite-gate.json').write_text(json.dumps({'time_limit_minutes': minutes}))

    def quick(self, lost=20, **config):
        self.brake_here(remote_lost_seconds=lost, remote_retry_seconds=0.2,
                        remote_heartbeat_seconds=0.3, **config)

    def test_a_cut_connection_is_resumed_where_it_stopped_and_not_judged_here(self):
        """The job goes on there while this gate gets nothing: no silence or time limit is
        judged here, the output goes on from where it stopped, the run is not repeated."""
        self.add_host('s3')
        self.limit_minutes(0.15)  # 9s of running there
        self.env['SUITE_GATE_SILENCE_SECONDS'] = '3'
        self.quick()
        started, go = self.tmp / 'started', self.tmp / 'go'
        suite = (f'echo run >> {self.counter}; echo first; touch {started}; '
                 f'while [ ! -f {go} ]; do sleep 0.2; done; echo err-while-cut >&2; '
                 'for i in 1 2 3 4 5 6; do echo tick $i; sleep 0.5; done; echo second; exit 3')
        began = time.monotonic()
        proc = self.start('run', '--', suite)
        self.wait_until(started.exists, message='the suite started there')
        time.sleep(0.5)
        self.cut()
        time.sleep(1)
        go.touch()  # it writes to stderr while cut off, past ssh's disconnect message
        # Cut off for longer than the silence limit, and until past the time limit here.
        self.wait_until(lambda: self.results('s3')[-1:] and self.results('s3')[-1][0] == 'exit',
                        message='the job ended there')
        while time.monotonic() - began < 11:
            time.sleep(0.2)
        self.mend()
        code, out, err = self.finish(proc)
        self.assertEqual(code, 3, err)
        self.assertIn('lost the connection to s3', err)
        self.assertIn('reconnected to s3', err)
        for line in ('first', *(f'tick {i}' for i in range(1, 7)), 'second'):
            self.assertEqual(out.splitlines().count(line), 1, out)
        self.assertEqual(err.splitlines().count('err-while-cut'), 1, err)
        self.assertNotIn('Broken pipe', err)
        self.assertEqual(self.runs(), 1)
        [record] = self.records()
        self.assertEqual((record['host'], record['exit_code']), ('s3', 3))
        self.assertNotIn('timed_out', record)
        self.assertEqual(self.status()['remote'], [])

    def test_a_pass_there_while_cut_off_is_taken_back_as_a_pass(self):
        self.add_host('s3')
        self.limit_minutes(0.05)  # 3s
        self.quick()
        started = self.tmp / 'started'
        proc = self.start('run', '--', f'echo run >> {self.counter}; touch {started}; '
                                       f'sleep 1; echo done-there; touch {self.tmp}/passed')
        self.wait_until(started.exists, message='started there')
        self.cut()
        self.wait_until((self.tmp / 'passed').exists, message='passed')
        time.sleep(3)  # past the time limit here
        self.mend()
        code, out, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertEqual(out.count('done-there'), 1)
        self.assertEqual(self.runs(), 1)
        record = self.records()[-1]
        self.assertTrue(record['reusable'])
        self.assertNotIn('timed_out', record)

    def test_a_run_past_its_limit_there_while_cut_off_is_timed_out(self):
        self.add_host('s3')
        self.limit_minutes(0.05)  # 3s
        self.quick()
        started, pids = self.tmp / 'started', self.tmp / 'pids'
        proc = self.start('run', '--', f'sleep 60 & echo $! > {pids}; touch {started}; '
                                       'while :; do echo still; sleep 0.3; done')
        self.wait_until(started.exists, message='started there')
        self.cut()
        self.wait_until(lambda: self.results('s3')[-1:] and self.results('s3')[-1][0] == 'limit',
                        message='stopped there at its limit')
        self.assertFalse(self.pid_alive(int(pids.read_text())))
        self.mend()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 124, err)
        record = self.records()[-1]
        self.assertEqual(record['host'], 's3')
        self.assertEqual(record['timed_out']['limit_source'],
                         'time_limit_minutes in .suite-gate.json')
        self.assertFalse(record['reusable'])

    def test_a_host_not_back_within_the_limit_is_no_result_and_the_suite_queues_here(self):
        self.add_host('s3')
        self.quick(lost=2)
        started, hold = self.tmp / 'started', self.tmp / 'hold'
        hold.touch()
        proc = self.start('run', '--', f'echo run >> {self.counter}; touch {started}; '
                                       f'while [ -f {hold} ]; do sleep 0.2; done')
        self.wait_until(started.exists, message='started there')
        self.cut()
        # The watchdog there gets no heartbeat and stops the job; this gate gives up.
        self.wait_until(lambda: ['lost'] in [r[:1] for r in self.results('s3')], timeout=15,
                        message='the watchdog stopped the job there')
        self.wait_until(lambda: self.waiter_reasons() == [{'s3': (
            'an earlier run of this work tree there is not confirmed ended yet, so its cache '
            'is not used')}], timeout=15, message='queued here again, s3 held')
        self.assertEqual(self.records(), [])
        [held] = self.status()['remote']
        self.assertEqual(held['phase'], 'unconfirmed')
        hold.unlink()
        self.unbrake_here()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertIn('not a test result', err)
        [record] = self.records()
        self.assertIsNone(record['host'])
        self.assertEqual(self.runs(), 2)

    def test_a_stalled_connection_counts_from_the_last_answer_and_is_given_up(self):
        """The connection hangs without closing, so ssh never reports it: the budget runs
        from the host's last answer to a heartbeat, the gate hangs up and gives the run up."""
        self.add_host('s3')
        self.quick(lost=2)
        started, hold = self.tmp / 'started', self.tmp / 'hold'
        hold.touch()
        proc = self.start('run', '--', f'echo run >> {self.counter}; touch {started}; '
                                       f'while [ -f {hold} ]; do sleep 0.2; done')
        self.wait_until(lambda: started.exists() and self.following_suite(),
                        message='followed there')
        (self.remotes / 's3/freeze').touch()
        self.wait_until(lambda: self.waiter_reasons() != [], timeout=15,
                        message='given up and queued here again')
        self.assertEqual(self.records(), [])
        (self.remotes / 's3/freeze').unlink()
        hold.unlink()
        self.unbrake_here()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertIn('no answer from s3 for 2s', err)
        # Only the second run is recorded, here or on s3 again once it answers.
        [record] = self.records()
        self.assertEqual(record['exit_code'], 0)
        self.assertEqual(self.runs(), 2)

    def test_a_host_that_answers_again_only_after_the_limit_is_given_up(self):
        """The open connection stalls, new ones work: once remote_lost_seconds have passed
        since the last answer, an answer that comes after does not take the run back."""
        self.add_host('s3')
        self.quick(lost=2)
        started, hold = self.tmp / 'started', self.tmp / 'hold'
        hold.touch()
        proc = self.start('run', '--', f'echo run >> {self.counter}; touch {started}; '
                                       f'while [ -f {hold} ]; do sleep 0.2; done')
        self.wait_until(lambda: started.exists() and self.following_suite(),
                        message='followed there')
        (self.remotes / 's3/stall').touch()
        self.wait_until(lambda: self.waiter_reasons() != [] or self.runs() > 1, timeout=15,
                        message='given up')
        hold.unlink()
        (self.remotes / 's3/stall').unlink()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertIn('it answered again too late', err)
        [record] = self.records()
        self.assertEqual(self.runs(), 2)

    def test_one_dropped_stream_is_followed_again_while_the_other_holds(self):
        """Only the connection carrying stdout drops: it is followed again while the job
        still runs, not when the job ends, and no output is lost or doubled."""
        self.add_host('s3')
        self.quick()
        started, go = self.tmp / 'started', self.tmp / 'go'
        proc = self.start('run', '--', f'touch {started}; echo before; echo e1 >&2; '
                                       f'while [ ! -f {go} ]; do sleep 0.2; done; '
                                       'echo after; echo e2 >&2')
        self.wait_until(lambda: started.exists() and self.following_suite(),
                        message='followed there')
        follows = len(self.ssh_calls('s3'))
        (self.remotes / 's3/cut-if').write_text('.out"')
        self.wait_until(lambda: not (self.remotes / 's3/cut-if').exists(), message='cut')
        self.wait_until(lambda: any('.out"' in c['command'] for c in
                                    self.ssh_calls('s3')[follows:]), timeout=15,
                        message='stdout followed again while the job runs')
        go.touch()
        code, out, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertEqual(out.splitlines().count('before'), 1, out)
        self.assertEqual(out.splitlines().count('after'), 1, out)
        self.assertEqual(err.splitlines().count('e1'), 1, err)
        self.assertEqual(err.splitlines().count('e2'), 1, err)

    def following_suite(self):
        """The gate follows job 2 (job 1 prepares): its ssh is open."""
        return any(c['command'].startswith('sh -c')
                   and re.search(r'job-[0-9a-f]{8}-2\b', c['command'])
                   for c in self.ssh_calls('s3'))

    def test_the_watchdog_ends_the_group_when_heartbeats_stop_and_the_cache_waits_for_it(self):
        """The gate is killed outright: its job there ends by itself once no heartbeat came
        for remote_lost_seconds, leaving `lost`; until a gate confirms that, the work tree's
        cache there is not used again."""
        self.add_host('s3')
        self.quick(lost=3)
        pids = self.tmp / 'pids'
        first = self.start('run', '--', f'sleep 60 & echo $! > {pids}; sleep 60')
        self.wait_until(lambda: pids.exists() and pids.read_text().strip(), message='started')
        leftover = int(pids.read_text())
        first.kill()
        first.communicate()
        self.wait_until(lambda: [h['phase'] for h in self.status()['remote']] == ['unconfirmed'],
                        message='held as unconfirmed')
        self.cut()
        second = self.start('run', '--', self.suite())
        self.wait_until(lambda: self.waiter_reasons() == [{'s3': (
            'an earlier run of this work tree there is not confirmed ended yet, so its cache '
            'is not used')}], message='not sent to the same cache')
        self.assertEqual(self.status()['remote_gaps'], [], 'an unconfirmed run is no gap')
        self.wait_until(lambda: not self.pid_alive(leftover)
                        and ['lost'] in [r[:1] for r in self.results('s3')], timeout=15,
                        message='the watchdog ended the group and left `lost`')
        self.assertEqual(self.runs(), 0)
        self.mend()
        code, _, err = self.finish(second)
        self.assertEqual(code, 0, err)
        self.assertIn('confirmed ended', err)
        self.assertEqual(self.records()[-1]['host'], 's3')
        self.assertEqual(self.status()['remote'], [])

    def test_an_old_job_another_live_gate_is_confirming_is_left_to_it(self):
        """Only one gate at a time ends what an unconfirmed holder left in its cache: while
        a live gate has taken it, others neither stop jobs there nor claim the cache."""
        self.add_host('s3')
        self.quick()
        gate = self.gate_module()
        cache = gate.remote_cache(self.repo)
        me = {'id': 'other-gate', 'pid': os.getpid(), 'start': gate.proc_stat(os.getpid())[2]}
        held = dict(me, id='old-run', pid=1, start='0', host='s3', cache=cache,
                    phase='unconfirmed', since=time.time(), agent='old', cwd=str(self.repo),
                    command='x', confirming=me)
        self.state.mkdir(parents=True, exist_ok=True)
        (self.state / 'state.json').write_text(json.dumps({'remote': [held]}))
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: self.waiter_reasons() == [{'s3': (
            'an earlier run of this work tree there is not confirmed ended yet, so its cache '
            'is not used')}], message='left to the other gate')
        time.sleep(0.5)
        [still] = self.status()['remote']
        self.assertEqual((still['id'], still['confirming']['id']), ('old-run', 'other-gate'))
        # The other gate is gone: its claim lapses and this gate ends the old job.
        with open(self.state / 'state.lock', 'a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            state = json.loads((self.state / 'state.json').read_text())
            for holder in state['remote']:
                holder['confirming'] = dict(me, start='0')
            (self.state / 'state.json').write_text(json.dumps(state))
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertIn('confirmed ended', err)
        self.assertEqual(self.records()[-1]['host'], 's3')

    def gate_module(self):
        from test_suite_gate import gate
        return gate

    def test_heartbeats_keep_a_run_longer_than_the_limit_going(self):
        self.add_host('s3')
        self.quick(lost=2)
        result = self.gate('run', '--', f'{self.suite(sleep=4)}')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records()[-1]['host'], 's3')

    def test_a_suite_killed_by_a_signal_or_over_the_memory_cap_there_fails_as_usual(self):
        self.add_host('s3')  # its systemd-run fails, so the watchdog caps the memory
        self.quick(remote_mem_gb=0.03)
        result = self.gate('run', '--', 'kill -9 $$')
        self.assertEqual(result.returncode, 137, result.stderr)
        self.assertNotIn('timed_out', self.records()[-1])
        hog = f'{sys.executable} -c "b = bytearray(200 * 2**20); import time; time.sleep(30)"'
        result = self.gate('run', '--', hog)
        self.assertEqual(result.returncode, 137, result.stderr)
        self.assertIn('used more than', result.stderr)
        record = self.records()[-1]
        self.assertEqual((record['host'], record['exit_code']), ('s3', 137))
        self.assertNotIn('timed_out', record)


class RemoteRerunTests(RemoteMixin, RerunCase):
    def test_failed_files_rerun_on_the_same_host_in_the_same_cache(self):
        self.add_host('s3')
        self.project({'web': 'bun test {tests}'}, RerunCase.BUN_FILES)
        self.plan('bun', ('bun-fail.txt', 1), ('bun-pass.txt', 0))
        self.brake_here()
        result = self.run_suite('bun test ./tests', cwd='web')
        self.assertEqual(result.returncode, 0, result.stderr)
        record = self.only_record()
        self.assertEqual(record['host'], 's3')
        self.assertTrue(record['rerun_only'])
        web = str(self.tree('s3') / 'web')
        self.assertEqual([c[1] for c in self.calls()], [web, web])
        self.assertEqual(self.calls()[1][2], ['test', 'tests/a.test.ts', 'tests/sub/b.test.ts'])


if __name__ == '__main__':
    unittest.main()
