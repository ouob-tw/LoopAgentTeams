"""What a directory needs on another host (the registry's remote_needs: a check and an
optional install; remote_checks: a check alone), and the gaps a host is kept off a
directory for: found before anything runs there (a check failing without an install, an
install failing or not making its check pass, a failed preparation), remembered in the
shared state until the needs change or remote_gap_hours pass, shown by `status`. The other
hosts are directories under remotes/ reached through the fake `ssh` (see install_fake_ssh);
no test reaches a real host or the real config."""
import json
import os
import shutil
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_suite_gate import GateCase  # noqa: E402
from test_suite_gate_remote import RemoteMixin  # noqa: E402

TOOL_CHECK = 'command -v mytool'


def install_tool(log=None, extra=''):
    """An install putting `mytool` in ~/.local/bin (on the PATH the gate gives a host)."""
    note = f'echo "$PWD $MARK" >> {log}; ' if log else ''
    return (f'{note}echo installing mytool; {extra}mkdir -p "$HOME/.local/bin" && '
            'printf "#!/bin/sh\\n" > "$HOME/.local/bin/mytool" && '
            'chmod +x "$HOME/.local/bin/mytool"')


class NeedsCase(RemoteMixin, GateCase):
    def needs(self, needs=None, checks=None):
        data = {}
        if needs is not None:
            data['remote_needs'] = needs
        if checks is not None:
            data['remote_checks'] = checks
        (self.repo / '.suite-gate.json').write_text(json.dumps(data))

    def gaps(self):
        return self.status()['remote_gaps']

    def reason(self, host='s3'):
        return (self.waiter_reasons() or [{}])[0].get(host, '')

    def has_tool(self, host):
        return (self.remotes / host / 'home/.local/bin/mytool').exists()


class InstallTests(NeedsCase):
    def test_a_failing_check_with_an_install_is_installed_there_then_the_suite_goes(self):
        self.add_host('s3')
        log = self.tmp / 'installs'
        self.needs({'.': [{'check': TOOL_CHECK, 'install': install_tool(log)}]})
        self.brake_here(hosts=[{'host': 's3', 'env': {'MARK': 'host-env'}}])
        result = self.gate('run', '--', self.suite())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records()[-1]['host'], 's3')
        self.assertIn('[s3 install] installing mytool', result.stderr)
        # In the login directory, with the host entry's env, as the checks run.
        self.assertEqual(log.read_text().split(),
                         [str(self.remotes / 's3/home'), 'host-env'])
        self.assertEqual(self.gaps(), [])
        # The check passes now: no install the next time.
        again = self.gate('run', '--', self.suite() + ' # again')
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(self.records()[-1]['host'], 's3')
        self.assertNotIn('install]', again.stderr)
        self.assertEqual(len(log.read_text().splitlines()), 1)

    def test_the_install_output_shows_while_it_runs_and_counts_in_the_preparation_limit(self):
        self.add_host('s3')
        go = self.tmp / 'go'
        self.needs({'.': [{'check': TOOL_CHECK, 'install': install_tool(
            extra=f'echo step-one; while [ ! -f {go} ]; do sleep 0.05; done; ')}]})
        self.brake_here()
        proc = self.start('run', '--', self.suite())
        self.read_until(proc, 'stderr', '[s3 install] step-one')
        self.assertEqual(self.runs(), 0)
        go.touch()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.records()[-1]['host'], 's3')
        # The install and the preparation share remote_prepare_seconds: 2s each fit in a
        # 3s limit alone, not together (the check passes once per install, so each poll
        # installs again). A time limit is no gap.
        self.add_host('lab')
        (self.repo / 'bun.lock').write_text('{}\n')
        self.host_tool('lab', 'bun', 'sleep 2')
        self.needs({'.': [{'check': 'test -f "$HOME/once" && rm "$HOME/once"',
                           'install': 'sleep 2; touch "$HOME/once"'}]})
        self.brake_here(hosts=['lab'], remote_prepare_seconds=3)
        proc = self.start('run', '--', self.suite() + ' # lab')
        self.wait_until(lambda: 'preparing . there did not finish within 3s' in
                        self.reason('lab'), message='the preparation ran out of time')
        self.assertEqual(self.gaps(), [])
        self.unbrake_here()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0)
        self.assertIsNone(self.records()[-1]['host'], err)

    def test_an_install_that_fails_or_leaves_its_check_failing_tries_the_next_host(self):
        self.add_host('a')
        self.add_host('b')
        self.add_host('c')
        self.host_tool('a', 'fetch-tool', 'echo "fetch-tool: 404 Not Found" >&2; exit 7')
        self.needs({'.': [{'check': TOOL_CHECK,
                           'install': 'fetch-tool || exit $?; echo nothing-installed'}]})
        self.host_tool('c', 'fetch-tool', install_tool())
        self.brake_here(hosts=['a', 'b', 'c'])
        result = self.gate('run', '--', self.suite())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records()[-1]['host'], 'c')
        self.assertIn('[a install] fetch-tool: 404 Not Found', result.stderr)
        self.assertIn(f'not running on a: installing for the check `{TOOL_CHECK}` failed '
                      '(exit 7): fetch-tool: 404 Not Found', result.stderr)
        # b has no fetch-tool: the install exits 127.
        self.assertIn(f'not running on b: installing for the check `{TOOL_CHECK}` failed '
                      '(exit 127)', result.stderr)
        self.assertIn('next step: add a check with an install', result.stderr)
        gaps = {g['host']: g for g in self.gaps()}
        self.assertEqual(sorted(gaps), ['a', 'b'])
        self.assertEqual(gaps['a']['dir'], '.')
        self.assertEqual(gaps['a']['project'], str(self.repo))
        self.assertIn('fetch-tool: 404 Not Found', gaps['a']['missing'])
        # An install that exits 0 but leaves the check failing is a gap as well.
        self.host_tool('c', 'fetch-tool', 'echo pretended')
        os.remove(self.remotes / 'c/home/.local/bin/mytool')
        self.needs({'.': [{'check': TOOL_CHECK,
                           'install': 'fetch-tool || exit $?; echo changed-install'}]})
        proc = self.start('run', '--', self.suite() + ' # all lack it')
        self.wait_until(lambda: 'fails after the installs' in self.reason('c'),
                        message='c kept off')
        [reasons] = self.waiter_reasons()
        self.assertTrue(all(why.startswith('a gap since ') for why in reasons.values()),
                        reasons)
        shown = self.gate('status').stdout
        self.assertIn('Gaps on other hosts (3; ', shown)
        self.assertIn('admin rights, hand it to the advisor', shown)
        self.assertIn(f'  c  {self.repo}  since ', shown)
        self.assertIn(f'missing: the project check fails after the installs: {TOOL_CHECK}',
                      shown)
        self.assertIn('    not on c: a gap since ', shown)
        # None usable: it queues here as before and runs here once this host frees up.
        self.unbrake_here()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertIsNone(self.records()[-1]['host'])

    def test_a_tool_the_gate_needs_can_come_from_an_install(self):
        self.add_host('s3')
        (self.repo / 'bun.lock').write_text('{}\n')
        self.needs({'.': [{'check': 'command -v bun', 'install': (
            'mkdir -p "$HOME/.local/bin" && printf "#!/bin/sh\\necho bun-ran\\n" > '
            '"$HOME/.local/bin/bun" && chmod +x "$HOME/.local/bin/bun"')}]})
        self.brake_here()
        # Only s3's own bin and the basics: no bun anywhere until the install puts one.
        self.env['PATH'] = f"{self.tmp / 'bin'}:/usr/bin:/bin"
        result = self.gate('run', '--', self.suite())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records()[-1]['host'], 's3')
        self.assertIn('[s3 prepare] bun-ran', result.stderr)

    def test_a_tool_sending_needs_is_never_waited_for(self):
        self.add_host('s3')
        self.needs({'.': [{'check': 'false', 'install': 'true'}]})
        self.host_tool('s3', 'setsid', 'exit 1')
        (self.remotes / 's3/bin/setsid').unlink()
        self.brake_here()
        self.env['PATH'] = f"{self.tmp / 'bin'}:/usr/bin:/bin"
        # Only the basics, without setsid: copy them into a bin of their own.
        basics = self.tmp / 'basics'
        basics.mkdir()
        for tool in ('sh', 'git', 'rsync', 'tail', 'xargs', 'ps', 'awk', 'sed', 'cat', 'id',
                     'mkdir', 'date', 'printf', 'rm', 'env', 'python3'):
            found = shutil.which(tool, path='/usr/bin:/bin')
            if found:
                (basics / tool).symlink_to(found)
        self.env['PATH'] = f"{self.tmp / 'bin'}:{basics}"
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: self.reason() == 'missing setsid', message='missing setsid')
        self.env['PATH'] = os.environ['PATH']
        self.unbrake_here()
        self.assertEqual(self.finish(proc)[0], 0)
        self.assertEqual(self.gaps(), [])

    def test_an_install_that_breaks_a_passing_check_is_a_gap_not_a_test_run(self):
        self.add_host('s3')
        home = self.remotes / 's3/home'
        (home / 'v1').touch()
        self.needs({'.': [{'check': 'test -f "$HOME/v1"'},
                          {'check': 'test -f "$HOME/v2"',
                           'install': 'rm -f "$HOME/v1"; touch "$HOME/v2"'}]})
        self.brake_here()
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: 'the project check fails after the installs: test -f "$HOME/v1"'
                        in self.reason(), message='the broken check is a gap')
        self.unbrake_here()
        self.assertEqual(self.finish(proc)[0], 0)
        self.assertEqual([r['host'] for r in self.records()], [None])
        self.assertEqual([g['host'] for g in self.gaps()], ['s3'])

    def test_what_a_failing_check_prints_is_kept_in_its_gap(self):
        self.add_host('s3')
        self.host_tool('s3', 'check-tools', 'echo checking >&2; echo "missing libvips" >&2; '
                                           'echo "TOKEN=old-secret"; exit 1')
        self.host_tool('s3', 'legacy-check', 'echo "TOKEN=legacy-secret" >&2; exit 1')
        self.needs({'.': ['check-tools']}, checks={'.': ['legacy-check']})
        self.brake_here()
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: self.gaps(), message='a gap')
        self.unbrake_here()
        self.assertEqual(self.finish(proc)[0], 0)
        [gap] = self.gaps()
        # Its stderr only: what it printed to stdout goes nowhere.
        # A remote_checks entry keeps none of its output.
        self.assertEqual(gap['missing'], 'the project check failed: check-tools (checking | '
                                         'missing libvips); legacy-check')
        state = (self.state / 'state.json').read_text()
        self.assertNotIn('old-secret', state)
        self.assertNotIn('legacy-secret', state)

    def test_an_install_using_sudo_or_su_is_dropped_and_its_check_kept(self):
        for install in ('sudo apt-get install -y mytool', 'echo x | su -c "make install"'):
            with self.subTest(install=install):
                host = f'h{len(install)}'
                self.add_host(host)
                marker = self.remotes / host / 'install-ran'
                self.host_tool(host, 'sudo', f'touch {marker}')
                self.host_tool(host, 'su', f'touch {marker}')
                # An entry for another directory is read and warned about as well.
                self.needs({'.': [{'check': TOOL_CHECK, 'install': install}],
                            'elsewhere': [{'check': 'true', 'install': 'sudo make install'}]})
                self.brake_here(hosts=[host])
                proc = self.start('run', '--', f'{self.suite()} # {host}')
                self.wait_until(lambda: f'the project check failed: {TOOL_CHECK}'
                                in self.reason(host), message='kept off by its check')
                self.unbrake_here()
                code, _, err = self.finish(proc)
                self.assertEqual(code, 0, err)
                self.assertIsNone(self.records()[-1]['host'])
                self.assertEqual(err.count('uses sudo or su; the gate never installs with '
                                           'admin rights'), 2, err)
                self.assertFalse(marker.exists(), 'the install never ran')
                self.assertNotIn('install]', err)

    def test_a_sudo_install_is_warned_about_by_a_run_that_stays_here(self):
        self.add_host('s3')
        self.needs({'.': [{'check': TOOL_CHECK, 'install': 'sudo make install'}]})
        self.fake_host(io=0.0)
        self.set_config(min_slots=0, max_slots=2, remote_connect_seconds=1, hosts=['s3'])
        result = self.gate('run', '--', self.suite())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIsNone(self.records()[-1]['host'])
        self.assertIn('uses sudo or su; the gate never installs with admin rights', result.stderr)

    def test_a_failing_check_without_an_install_is_a_gap_even_when_a_tool_is_missing(self):
        self.add_host('s3')
        (self.repo / 'bun.lock').write_text('{}\n')
        self.needs(checks={'.': ['command -v bun']})
        self.brake_here()
        self.env['PATH'] = f"{self.tmp / 'bin'}:/usr/bin:/bin"
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: self.gaps(), message='a gap')
        self.unbrake_here()
        self.assertEqual(self.finish(proc)[0], 0)
        [gap] = self.gaps()
        self.assertEqual(gap['missing'], 'the project check failed: command -v bun')

    def test_an_old_check_without_an_install_keeps_working_and_is_a_gap(self):
        self.add_host('s3')
        self.add_host('lab')
        self.host_tool('lab', 'mytool', 'exit 0')
        self.needs(checks={'.': [TOOL_CHECK]})
        self.brake_here(hosts=['s3', 'lab'])
        result = self.gate('run', '--', self.suite())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records()[-1]['host'], 'lab')
        [gap] = self.gaps()
        self.assertEqual((gap['host'], gap['missing']),
                         ('s3', f'the project check failed: {TOOL_CHECK}'))

    def test_a_host_whose_account_is_uid_0_runs_no_install(self):
        self.add_host('s3')
        self.host_tool('s3', 'id', 'echo 0')
        log = self.tmp / 'installs'
        self.needs({'.': [{'check': TOOL_CHECK, 'install': install_tool(log)}]})
        self.brake_here()
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: self.reason() == '那台帳號是管理員', message='admin host')
        self.unbrake_here()
        self.assertEqual(self.finish(proc)[0], 0)
        self.assertFalse(log.exists())
        self.assertEqual(self.gaps(), [])


class GapMemoryTests(NeedsCase):
    def test_a_gap_keeps_the_host_off_until_the_needs_change_or_it_expires(self):
        self.add_host('s3')
        self.needs({'.': [{'check': TOOL_CHECK}]})
        self.brake_here()
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: self.reason().startswith('a gap since '), message='a gap')
        [gap] = self.gaps()
        self.assertEqual(gap['first'], gap['last'])
        # Kept: later polls and runs do not even reach the host.
        calls = len(self.ssh_calls('s3'))
        time.sleep(0.5)
        self.assertEqual(len(self.ssh_calls('s3')), calls)
        # The needs change (an install is added): tried again, installed, sent.
        self.needs({'.': [{'check': TOOL_CHECK, 'install': install_tool()}]})
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.records()[-1]['host'], 's3')
        self.assertEqual(self.gaps(), [], 'a host that ran it again has no gap')
        # A gap expires after remote_gap_hours.
        os.remove(self.remotes / 's3/home/.local/bin/mytool')
        self.needs({'.': [{'check': TOOL_CHECK}]})
        self.brake_here(remote_gap_hours=0.001)  # 3.6s
        proc = self.start('run', '--', self.suite() + ' # expiry')
        self.wait_until(lambda: self.reason().startswith('a gap since '), message='gap again')
        calls = len(self.ssh_calls('s3'))
        self.host_tool('s3', 'mytool', 'exit 0')
        self.wait_until(lambda: len(self.ssh_calls('s3')) > calls, timeout=10,
                        message='tried again after the gap expired')
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.records()[-1]['host'], 's3')

    def saved(self):
        return json.loads((self.state / 'state.json').read_text())

    def kept_gaps(self):
        return self.saved()['remote_gaps']

    def test_a_gap_is_kept_per_host_project_and_directory_with_its_times_and_fingerprint(self):
        self.add_host('s3')
        (self.repo / 'svc').mkdir()
        self.needs({'svc': [{'check': TOOL_CHECK}]})
        self.brake_here()
        proc = self.start('run', '--', self.suite(), cwd=self.repo / 'svc')
        self.wait_until(lambda: self.reason().startswith('a gap since '), message='a gap')
        [(key, first)] = self.kept_gaps().items()
        self.assertEqual(key, f's3\t{self.repo.resolve()}\tsvc')
        self.assertEqual((first['host'], first['project'], first['dir']),
                         ('s3', str(self.repo.resolve()), 'svc'))
        self.assertIn('mytool', first['missing'])
        self.assertTrue(first['fingerprint'])
        # Another directory of the project has its own key (none here): it still goes there.
        other = self.gate('run', '--', self.suite() + ' # root')
        self.assertEqual(other.returncode, 0, other.stderr)
        self.assertEqual(self.records()[-1]['host'], 's3')
        self.assertEqual(list(self.kept_gaps()), [key])
        # The needs of svc change (still failing): tried again; the first time stays, the
        # last one and the fingerprint are renewed.
        time.sleep(1.1)
        self.needs({'svc': [{'check': 'command -v other'}]})
        self.wait_until(lambda: self.kept_gaps().get(key, {}).get('last_s') != first['last_s'],
                        timeout=10, message='the gap renewed')
        again = self.kept_gaps()[key]
        self.assertEqual(again['first'], first['first'])
        self.assertGreater(again['last_s'], first['last_s'])
        self.assertNotEqual(again['last'], first['last'])
        self.assertNotEqual(again['fingerprint'], first['fingerprint'])
        self.unbrake_here()
        self.assertEqual(self.finish(proc)[0], 0)

    def test_without_remote_gap_hours_a_gap_expires_after_24_hours(self):
        self.add_host('s3')
        self.needs({'.': [{'check': TOOL_CHECK}]})
        self.brake_here()  # no remote_gap_hours: the default
        self.assertEqual(self.status()['config']['remote_gap_hours'], 24.0)
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: self.reason().startswith('a gap since '), message='a gap')
        self.assertIn('24h after', self.reason())
        [(key, gap)] = self.kept_gaps().items()

        def seen(hours_ago):
            state = self.saved()
            state['remote_gaps'][key]['last_s'] = time.time() - hours_ago * 3600
            (self.state / 'state.json').write_text(json.dumps(state))
        # Seen 23 hours ago: still kept, the host is not reached.
        seen(23)
        calls = len(self.ssh_calls('s3'))
        time.sleep(0.5)
        self.assertEqual(len(self.ssh_calls('s3')), calls)
        # Seen 25 hours ago: expired, the host is tried again.
        seen(25)
        self.host_tool('s3', 'mytool', 'exit 0')
        self.wait_until(lambda: len(self.ssh_calls('s3')) > calls, timeout=10,
                        message='tried again after 24 hours')
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.records()[-1]['host'], 's3')

    def test_a_gap_is_per_directory_and_a_failed_preparation_is_one(self):
        self.add_host('s3')
        (self.repo / 'svc').mkdir()
        (self.repo / 'svc/bun.lock').write_text('{}\n')
        self.host_tool('s3', 'bun', 'echo "error: lockfile had changes, but lockfile is '
                                    'frozen" >&2; exit 1')
        self.brake_here()
        proc = self.start('run', '--', self.suite(), cwd=self.repo / 'svc')
        self.wait_until(lambda: 'preparing svc there failed (exit 1): error: lockfile had '
                        'changes' in self.reason(), message='the preparation gap')
        [gap] = self.gaps()
        self.assertEqual((gap['host'], gap['dir']), ('s3', 'svc'))
        # Another directory still goes there.
        other = self.gate('run', '--', self.suite() + ' # root')
        self.assertEqual(other.returncode, 0, other.stderr)
        self.assertEqual(self.records()[-1]['host'], 's3')
        self.unbrake_here()
        self.assertEqual(self.finish(proc)[0], 0)
        self.assertIsNone(self.records()[-1]['host'])
        shown = self.gate('status').stdout
        self.assertIn(f'  s3  {self.repo}/svc  since ', shown)

    def test_problems_on_the_way_are_no_gap_and_the_host_is_tried_again(self):
        cases = {
            'rsync': lambda host: self.host_tool(host, 'rsync', 'exit 12'),
            'tampered': lambda host: self.host_tool(
                host, 'rsync', '/usr/bin/rsync "$@"; code=$?\n'
                'for f in "$HOME"/.cache/suite-gate/remote/*/*/tree/app.py; do '
                '[ -f "$f" ] && echo tampered >> "$f"; done\nexit $code'),
            'slow': lambda host: self.host_tool(host, 'bun', 'exec sleep 30'),
            'cut': lambda host: self.host_tool(
                host, 'bun', f'touch {self.remotes / host}/down; exec sleep 30'),
        }
        expect = {'rsync': 'sending the files failed: rsync exited',
                  'tampered': 'differs from this work tree after sending it',
                  'slow': 'did not finish within 1s; this is not a test result',
                  'cut': 'there was cut off: no answer from'}
        (self.repo / 'bun.lock').write_text('{}\n')
        for name, spoil in cases.items():
            with self.subTest(case=name):
                host = f'x-{name}'
                self.add_host(host)
                if name != 'slow':
                    self.host_tool(host, 'bun', 'exit 0')
                spoil(host)
                self.brake_here(hosts=[host], remote_lost_seconds=1, remote_retry_seconds=0.2,
                                **({'remote_prepare_seconds': 1} if name == 'slow' else {}))
                proc = self.start('run', '--', f'{self.suite()} # {name}')
                if name == 'cut':  # then the host is down: its run there is unconfirmed
                    self.wait_until(lambda: [h.get('phase') for h in self.status()['remote']]
                                    == ['unconfirmed'], timeout=30, message='cut off')
                else:
                    self.wait_until(lambda: expect[name] in self.reason(host), timeout=30,
                                    message=expect[name])
                self.assertEqual(self.gaps(), [])
                # Put right, the next poll sends it there.
                (self.remotes / host / 'down').unlink(missing_ok=True)
                (self.remotes / host / 'bin/rsync').unlink(missing_ok=True)
                self.host_tool(host, 'bun', 'exit 0')
                code, _, err = self.finish(proc)
                self.assertEqual(code, 0, err)
                self.assertIn(expect[name], err)
                self.assertEqual(self.records()[-1]['host'], host)
                self.assertEqual(self.gaps(), [])


class CleanRemoteKeepsTests(NeedsCase):
    def test_clean_remote_removes_only_its_cache_not_what_was_installed_there(self):
        self.add_host('s3')
        self.needs({'.': [{'check': TOOL_CHECK, 'install': install_tool()}]})
        self.brake_here()
        result = self.gate('run', '--', self.suite())
        self.assertEqual(result.returncode, 0, result.stderr)
        home = self.remotes / 's3/home'
        python = home / '.local/share/uv/python/cpython-3.13.1-linux-x86_64-gnu/bin/python3'
        python.parent.mkdir(parents=True)
        python.write_text('#!/bin/sh\n')
        (home / 'notes.txt').write_text('mine\n')
        [cache] = (home / '.cache/suite-gate/remote').glob('*/*')
        stamp = time.time() - 20 * 86400
        os.utime(cache / 'used', (stamp, stamp))
        cleaned = self.gate('clean-remote', '--days', '7')
        self.assertEqual(cleaned.returncode, 0, cleaned.stderr)
        self.assertIn('removed 1 cache(s)', cleaned.stdout)
        self.assertFalse(cache.exists())
        self.assertTrue(self.has_tool('s3'), 'the installed tool stays')
        self.assertTrue(python.exists(), 'the Python uv installed stays')
        self.assertEqual((home / 'notes.txt').read_text(), 'mine\n')


if __name__ == '__main__':
    unittest.main()
