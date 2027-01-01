import contextlib
import fcntl
import hashlib
import importlib.util
import json
import os
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock
from datetime import datetime
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/suite-gate.py'
sys.path.insert(0, str(Path(__file__).resolve().parent))
import cached_script  # noqa: E402


def load():
    spec = importlib.util.spec_from_file_location('suite_gate', SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


gate = load()
GIB = 2 ** 30


def replace(path, text):
    """Write atomically, so a gate fingerprinting meanwhile never sees a half-written file."""
    tmp = path.with_name(path.name + '.tmp')
    tmp.write_text(text)
    os.replace(tmp, path)


# The host's global, system and environment Git config (e.g. a shared core.hooksPath) stay
# out of tests.
GIT_ENV = dict({k: v for k, v in os.environ.items()
                if not k.startswith(('GIT_CONFIG', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX'))},
               GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM='1',
               GIT_AUTHOR_NAME='t', GIT_AUTHOR_EMAIL='t@t', GIT_COMMITTER_NAME='t',
               GIT_COMMITTER_EMAIL='t@t')


def git(cwd, *args):
    subprocess.run(['git', *args], cwd=cwd, check=True, capture_output=True, text=True,
                   env=GIT_ENV)


def gate_call(case, name, commit):
    """Call a gate function the way LAT's pre-authorization check does, in the case's state."""
    code = (f'import importlib.util, json, sys; from pathlib import Path\n'
            f's = importlib.util.spec_from_file_location("g", {str(SCRIPT)!r})\n'
            'g = importlib.util.module_from_spec(s); s.loader.exec_module(g)\n'
            f'root = Path({str(case.repo)!r})\n'
            f'print(json.dumps(g.{name}(root, {commit!r}, g.load_registry(root))))')
    result = subprocess.run([sys.executable, '-c', code], env=case.env, cwd=case.repo,
                            capture_output=True, text=True, check=True)
    return json.loads(result.stdout)


def run_hook(command, cwd, env=None, hook_cwd=None):
    payload = json.dumps({'hook_event_name': 'PreToolUse', 'tool_name': 'Bash',
                          'tool_input': {'command': command}, 'cwd': str(cwd)})
    return subprocess.run(cached_script.command(SCRIPT, 'hook'), input=payload, text=True,
                          capture_output=True, env=env, timeout=60, cwd=hook_cwd)


def rewrite_of(stderr):
    """The ready-to-run command from a block message (it may span lines)."""
    return stderr.split('\n  ', 1)[1].split('\nOnly the suite', 1)[0]


def mapped_reply(stderr):
    """(affected command, full suite with a purpose) from a mapped project's block message."""
    affected = stderr.split('Run this instead:\n  ', 1)[1].split('\nIt runs the tests', 1)[0]
    full = stderr.split('with a purpose:\n  ', 1)[1].split('\nReplace --reason', 1)[0]
    return affected, full


def rev(cwd, name):
    return subprocess.run(['git', 'rev-parse', name], cwd=cwd, capture_output=True,
                          text=True).stdout.strip()


def until_released(release):
    """A suite that runs until the file exists, or its folder or this test process is gone (#1019)."""
    return (f'while [ -d {release.parent} ] && [ ! -f {release} ] && kill -0 {os.getpid()} 2>/dev/null; '
            'do sleep 0.05; done')


def running_since(pid):
    """The start time of a process that runs (not a zombie), else None."""
    try:
        fields = Path(f'/proc/{pid}/stat').read_text().rpartition(') ')[2].split()
    except OSError:
        return None
    return None if fields[0] == 'Z' else int(fields[19])


def processes_with_tmpdir(root):
    """{(pid, start time): command} of this user's running processes with TMPDIR at or in root."""
    found = {}
    for entry in Path('/proc').iterdir():
        try:
            if not entry.name.isdigit():
                continue
            env = (entry / 'environ').read_bytes().split(b'\0')
            if not any(v == f'TMPDIR={root}'.encode() or v.startswith(f'TMPDIR={root}/'.encode())
                       for v in env):
                continue
            command = (entry / 'cmdline').read_bytes().replace(b'\0', b' ').decode(errors='replace')
        except OSError:
            continue
        if (since := running_since(entry.name)) is not None:
            found[int(entry.name), since] = command
    return found


def end_processes_with_tmpdir(root):
    for pid, since in processes_with_tmpdir(root):
        try:
            if running_since(pid) == since:
                os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


class GateCase(unittest.TestCase):

    def setUp(self):
        root = tempfile.TemporaryDirectory(prefix='suite-gate-test-')
        self.addCleanup(root.cleanup)
        self.tmp = Path(root.name).resolve()
        self.assertEqual(self.tmp.parent, Path(tempfile.gettempdir()).resolve())
        self.state = self.tmp / 'state'
        self.config = self.tmp / 'config.json'
        self.set_config(max_slots=2)
        self.env = dict(GIT_ENV, SUITE_GATE_STATE_DIR=str(self.state), SUITE_GATE_REAP_WAIT='0',
                        SUITE_GATE_CONFIG=str(self.config), HCOM_INSTANCE_NAME='tester',
                        SUITE_GATE_HCOM=str(self.tmp / 'bin/hcom'),
                        HCOM_TAG='t', HOME=str(self.tmp / 'home'),
                        XDG_CONFIG_HOME=str(self.tmp / 'xdg-config'),
                        XDG_STATE_HOME=str(self.tmp / 'xdg-state'),
                        XDG_DATA_HOME=str(self.tmp / 'xdg-data'),
                        XDG_CACHE_HOME=str(self.tmp / 'xdg-cache'),
                        GH_CONFIG_DIR=str(self.tmp / 'gh-config'), TMPDIR=str(self.tmp))
        for name in ('CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'HCOM_TOOL'):
            self.env.pop(name, None)
        self.env.pop('SUITE_GATE_TEST_TODAY', None)
        self.install_fake_gh()
        self.install_fake_ssh()
        self.install_fake_transfers()
        self.install_fake_hcom()
        self.without_scopes()
        self.assertTrue(Path(self.env['SUITE_GATE_STATE_DIR']).resolve().is_relative_to(self.tmp))
        for name in ('gh', 'ssh', 'rsync', 'docker', 'hcom'):
            self.assertEqual(shutil.which(name, path=self.env['PATH']), str(self.tmp / 'bin' / name))
        self.repo = self.tmp / 'repo'
        self.repo.mkdir()
        git(self.repo, 'init', '-q', '-b', 'main')
        (self.repo / 'app.py').write_text('x = 1\n')
        (self.repo / '.gitignore').write_text('ignored/\n.env.test\n')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'init')
        self.counter = self.tmp / 'count'
        self.procs = []
        self.addCleanup(self.stop_procs)

    def install_fake_gh(self):
        self.gh_dir = self.tmp / 'gh'
        self.gh_dir.mkdir()
        fake = self.tmp / 'bin/gh'
        fake.parent.mkdir()
        fake.write_text(f"""#!{sys.executable}
import json, sys
from pathlib import Path
d = Path({str(self.gh_dir)!r})
with open(d / 'calls.jsonl', 'a') as log:
    log.write(json.dumps(sys.argv[1:]) + '\\n')
args = sys.argv[1:]
if args == ['issue', 'list', '--state', 'open', '--label', 'test-cleanup',
            '--json', 'number,url', '--limit', '1', '--repo', 'o/r']:
    print('[]')
elif (len(args) == 12 and args[:3] == ['issue', 'create', '--title'] and args[3]
      and args[4:9] == ['--label', 'test-cleanup', '--label', 'ready-for-agent', '--body']
      and args[9] and args[10:] == ['--repo', 'o/r']):
    print('https://github.com/o/r/issues/7')
else:
    sys.exit('unexpected gh arguments')
""")
        fake.chmod(0o755)
        self.env['PATH'] = f"{fake.parent}{os.pathsep}{self.env['PATH']}"

    def install_fake_ssh(self):
        self.remotes = self.tmp / 'remotes'
        self.remotes.mkdir()
        fake = self.tmp / 'bin/ssh'
        fake.write_text(f"""#!{sys.executable}
import json, os, sys
from pathlib import Path
remotes = Path({str(self.remotes)!r})
options = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=1',
           '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4']
if sys.argv[1:1+len(options)] != options or len(sys.argv) <= len(options) + 2:
    sys.exit('unexpected ssh arguments')
host, *parts = sys.argv[1+len(options):]
if host not in ('s3', 's3-two'):
    sys.exit('unexpected simulated host')
command = ' '.join(parts)
base = remotes / host
if not base.resolve().is_relative_to(remotes) or not base.is_dir() or (base / 'down').exists() or (base / 'freeze').exists():
    print(f'ssh: connect to host {{host}} port 22: Connection timed out', file=sys.stderr)
    sys.exit(255)
home = base / 'home'
if not home.resolve().is_relative_to(base):
    sys.exit('ssh home outside fixture')
home.mkdir(exist_ok=True)
# A fresh login there: none of this machine's environment (a profile's CHROME, say) but
# the basics, so what a host entry's `env` sets is all the suite sees beyond them.
env = {{k: v for k, v in os.environ.items()
       if k in ('LANG', 'LC_ALL', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL')}}
env.update(HOME=str(home), SUITE_GATE_PROC_ROOT=str(base / 'proc'),
           PATH=f"{{base / 'bin'}}:{{os.environ['PATH']}}")
os.chdir(home)
os.execve('/bin/sh', ['sh', '-c', command], env)
""")
        fake.chmod(0o755)

    def install_fake_transfers(self):
        fake = self.tmp / 'bin/rsync'
        fake.write_text(f"""#!{sys.executable}
import os, shutil, sys
from pathlib import Path
root = Path({str(self.tmp)!r})
remotes = root / 'remotes'
source, address = sys.argv[-2:]
host, sep, destination = address.partition(':')
home = remotes / host / 'home'
target = home / destination
source = Path(source)
if (not sep or host not in ('s3', 's3-two') or not home.is_dir()
        or not target.resolve().is_relative_to(home)
        or not source.resolve().is_relative_to(root)):
    sys.exit('rsync outside fixture')
listing = next((arg.split('=', 1)[1] for arg in sys.argv if arg.startswith('--files-from=')), None)
if listing:
    for name in Path(listing).read_text().split(chr(0)):
        if not name:
            continue
        src, dst = source / name, target / name
        if not src.parent.resolve().is_relative_to(source) or not dst.parent.resolve().is_relative_to(target):
            sys.exit('rsync entry outside fixture')
        dst.parent.mkdir(parents=True, exist_ok=True)
        if dst.is_symlink():
            dst.unlink()
        shutil.copy2(src, dst, follow_symlinks=False)
elif source.is_dir():
    shutil.copytree(source, target, dirs_exist_ok=True, symlinks=True)
else:
    shutil.copy2(source, target)
""")
        fake.chmod(0o755)
        fake = self.tmp / 'bin/docker'
        fake.write_text('#!/bin/sh\necho "unexpected Docker outside fake host" >&2\nexit 99\n')
        fake.chmod(0o755)

    def install_fake_hcom(self):
        self.notices = self.tmp / 'notices.jsonl'
        fake = self.tmp / 'bin/hcom'
        fake.write_text(f"""#!{sys.executable}
from datetime import datetime, timezone
import json, sys, time
from pathlib import Path
root = Path({str(self.tmp)!r})
log = root / 'notices.jsonl'
args = sys.argv[1:]
if args[:1] == ['scope']:  # the claims contract of ouob-tw/LoopAgentTeams-work#1123
    mode = root / 'scope-mode'
    mode = mode.read_text() if mode.exists() else ''
    if mode == 'hang':
        time.sleep(30)
    if mode == 'old':  # hcom 0.7.31, the last one without `scope` (captured 2026-12-27)
        sys.exit("Error: Unknown command 'scope'\\nDid you mean: stop?")
    if mode:
        sys.exit('Error: disk full')
    assert args[1:3] == ['sync', '--source'] and args[3].startswith('gate:') and len(args) == 4
    document = json.loads(sys.stdin.read())
    assert set(document) == {{'version', 'entries', 'claims'}}
    assert (document['version'], document['entries']) == (1, [])
    for claim in document['claims']:  # refuses what hcom refuses, and an `until` already over
        assert set(claim) == {{'id', 'agent', 'session_id', 'resource', 'host', 'purpose',
                              'until', 'ends_at'}}
        for key in ('id', 'agent', 'resource', 'until'):
            assert isinstance(claim[key], str) and claim[key].strip()
        for key in ('session_id', 'host', 'purpose', 'ends_at'):
            assert claim[key] is None or isinstance(claim[key], str)
        times = [datetime.fromisoformat(claim[key].replace('Z', '+00:00'))
                 for key in ('until', 'ends_at') if claim[key] is not None]
        assert all(t.tzinfo for t in times)
        assert 0 < times[0].timestamp() - time.time() < 24 * 3600
    with (root / 'scope.jsonl').open('a') as out:
        print(json.dumps({{'source': args[3], 'claims': document['claims']}}), file=out)
    sys.exit(0)
if args[:2] == ['events', '--type']:
    assert args[:5] == ['events', '--type', 'message', '--from', 'tester']
    assert args[5] == '--after' and args[7:] == ['--last', '100', '--full', '--name', 'tester']
    for line in log.read_text().splitlines() if log.exists() else []:
        event = json.loads(line)
        print(json.dumps({{'ts': event['ts'],
                          'data': {{'text': event['message'], 'delivered_to': [event['to']]}}}}))
    sys.exit(0)
if (len(args) != 9 or args[0] != 'send'
        or args[1] not in ('@controller', '@linked-controller')
        or args[2:6] != ['--intent', 'inform', '--name', 'tester']
        or args[6:8] != ['--json', '--'] or not args[-1]):
    sys.exit('unexpected HCOM command')
if (root / 'hcom-fails').exists():
    sys.exit('HCOM send failed')
target, message = args[1].removeprefix('@'), args[-1]
with log.open('a') as out:
    print(json.dumps({{'to': target, 'message': message,
                      'ts': datetime.now(timezone.utc).isoformat()}}, ensure_ascii=False), file=out)
if not (root / 'hcom-unconfirmed').exists():
    print(json.dumps({{'event_id': 1, 'delivered_to': [target]}}))
""")
        fake.chmod(0o755)

    def gh_calls(self):
        path = self.gh_dir / 'calls.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def set_config(self, **values):
        """Fast polling, and a floor of two, so tests that run two suites at once do not
        depend on the real host's load."""
        self.config.write_text(json.dumps(
            dict({'poll_seconds': 0.05, 'report_seconds': 0.2, 'sample_seconds': 0.1,
                  'min_slots': 2}, **values)))

    def commit(self, cwd, message):
        subprocess.run(['git', 'commit', '-qm', message], cwd=cwd, check=True,
                       capture_output=True, env=getattr(self, 'env', os.environ))

    def suite(self, code=0, sleep=0):
        """A fake suite: count the run, optionally wait, print, exit with code."""
        return (f'echo run >> {self.counter}; sleep {sleep}; echo suite-out; '
                f'echo suite-err >&2; exit {code}')

    def runs(self):
        return len(self.counter.read_text().splitlines()) if self.counter.exists() else 0

    def gate(self, *args, cwd=None, **kwargs):
        return subprocess.run(cached_script.command(SCRIPT, *args), cwd=cwd or self.repo,
                              env=self.env, capture_output=True, text=True, timeout=60, **kwargs)

    def start(self, *args, cwd=None):
        proc = subprocess.Popen(cached_script.command(SCRIPT, *args), cwd=cwd or self.repo,
                                env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True)
        self.procs.append(proc)
        return proc

    def finish(self, proc, timeout=60):
        out, err = proc.communicate(timeout=timeout)
        return proc.returncode, out, err

    def stop_procs(self):
        for proc in self.procs:
            if proc.poll() is None:
                proc.kill()
            proc.communicate()
        # The guard of a killed gate still uses the fake ssh, so it goes before the fixture.
        deadline = time.monotonic() + 8
        while (guards := {k for k, c in processes_with_tmpdir(self.tmp).items()
                          if 'suite-gate-guard' in c}) and time.monotonic() < deadline:
            time.sleep(0.05)
        for pid, since in guards:
            if running_since(pid) == since:
                with contextlib.suppress(ProcessLookupError):
                    os.kill(pid, signal.SIGKILL)

    def records(self):
        with unittest.mock.patch.dict(os.environ, SUITE_GATE_STATE_DIR=str(self.state)):
            return gate.read_records()

    def change_state(self, change):
        with unittest.mock.patch.dict(os.environ, SUITE_GATE_STATE_DIR=str(self.state),
                                      SUITE_GATE_CONFIG=str(self.config)):
            return gate.with_state(change)

    def status(self):
        result = self.gate('status', '--json', '--limit', '100')
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def wait_until(self, condition, timeout=20, message='condition'):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if condition():
                return
            time.sleep(0.05)
        self.fail(f'timed out waiting for {message}')

    def blocker(self, name):
        """A suite in a non-Git dir that holds a slot until its release file exists."""
        directory = self.tmp / f'plain-{name}'
        directory.mkdir()
        release = self.tmp / f'release-{name}'
        proc = self.start('run', '--', until_released(release),
                          cwd=directory)
        return proc, release

    def without_scopes(self):
        """Make the gate see no cgroup v2, so suites run in a plain new session."""
        empty = self.tmp / 'no-cgroup'
        empty.mkdir()
        self.env['SUITE_GATE_CGROUP_ROOT'] = str(empty)

    def fake_host(self, cores=32, idle=0.5, mem_gb=64, io=0.0, cpu=0.0, skip=()):
        """Point the gate's host readings at fake files: /proc/stat with `cores` CPUs `idle`
        idle since boot (the file never moves, so that is the idle share the gate sees),
        MemAvailable in GiB and pressure `some avg10` percentages. Paths in skip are left
        out; calling again rewrites the files."""
        root = self.tmp / 'proc'
        (root / 'pressure').mkdir(parents=True, exist_ok=True)
        total = 1_000_000 * cores
        files = {
            'stat': f'cpu  {total - int(total * idle)} 0 0 {int(total * idle)} 0 0 0 0 0 0\n'
                    + ''.join(f'cpu{n} 0 0 0 0 0 0 0 0 0 0\n' for n in range(cores)),
            'meminfo': f'MemTotal: {128 * 2**20} kB\nMemAvailable: {int(mem_gb * 2**20)} kB\n',
            'pressure/io': f'some avg10={io:.2f} avg60=0.00 avg300=0.00 total=0\n'
                           'full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
            'pressure/cpu': f'some avg10={cpu:.2f} avg60=0.00 avg300=0.00 total=0\n'
                            'full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
        }
        for name, text in files.items():
            path = root / name
            if name in skip:
                path.unlink(missing_ok=True)
            else:
                replace(path, text)
        self.env['SUITE_GATE_PROC_ROOT'] = str(root)
        return root


class MatchingTests(unittest.TestCase):
    def test_each_pattern_is_compiled_once_however_many_there_are(self):
        """A map past 1024 patterns, matched in turn, used to recompile every one (#1069)."""
        patterns = [f'compiled-once/{i}/**/*.py' for i in range(1500)]
        with unittest.mock.patch.object(gate.re, 'compile', wraps=gate.re.compile) as compiling:
            for path in ('compiled-once/0/a.py', 'compiled-once/1499/b/c.py'):
                self.assertEqual(sum(gate.glob_match(path, p) for p in patterns), 1)
        self.assertEqual(compiling.call_count, len(patterns))


class RunAndReuseTests(GateCase):

    def test_content_changed_during_the_run_is_recorded_but_not_reused(self):
        command = f'echo run >> {self.counter}; echo edit >> app.py'
        result = self.gate('run', '--', command)
        self.assertEqual(result.returncode, 0)
        self.assertIn('content changed during the run', result.stderr)
        self.assertIn('git status --porcelain', result.stderr)
        record = self.records()[-1]
        self.assertTrue(record['content_changed'])
        self.assertFalse(record['reusable'])
        git(self.repo, 'checkout', '--', 'app.py')
        self.gate('run', '--', command)
        self.assertEqual(self.runs(), 2)


class StatusTests(GateCase):

    def test_status_lists_records_and_filters_by_fingerprint(self):
        self.gate('run', '--', self.suite())
        self.gate('run', '--', self.suite(code=2))
        fp = self.records()[0]['fingerprint']
        text = self.gate('status').stdout
        self.assertIn('Running (0/2 host slots)', text)
        self.assertIn('PASS', text)
        self.assertIn('FAIL exit 2', text)
        only = json.loads(self.gate('status', '--json', '--fingerprint', fp[:10]).stdout)
        self.assertEqual([r['fingerprint'] for r in only['records']], [fp])

    def test_skipped_tests_are_counted_on_the_record_and_shown(self):
        # A pass that skipped the tests a change needed looked the same as a full pass.
        def suite(line):
            return f'echo run >> {self.counter}; echo "{line}"'
        result = self.gate('run', '--', suite('===== 3 passed, 2 skipped in 0.10s ====='))
        self.assertEqual(result.returncode, 0)
        self.assertIn('2 test(s) were skipped: this pass does not cover them', result.stderr)
        self.assertEqual(self.records()[-1]['skipped'], 2)
        self.assertIn('PASS (2 skipped)', self.gate('status').stdout)
        (self.repo / 'app.py').write_text('x = 2\n')
        self.gate('run', '--', suite('===== 3 passed in 0.10s ====='))
        self.assertEqual(self.records()[-1]['skipped'], 0)
        scan = gate.TestScan()
        scan.add('out', b' 5 pass\n 3 skip\n 1 todo\n 0 fail\nRan 1 test in 0.1s\n\nOK (skipped=4)\n')
        self.assertEqual(scan.skipped, 8)

    def test_status_says_how_long_a_running_suite_has_been_silent(self):
        # A wait was renewed twice because the process existed; the worker had printed nothing for hours.
        proc, release = self.blocker('quiet')
        self.wait_until(lambda: len(self.status()['running']) == 1, message='running')
        lives = lambda: list((self.state / 'failures').glob('live-*.log'))
        self.wait_until(lives, message='the live output file')  # comes after the slot
        live, = lives()
        os.utime(live, (time.time() - 900, time.time() - 900))
        quiet = self.status()['running'][0]['quiet_s']
        self.assertTrue(895 <= quiet <= 960, quiet)
        self.assertRegex(self.gate('status').stdout, r'Running \(1/2 host slots\):\n  t-tester  \S+  last output 15m\S* ago')
        release.touch()
        self.finish(proc)

    def test_status_shows_running_and_waiting_suites(self):
        self.set_config(max_slots=1)
        a, release_a = self.blocker('a')
        self.wait_until(lambda: len(self.status()['running']) == 1, message='running')
        b, release_b = self.blocker('b')
        self.wait_until(lambda: len(self.status()['waiting']) == 1, message='waiting')
        text = self.gate('status').stdout
        self.assertIn('Running (1/1 host slots):\n  t-tester', text)
        self.assertIn('host slot', text)
        release_a.touch()
        release_b.touch()
        self.finish(a)
        self.finish(b)


class AffectedCase(GateCase):

    def setUp(self):
        super().setUp()
        self.log = self.tmp / 'affected.log'
        files = {'src/app.py': '', 'src/util.py': '', 'tests/test_app.py': '',
                 'tests/test_util.py': '', 'web/src/page.ts': '', 'web/tests/page.test.ts': '',
                 'docs/guide.md': '', 'deps.lock': '', 'README.md': ''}
        for name, text in files.items():
            (self.repo / name).parent.mkdir(parents=True, exist_ok=True)
            (self.repo / name).write_text(text)
        self.registry = {
            'integration_branch': 'main',
            'full_suites': [{'command': self.full('root'), 'cwd': '.'},
                            {'command': self.full('web'), 'cwd': 'web'}],
            'affected': {
                'commands': {'.': f'echo "$PWD {{tests}}" >> {self.log}',
                             'web': f'echo "$PWD {{tests}}" >> {self.log}'},
                'map': [
                    {'paths': ['src/app.py'], 'tests': ['tests/test_app.py']},
                    {'paths': ['src/util.py'], 'tests': ['tests/test_*.py']},
                    {'paths': ['web/src/**'], 'tests': ['web/tests/**/*.test.ts']},
                    {'paths': ['docs/**', '.suite-gate.json', '.suite-gate.d/**', '.gitignore'],
                     'tests': []},
                ],
                'shared': ['deps.lock'],
            },
        }
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'mapped project')
        git(self.repo, 'checkout', '-qb', 'feature')

    def write_registry(self):
        (self.repo / '.suite-gate.json').write_text(json.dumps(self.registry))

    def full(self, name):
        return f'echo {name} >> {self.counter}'

    def full_runs(self):
        return self.counter.read_text().split() if self.counter.exists() else []

    def ran(self):
        """(directory relative to the repo, [tests]) for each affected command that ran."""
        if not self.log.exists():
            return []
        out = []
        for line in self.log.read_text().splitlines():
            directory, *tests = line.split()
            out.append((os.path.relpath(directory, self.repo), tests))
        return out

    def touch(self, name, text='changed\n'):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)


class AffectedTests(AffectedCase):
    def test_a_check_runs_in_its_directory_for_matching_changes_only(self):
        self.registry['affected']['checks'] = [
            {'paths': ['web/src/**'], 'cwd': 'web', 'command': f'echo "$PWD check" >> {self.log}'}]
        self.write_registry()
        self.touch('docs/guide.md')
        self.assertEqual(self.gate('affected', '--base', 'main').returncode, 0)
        self.assertEqual(self.ran(), [])
        self.touch('web/src/page.ts')
        result = self.gate('affected', '--base', 'main')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('checking in web:', result.stderr)
        self.assertIn(('web', ['check']), self.ran())

    def test_mapped_change_runs_selected_tests_per_directory_and_records_them(self):
        self.touch('src/util.py')
        self.touch('web/src/page.ts')
        result = self.gate('affected')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py', 'tests/test_util.py']),
                                      ('web', ['tests/page.test.ts'])])
        self.assertEqual(self.full_runs(), [])
        for text in ('src/util.py', 'web/src/page.ts', 'merge-base of HEAD and main',
                     'tests/test_app.py  (src/util.py matches src/util.py)',
                     'web/tests/page.test.ts  (web/src/page.ts matches web/src/**)'):
            self.assertIn(text, result.stderr)
        root, web = self.records()
        self.assertEqual((root['kind'], web['kind']), ('affected', 'affected'))
        self.assertEqual(root['changed_files'], ['src/util.py', 'web/src/page.ts'])
        self.assertEqual(root['selected_tests'], ['tests/test_app.py', 'tests/test_util.py'])
        self.assertEqual(web['selected_tests'], ['web/tests/page.test.ts'])
        self.assertEqual(web['rel_cwd'], 'web')
        self.assertEqual(root['exit_code'], 0)
        self.assertFalse(root['reusable'])
        head = subprocess.run(['git', 'rev-parse', 'main'], cwd=self.repo, capture_output=True,
                              text=True).stdout.strip()
        self.assertEqual(root['base'], head)
        status = self.gate('status').stdout
        self.assertIn('(affected tests)', status)


class CleanupCase(GateCase):

    def setUp(self):
        super().setUp()
        self.delay_file, self.code_file = self.tmp / 'delay', self.tmp / 'code'
        self.before = self.tmp / 'before.sh'  # runs first; may change the repo mid-run
        self.before.write_text('')
        self.command = (f'sh {self.before}; echo run >> {self.counter}; '
                        f'sleep $(cat {self.delay_file}); '
                        f'echo suite-out; exit $(cat {self.code_file})')
        self.registry = {'cleanup': {'github_repo': 'o/r', 'label': 'test-cleanup'},
                         'full_suites': [{'command': self.command}]}
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'registry')

    def write_registry(self):
        (self.repo / '.suite-gate.json').write_text(json.dumps(self.registry))

    def run_suite(self, day, delay=0, code=0, rerun=True):
        """Run the suite on day (YYYY-MM-DD); rerun makes it run even for passed content."""
        self.delay_file.write_text(str(delay))
        self.code_file.write_text(str(code))
        self.env['SUITE_GATE_TEST_TODAY'] = day
        flags = ['--rerun', 'speed sample'] if rerun else []
        result = self.gate('run', *flags, '--', self.command)
        self.assertEqual(result.returncode, code, result.stderr)
        if 'already passed' not in result.stdout:
            self.assertEqual(result.stdout, 'suite-out\n', 'the check never touches stdout')
        return result

    def unit(self):
        [unit] = self.status()['cleanup']
        return unit

    def actions(self):
        """The gh calls other than looking up the open issue."""
        return [call[:3] for call in self.gh_calls()
                if call[:2] not in (['issue', 'list'], ['issue', 'view'])]

    def set_speed(self, baseline, samples):
        """Replace the unit's baseline and later passes with exact numbers of seconds."""
        def change(state):
            [unit] = state['cleanup'].values()
            unit.update(baseline=baseline, baseline_source='given', samples=samples,
                        sample_count=len(samples))
        self.change_state(change)


class CleanupTests(CleanupCase):

    def test_more_than_30_days_triggers_on_any_run_even_a_failed_one(self):
        self.run_suite('2026-01-01')
        self.run_suite('2026-01-31', code=1)
        self.assertEqual(self.gh_calls(), [], 'exactly 30 days is not due')
        result = self.run_suite('2026-02-01', code=1)
        list_call, create = self.gh_calls()
        self.assertEqual(list_call, ['issue', 'list', '--state', 'open', '--label',
                                     'test-cleanup', '--json', 'number,url', '--limit', '1',
                                     '--repo', 'o/r'])
        self.assertEqual(create[:4], ['issue', 'create', '--title', f'Test cleanup: {self.repo.name}'])
        self.assertEqual(create[4:6], ['--label', 'test-cleanup'])
        self.assertEqual(create[6:8], ['--label', 'ready-for-agent'])
        self.assertEqual(create[-2:], ['--repo', 'o/r'])
        body = create[create.index('--body') + 1]
        self.assertIn('31 days since the last cleanup (2026-01-01)', body)
        self.assertIn('cleanup verification', body)
        self.assertNotIn('references/', body)
        self.assertIn('cleanup-done', body)
        self.assertIn('opened https://github.com/o/r/issues/7', result.stderr)
        self.assertTrue(self.unit()['due'])

    def test_a_median_of_exactly_130_percent_triggers_and_just_below_does_not(self):
        self.run_suite('2026-01-01')
        self.set_speed(100, [129, 129, 129])
        self.run_suite('2026-01-02', code=1)  # a failed run is checked but adds no sample
        self.assertEqual((self.unit()['median'], self.unit()['due']), (129, []))
        self.assertEqual(self.gh_calls(), [])
        self.set_speed(100, [130, 130, 130])
        self.run_suite('2026-01-02', code=1)
        [reason] = self.unit()['due']
        self.assertIn('median 130s of the latest 3 passes is 130% of the baseline 100s', reason)
        self.assertEqual(self.actions(), [['issue', 'create', '--title']])


class HookTests(GateCase):

    def formats(self, text):
        return {'claude': text, 'codex-list': ['bash', '-lc', text]}

    def test_unwrapped_full_suites_are_blocked_with_a_ready_to_run_rewrite(self):
        """Only the suite command is replaced; everything around it stays as written."""
        g, q = gate.gate_command, gate.shlex.quote
        cases = {
            'pytest': g('pytest'),
            'FOO=1 timeout 600 uv run pytest -q': g('FOO=1 timeout 600 uv run pytest -q'),
            'cd sub && uv run pytest -q': 'cd sub && ' + g('uv run pytest -q'),
            'npm test 2>&1 | tail -5': g('npm test') + ' 2>&1 | tail -5',
            'set -o pipefail\npytest 2>&1 | tail -20':
                'set -o pipefail\n' + g('pytest') + ' 2>&1 | tail -20',
            'pytest | tail -30; echo "exit=${PIPESTATUS[0]}"':
                g('pytest') + ' | tail -30; echo "exit=${PIPESTATUS[0]}"',
            "bash -lc 'go test ./...'": 'bash -lc ' + q(g('go test ./...')),
            "bash -lc 'cd a && pytest' | tail": 'bash -lc ' + q('cd a && ' + g('pytest')) + ' | tail',
            "APP_ENV=test bash -c 'pytest'": 'APP_ENV=test bash -c ' + q(g('pytest')),
            "false && bash -c 'echo prep; pytest'":
                'false && bash -c ' + q('echo prep; ' + g('pytest')),
            "bash -c 'cd backend && pytest'; bun test":
                'bash -c ' + q('cd backend && ' + g('pytest')) + '; ' + g('bun test'),
            'pytest && cargo test': g('pytest') + ' && ' + g('cargo test'),
            'cd a && pytest && cd ../b && bun test':
                'cd a && ' + g('pytest') + ' && cd ../b && ' + g('bun test'),
            'export APP_ENV=test; pytest': 'export APP_ENV=test; ' + g('pytest'),
            'cd "$ROOT" && pytest --junitxml="$OUT/r.xml"':
                'cd "$ROOT" && ' + g('pytest --junitxml="$OUT/r.xml"'),
            'pytest # comment': g('pytest') + ' # comment',
            'echo "# note"; pytest': 'echo "# note"; ' + g('pytest'),
            'pytest "#"; pytest': 'pytest "#"; ' + g('pytest'),
        }
        for text, expected in cases.items():
            for client, command in self.formats(text).items():
                with self.subTest(client=client, text=text):
                    result = run_hook(command, self.repo, self.env)
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertEqual(rewrite_of(result.stderr), expected)


class MappedHookTests(AffectedCase):
    def test_the_affected_reply_passes_the_hook_and_runs_the_selected_tests(self):
        self.touch('src/app.py')
        blocked = run_hook('cd web && bun test 2>&1 | tail -30', self.repo, self.env)
        affected, _ = mapped_reply(blocked.stderr)
        self.assertEqual(run_hook(affected, self.repo, self.env).returncode, 0)
        result = subprocess.run(affected, shell=True, cwd=self.repo, env=self.env,
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py'])])
        self.assertEqual(self.full_runs(), [])


class PrePushCase(AffectedCase):

    def setUp(self):
        super().setUp()
        self.remote = self.tmp / 'remote.git'
        git(self.tmp, 'init', '-q', '--bare', str(self.remote))
        git(self.repo, 'remote', 'add', 'origin', str(self.remote))
        self.hook = self.repo / '.git/hooks/pre-push'

    def install(self, *extra, repo=None):
        return self.gate('install-pre-push', '--repo', str(repo or self.repo), *extra)

    def push(self, *args):
        return subprocess.run(['git', 'push', '-q', 'origin', *args], cwd=self.repo,
                              env=self.env, capture_output=True, text=True, timeout=120)

    def fill(self, refused):
        """Run every release command a refused push printed."""
        prefix = 'suite-gate:   cd '
        commands = [line[len(prefix) - 3:] for line in refused.stderr.splitlines()
                    if line.startswith(prefix)]
        self.assertTrue(commands, refused.stderr)
        for command in commands:
            self.assertIn('run --purpose release --', command)
            result = subprocess.run(command, shell=True, cwd=self.tmp, env=self.env,
                                    capture_output=True, text=True, timeout=60)
            self.assertEqual(result.returncode, 0, result.stderr)
        return commands


class PrePushTests(PrePushCase):

    def setUp(self):
        super().setUp()
        result = self.install()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_registered_release(self):
        result = self.gate('run', '--registered', '--purpose', 'release')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sorted(self.full_runs()), ['root', 'web'])
        self.assertEqual(self.push('main').returncode, 0)

    def test_main_and_tags_need_a_pass_of_every_registered_suite(self):
        self.assertEqual(self.push('feature').returncode, 0)
        refused = self.push('main')
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn('push refused', refused.stderr)
        self.assertIn(f"    .: {self.full('root')}", refused.stderr)
        self.assertIn(f"    web: {self.full('web')}", refused.stderr)
        self.assertNotIn('work tree differs', refused.stderr)
        self.assertEqual(self.full_runs(), [], 'the check itself runs nothing')
        self.assertEqual(len(self.fill(refused)), 2)
        self.assertEqual(sorted(self.full_runs()), ['root', 'web'])
        self.assertEqual({r['purpose'] for r in self.records()}, {'release'})
        self.assertEqual(self.push('main').returncode, 0)
        git(self.repo, 'tag', 'v1')
        self.assertEqual(self.push('v1').returncode, 0)
        self.touch('src/app.py')
        git(self.repo, 'commit', '-qam', 'change')
        self.assertEqual(self.push('feature').returncode, 0, 'other branches are not checked')
        git(self.repo, 'tag', '-a', 'v2', '-m', 'v2')
        refused = self.push('v2')
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn('refs/tags/v2', refused.stderr)
        self.assertIn('--no-verify', refused.stderr)
        self.assertEqual(self.push('--no-verify', 'v2').returncode, 0)
        self.assertEqual(self.push(':refs/tags/v2').returncode, 0, 'deletions are not checked')
        for cwd in (self.repo, self.repo / 'web'):
            suite = self.full('root' if cwd == self.repo else 'web')
            result = self.gate('run', '--purpose', 'release', '--', suite, cwd=cwd)
            self.assertEqual(result.returncode, 0, result.stderr)
        runs = len(self.full_runs())
        self.assertEqual(self.push('v2').returncode, 0, 'a release pass counts')
        self.assertEqual(len(self.full_runs()), runs)


class EnvironmentFirstTests(AffectedCase):

    def account_state(self):
        # Even a pasted recovery command must write only inside this fixture.
        home = self.tmp / 'account-home'
        modules = self.tmp / 'account-modules'
        modules.mkdir()
        (modules / 'sitecustomize.py').write_text(
            'import os, pwd\n'
            'account = pwd.getpwuid(os.getuid())\n'
            f'pwd.getpwuid = lambda uid: pwd.struct_passwd((*account[:5], {str(home)!r}, account.pw_shell))\n')
        self.env['PYTHONPATH'] = str(modules)
        return home / '.local/state/suite-gate'

    def test_evidence_in_an_explicit_state_warns_at_start_and_summary(self):
        self.account_state()
        self.touch('src/app.py')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'change')
        cases = (
            (('affected', '--base', 'main', '--purpose', 'pre-merge'), 'pre-merge summary'),
            (('affected', '--base', 'main', '--purpose', 'post-merge'), 'post-merge summary'),
            (('run', '--purpose', 'release', '--', self.full('root')), 'recorded exit 0'),
            (('run', '--registered', '--purpose', 'release'), 'web: passed'),
        )
        for args, summary in cases:
            with self.subTest(args=args):
                result = self.gate(*args)
                self.assertEqual(result.returncode, 0, result.stderr)
                lines = result.stderr.splitlines()
                warnings = [i for i, line in enumerate(lines) if '合併與推送檢查讀不到這份紀錄' in line]
                self.assertEqual(warnings, [0, len(lines) - 1], result.stderr)
                for index in warnings:
                    self.assertIn(str(self.state), lines[index])
                    self.assertIn('使用預設狀態資料夾', lines[index])
                    self.assertIn('SUITE_GATE_STATE_DIR', lines[index])
                self.assertTrue(any(summary in line for line in lines[1:-1]), lines)

    def test_evidence_in_the_explicit_default_state_does_not_warn(self):
        usual = self.account_state()
        self.env['SUITE_GATE_STATE_DIR'] = str(usual)
        self.touch('src/app.py')
        result = self.gate('affected', '--purpose', 'pre-merge')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('合併與推送檢查讀不到這份紀錄', result.stderr)
        self.assertTrue((usual / 'suite-gate.db').is_file())

    def test_ordinary_affected_with_explicit_state_keeps_its_output(self):
        self.touch('src/app.py')
        result = self.gate('affected')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('合併與推送檢查讀不到這份紀錄', result.stderr)
        self.assertNotIn('records of this run go to', result.stderr)
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py'])])

    def test_a_failing_registry_check_stops_the_group_before_it_runs(self):
        # cargo was missing from a non-interactive PATH and the group failed after 7 minutes.
        self.registry['remote_needs'] = {'.': [{'check': 'command -v no-such-tool-xyz >/dev/null 2>&1'}]}
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'needs a tool')
        self.touch('src/app.py')
        result = self.gate('affected')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("the registry's check `command -v no-such-tool-xyz >/dev/null 2>&1` fails in this shell",
                      result.stderr)
        self.assertEqual(self.ran(), [])
        self.registry['remote_needs'] = {'.': [{'check': 'command -v sh >/dev/null'}], 'web': [{'check': 'false'}]}
        self.write_registry()
        self.assertEqual(self.gate('affected').returncode, 0)
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py'])])

    def test_a_registry_with_retired_keys_still_loads_and_does_not_run_them(self):
        self.registry.update(heavy=['*bun run build'], remote_checks={'.': ['false']})
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'old keys')
        self.touch('src/app.py')
        result = self.gate('affected')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('remote_checks is no longer read', result.stderr)
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py'])])

    def test_run_registered_makes_the_same_check(self):
        self.registry['remote_needs'] = {'.': [{'check': 'command -v no-such-tool-xyz >/dev/null 2>&1'}]}
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'needs a tool')
        result = self.gate('run', '--registered', '--purpose', 'release')
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('環境錯誤 (environment error)', result.stderr)
        self.assertIn('command -v no-such-tool-xyz', result.stderr)
        self.assertNotIn('recorded exit 0', result.stderr)
        self.assertFalse([r for r in self.records() if r.get('exit_code') == 0])

    def test_an_evidence_run_under_a_temporary_home_is_not_started(self):
        # A passing pre-merge summary was written under a temporary HOME; the merge check never saw it.
        usual = self.account_state()
        del self.env['SUITE_GATE_STATE_DIR']
        self.touch('src/app.py')
        result = self.gate('affected', '--purpose', 'pre-merge')
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn(f"records of this run go to {self.tmp / 'xdg-state/suite-gate'}", result.stderr)
        self.assertIn('SUITE_GATE_STATE_DIR=', result.stderr)
        self.assertEqual(self.ran(), [])
        printed = next(line.strip() for line in result.stderr.splitlines() if 'SUITE_GATE_STATE_DIR=' in line)
        pasted = subprocess.run(['bash', '-c', printed], cwd=self.repo, env=self.env, capture_output=True,
                                text=True, timeout=60)  # the printed line runs as it is
        self.assertEqual(pasted.returncode, 0, pasted.stderr)
        self.assertTrue((usual / 'suite-gate.db').is_file())
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py'])])
        self.log.unlink()
        warned = self.gate('affected')  # not evidence: it runs and says where the record went
        self.assertEqual(warned.returncode, 0, warned.stderr)
        self.assertIn('records of this run go to', warned.stderr)
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py'])])


class PostMergeTests(AffectedCase):

    def post_merge(self, *args):
        return self.gate('affected', '--base', 'main', '--purpose', 'post-merge', *args)

    def summary(self):
        found = [r for r in self.records() if r.get('kind') == 'affected-summary']
        self.assertEqual(len(found), 1, self.records())
        return found[0]

    def merge(self, *names):
        for name in names:
            self.touch(name)
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'batch')

    def test_the_summary_says_how_many_tests_its_groups_skipped(self):
        self.registry['affected']['commands']['.'] = 'echo "== 2 passed, 1 skipped in 0.10s ==" # {tests}'
        self.write_registry()
        self.merge('src/app.py')
        result = self.post_merge()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('passed with 1 test(s) skipped', result.stderr)
        self.assertEqual([g['skipped'] for g in self.summary()['groups']], [1])
        self.assertIn('PASS (1 skipped)', self.gate('status').stdout)

    def checkouts_left(self):
        """Temporary checkout directories and extra worktree entries still present."""
        listed = subprocess.run(['git', 'worktree', 'list', '--porcelain'], cwd=self.repo,
                                capture_output=True, text=True, env=GIT_ENV).stdout
        entries = [line for line in listed.splitlines() if line.startswith('worktree ')]
        parent = self.state / 'checkouts'
        return [p.name for p in parent.iterdir()] if parent.exists() else [], entries[1:]

    def test_one_failing_directory_fails_the_whole_run(self):
        self.registry['affected']['commands']['web'] = 'true {tests}; exit 3'
        self.write_registry()
        self.merge('src/app.py', 'web/src/page.ts')
        result = self.post_merge()
        self.assertEqual(result.returncode, 3)
        summary = self.summary()
        self.assertFalse(summary['passed'])
        self.assertEqual(summary['exit_code'], 1)
        self.assertEqual([(g['dir'], g['exit_code']) for g in summary['groups']],
                         [('.', 0), ('web', 3)])
        self.assertEqual(self.checkouts_left(), ([], []))

    def test_a_failed_group_points_at_its_record_and_kept_output(self):
        """The summary named only an exit code, so finding the failed test took a ledger search (#980)."""
        self.registry['affected']['commands']['web'] = 'echo "original failure text"; true {tests}; exit 3'
        self.write_registry()
        self.merge('src/app.py', 'web/src/page.ts')
        result = self.post_merge()
        self.assertEqual(result.returncode, 3)
        summary = self.summary()
        passed, failed = summary['groups']
        ran, = [r for r in self.records() if r.get('kind') == 'affected' and r['exit_code'] == 3]
        self.assertEqual(ran['run_id'], summary['run_id'])
        self.assertTrue(ran['record_id'])
        self.assertEqual(failed['record_id'], ran['record_id'])
        self.assertEqual(failed['failure_output'], ran['failure_output'])
        kept = Path(failed['failure_output']['path'])
        data = kept.read_bytes()
        self.assertIn(b'original failure text', data)
        self.assertEqual(hashlib.sha256(data).hexdigest(), failed['failure_output']['sha256'])
        self.assertNotIn('failure_output', passed)
        pointers = [line for line in result.stderr.splitlines()
                    if 'post-merge summary: affected in ' in line and 'full output' in line]
        self.assertEqual(len(pointers), 1, result.stderr)
        for text in ('affected in web', ran['record_id'], str(kept)):
            self.assertIn(text, pointers[0])

        # The record ID is enough when the group has no fingerprint.
        summary = self.records()[-1]
        summary['groups'][1]['fingerprint'] = None
        with unittest.mock.patch.dict(os.environ, SUITE_GATE_STATE_DIR=str(self.state)):
            gate.append_record(summary)
        shown = [r for r in self.status()['records'] if r.get('kind') == 'affected-summary'][-1]
        self.assertEqual((shown['groups'][1]['record_id'], shown['groups'][1]['failure_output']),
                         (ran['record_id'], ran['failure_output']))

        def under_groups():
            lines = self.gate('status').stdout.splitlines()
            at = next(i for i, line in enumerate(lines) if line.startswith('    affected in .:'))
            return lines[at:at + 4]
        first, second, record, output = under_groups()
        self.assertIn('PASS', first)
        self.assertIn('affected in web: FAIL exit 3', second)
        self.assertEqual(record, f"      record: {ran['record_id']}")
        self.assertTrue(output.startswith(f'      full output: {kept} ('), output)
        self.assertNotIn('EXPIRED', output)
        kept.unlink()
        self.assertIn('EXPIRED', under_groups()[3])

    def test_groups_that_ran_carry_the_fingerprint_of_their_record(self):
        """Affected and check groups skip Gate.run(), and their fingerprint was always empty (#1084)."""
        self.registry['affected']['checks'] = [
            {'paths': ['web/src/**'], 'cwd': 'web', 'command': 'echo checked'}]
        self.registry['affected']['commands']['web'] = 'sleep 30; true {tests}'
        self.registry['time_limit_minutes'] = {'web': 0.05, '*': 5}
        self.write_registry()
        self.merge('src/app.py', 'web/src/page.ts')
        result = self.post_merge()
        self.assertNotEqual(result.returncode, 0)
        groups = self.summary()['groups']
        self.assertEqual([(g['kind'], g['dir'], g['timed_out']) for g in groups],
                         [('check', 'web', False), ('affected', '.', False), ('affected', 'web', True)])
        ran = {r['record_id']: r for r in self.records() if r.get('kind') == 'affected'}
        for group in groups:
            with self.subTest(kind=group['kind'], dir=group['dir']):
                self.assertTrue(group['fingerprint'])
                self.assertEqual(group['fingerprint'], ran[group['record_id']]['fingerprint'])
        self.assertIn(f"affected in web TIMED OUT, fingerprint {ran[groups[2]['record_id']]['fingerprint']}",
                      result.stderr)

    def test_passed_reused_and_not_run_groups_show_no_record_or_output(self):
        self.registry['affected']['commands']['web'] = 'no-such-program-980 {tests}'
        self.write_registry()
        self.merge('src/app.py', 'web/src/page.ts')
        for outcome in ('PASS', 'REUSED pass'):
            result = self.post_merge()
            self.assertNotIn('summary: affected in web FAILED', result.stderr)
            lines = self.gate('status').stdout.splitlines()
            at = max(i for i, line in enumerate(lines) if line.startswith('    affected in .:'))
            self.assertIn(f'affected in .: {outcome}', lines[at])
            self.assertIn('affected in web: not run (', lines[at + 1])
            self.assertFalse(lines[at + 2].startswith('      '), lines[at + 2])


class NoMapTests(AffectedCase):

    def setUp(self):
        super().setUp()
        del self.registry['affected']
        self.write_registry()
        self.touch('src/app.py')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'feature work')

    def summaries(self):
        return [r for r in self.records() if r.get('kind') == 'affected-summary']

    def test_pre_merge_runs_every_full_suite_once_and_the_next_steps_reuse_it(self):
        start = rev(self.repo, 'main')
        first = self.gate('affected', '--purpose', 'pre-merge')
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertIn('runs every registered full suite once', first.stderr)
        self.assertEqual(sorted(self.full_runs()), ['root', 'web'])
        summary = self.summaries()[-1]
        self.assertEqual((summary['purpose'], summary['passed'], summary['base']),
                         ('pre-merge', True, start))
        self.assertEqual(summary['changed_files'], ['.suite-gate.json', 'src/app.py'])
        self.assertEqual([(g['kind'], g['dir'], g['reused']) for g in summary['groups']],
                         [('full-suite', '.', None), ('full-suite', 'web', None)])
        ran = [r for r in self.records() if not r.get('kind')]
        self.assertEqual({(r['purpose'], r['run_id']) for r in ran},
                         {('pre-merge', summary['run_id'])})

        again = self.gate('affected', '--purpose', 'pre-merge')
        self.assertEqual(again.returncode, 0, again.stderr)
        git(self.repo, 'checkout', '-q', 'main')
        git(self.repo, 'merge', '-q', '--ff-only', 'feature')
        after = self.gate('affected', '--base', start, '--purpose', 'post-merge')
        self.assertEqual(after.returncode, 0, after.stderr)
        self.assertEqual(sorted(self.full_runs()), ['root', 'web'], 'nothing ran again')
        for summary, purpose in zip(self.summaries()[1:], ('pre-merge', 'post-merge')):
            with self.subTest(purpose=purpose):
                self.assertEqual((summary['purpose'], summary['passed']), (purpose, True))
                self.assertEqual([g['reused']['run_id'] for g in summary['groups']],
                                 [self.summaries()[0]['run_id']] * 2)

    def test_changed_content_runs_again_and_a_failing_suite_fails_the_summary(self):
        self.assertEqual(self.gate('affected', '--purpose', 'pre-merge').returncode, 0)
        self.registry['full_suites'][1]['command'] = 'exit 3'
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'fix after review')
        result = self.gate('affected', '--purpose', 'pre-merge')
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertEqual(sorted(self.full_runs()), ['root', 'root', 'web'])
        summary = self.summaries()[-1]
        self.assertFalse(summary['passed'])
        self.assertEqual([g['exit_code'] for g in summary['groups']], [0, 3])

    def test_without_a_purpose_it_points_at_the_pre_merge_run(self):
        result = self.gate('affected')
        self.assertEqual(result.returncode, 2)
        self.assertIn('no affected-test map', result.stderr)
        self.assertIn('While editing, run the test files you choose', result.stderr)
        self.assertIn('affected --purpose pre-merge', result.stderr)
        self.assertEqual((self.full_runs(), self.records()), ([], []))

    def test_post_merge_reuses_a_pass_without_preparing_its_directory(self):
        self.touch('bun.lock', '{}\n')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'lockfile')
        fake = self.tmp / 'fake-bin'
        fake.mkdir()
        (fake / 'bun').write_text(f'#!/bin/sh\necho "$@" >> {self.tmp}/bun.log\nexit 42\n')
        (fake / 'bun').chmod(0o755)
        self.env['PATH'] = f"{fake}:{self.env['PATH']}"
        start = rev(self.repo, 'main')
        self.assertEqual(self.gate('affected', '--purpose', 'pre-merge').returncode, 0)
        git(self.repo, 'checkout', '-q', 'main')
        git(self.repo, 'merge', '-q', '--ff-only', 'feature')
        after = self.gate('affected', '--base', start, '--purpose', 'post-merge')
        self.assertEqual(after.returncode, 0, after.stderr)
        self.assertFalse((self.tmp / 'bun.log').exists(), 'bun install ran')
        self.assertTrue(all(g['reused'] for g in self.summaries()[-1]['groups']))

    def test_guidance_names_a_base_when_the_registry_has_no_integration_branch(self):
        del self.registry['integration_branch']
        self.write_registry()
        guidance = self.gate('affected').stderr
        command = guidance.split('\n  ', 1)[1].split('\n', 1)[0]
        self.assertTrue(command.endswith(' affected --base <commit this branch started from> '
                                         '--purpose pre-merge'), command)
        start = rev(self.repo, 'main')
        result = self.gate(*shlex.split(command.replace(
            '<commit this branch started from>', start))[5:])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sorted(self.full_runs()), ['root', 'web'])

    def test_without_registered_full_suites_nothing_runs(self):
        del self.registry['full_suites']
        self.write_registry()
        result = self.gate('affected', '--purpose', 'pre-merge')
        self.assertEqual(result.returncode, 2)
        self.assertIn('full_suites must list', result.stderr)
        self.assertEqual(self.records(), [])


class ReleaseFlowTests(AffectedCase):
    """With release_flow, affected never runs a full suite: every change that needs tests adds
    the registered core tests, and a large selection runs only what it selected."""

    def setUp(self):
        super().setUp()
        for name in ('tests/test_core.py', 'web/tests/core.test.ts'):
            self.touch(name, '')
        self.registry['release_flow'] = {'integration': 'main', 'preview': 'preview',
                                         'production': 'production'}
        self.registry['affected']['core'] = ['tests/test_core.py', 'web/tests/core.test.ts']
        self.registry['affected']['full_suite_share'] = 0.5
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'release flow')
        self.start_at = rev(self.repo, 'HEAD')

    def affected(self, *extra):
        return self.gate('affected', '--base', self.start_at, *extra)

    def commit_change(self, *names):
        for name in names:
            self.touch(name)
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'change')

    def summary(self):
        return [r for r in self.records() if r.get('kind') == 'affected-summary'][-1]

    CORE = ['tests/test_core.py', 'web/tests/core.test.ts']

    def covered(self):
        return sorted(t for g in self.summary()['groups'] for t in g['tests'])

    def test_shared_and_unmapped_files_run_the_core_tests_and_name_the_triggers(self):
        for trigger in ('deps.lock', 'README.md'):
            with self.subTest(trigger=trigger):
                self.start_at = rev(self.repo, 'HEAD')
                self.commit_change(trigger)
                for purpose in ('pre-merge', 'post-merge'):
                    result = self.affected('--purpose', purpose)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn(f'{trigger}: ', result.stderr)
                    self.assertEqual(self.summary()['trigger_files'], [trigger])
                    self.assertEqual(self.covered(), self.CORE)
        self.assertEqual(self.full_runs(), [])

    def test_a_shared_file_also_runs_what_the_map_gives_it(self):
        self.registry['affected']['shared'] += ['tests/test_app.py']
        self.registry['affected']['map'] += [
            {'paths': ['deps.lock'], 'tests': ['tests/test_util.py']},
            {'paths': ['deps.lock'], 'tests': []}]  # "needs no tests" takes nothing away
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'shared rules')
        for changed, test in (('deps.lock', 'tests/test_util.py'),  # a rule names it
                              ('tests/test_app.py', 'tests/test_app.py')):  # it is a test
            with self.subTest(changed=changed):
                self.start_at = rev(self.repo, 'HEAD')
                self.commit_change(changed)
                result = self.affected('--purpose', 'pre-merge')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.summary()['trigger_files'], [changed])
                self.assertEqual(self.covered(), sorted([*self.CORE, test]))
        self.assertEqual(self.full_runs(), [])

    def test_a_shared_registry_or_map_file_also_runs_the_rules_that_name_it(self):
        self.registry['affected']['shared'] += ['.suite-gate.json', '.suite-gate.d/**']
        self.registry['affected']['map'] += [
            {'paths': ['.suite-gate.json', '.suite-gate.d/**'], 'tests': ['tests/test_util.py']}]
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'shared config rules')
        for changed in ('.suite-gate.json', '.suite-gate.d/more.json'):
            with self.subTest(changed=changed):
                self.start_at = rev(self.repo, 'HEAD')
                if changed == '.suite-gate.json':  # only a rule is added
                    self.registry['affected']['map'].append(
                        {'paths': ['docs/**'], 'tests': []})
                    self.write_registry()
                else:
                    self.touch(changed, json.dumps({'map': []}))
                git(self.repo, 'add', '-A')
                self.commit(self.repo, 'change')
                result = self.affected('--purpose', 'pre-merge')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.summary()['trigger_files'], [changed])
                self.assertEqual(self.covered(), sorted([*self.CORE, 'tests/test_util.py']))
        self.assertEqual(self.full_runs(), [])

    def test_a_large_selection_runs_only_the_selected_and_the_core_tests(self):
        self.commit_change('web/src/page.ts')
        result = self.affected('--purpose', 'pre-merge')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.full_runs(), [])
        self.assertEqual(self.ran(), [('.', ['tests/test_core.py']),
                                      ('web', ['tests/core.test.ts', 'tests/page.test.ts'])])
        self.assertEqual(self.summary()['trigger_files'], [])

    def test_core_tests_run_on_every_change_and_are_reused_only_on_the_same_content(self):
        self.touch('src/app.py', 'one')
        self.assertEqual(self.affected().returncode, 0)
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py', 'tests/test_core.py']),
                                      ('web', ['tests/core.test.ts'])])
        self.log.unlink()
        self.assertEqual(self.affected().returncode, 0)
        self.assertEqual(self.ran(), [], 'same content is reused')
        self.touch('src/app.py', 'two')
        self.assertEqual(self.affected().returncode, 0)
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py', 'tests/test_core.py']),
                                      ('web', ['tests/core.test.ts'])])

    def test_a_change_that_needs_no_tests_runs_no_core_tests(self):
        self.commit_change('docs/guide.md')
        result = self.affected('--purpose', 'pre-merge')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.ran(), self.full_runs()), ([], []))
        self.assertTrue(self.summary()['nothing_selected'])

    def test_after_an_unrelated_merge_only_the_core_tests_run_again(self):
        self.commit_change('src/app.py')
        self.assertEqual(self.affected('--purpose', 'pre-merge').returncode, 0)
        self.commit_change('docs/guide.md')
        self.log.unlink()
        result = self.affected('--purpose', 'post-merge')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([tests for _, tests in self.ran()],  # in a temporary checkout
                         [['tests/test_core.py'], ['tests/core.test.ts']])
        self.assertEqual(self.covered(), sorted([*self.CORE, 'tests/test_app.py']))

    def test_affected_names_a_deleted_core_file_without_a_traceback(self):
        git(self.repo, 'rm', '-q', 'tests/test_core.py')
        self.commit_change('src/app.py')
        for purpose in ('pre-merge', 'post-merge'):
            with self.subTest(purpose=purpose):
                result = self.affected('--purpose', purpose)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn('affected.core entry tests/test_core.py matches no file', result.stderr)
                self.assertNotIn('Traceback', result.stderr)
                self.assertEqual((self.full_runs(), self.ran()), ([], []))

    def test_without_core_tests_it_fails_naming_the_setting(self):
        for core in (None, [], ['tests/test_gone.py']):
            with self.subTest(core=core):
                self.registry['affected'].pop('core', None)
                if core is not None:
                    self.registry['affected']['core'] = core
                self.write_registry()
                result = self.gate('affected', '--base', self.start_at)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn('affected.core', result.stderr)
                self.assertEqual((self.full_runs(), self.ran()), ([], []))

    def test_without_a_map_it_fails_instead_of_running_the_full_suites(self):
        del self.registry['affected']
        self.write_registry()
        self.commit_change('src/app.py')
        result = self.affected('--purpose', 'pre-merge')
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('affected.core', result.stderr)
        self.assertEqual(self.full_runs(), [])

    def test_a_reason_still_runs_a_full_suite(self):
        result = self.gate('run', '--reason', 'asked', '--', self.full('root'))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.full_runs(), ['root'])


class ReleasePushTests(PrePushCase):
    """With release_flow, preview takes dev commits that contain remote main; main takes the
    preview tip or an approved hotfix."""

    def setUp(self):
        super().setUp()
        git(self.repo, 'switch', '-q', 'main')
        git(self.repo, 'merge', '-q', 'feature')
        self.registry['release_flow'] = {'integration': 'main', 'preview': 'preview',
                                         'production': 'production'}
        self.registry['affected']['core'] = ['tests/test_app.py']
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'release flow')
        # The fixture's integration branch is `main`; the released branch is `production`.
        git(self.repo, 'push', '-q', 'origin', 'main:production')
        self.assertEqual(self.install().returncode, 0)

    def change(self, name='src/app.py'):
        self.touch(name)
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'change')
        return rev(self.repo, 'HEAD')

    def passes(self):
        result = self.gate('run', '--registered', '--purpose', 'release')
        self.assertEqual(result.returncode, 0, result.stderr)

    def refused(self, *args):
        result = self.push(*args)
        self.assertNotEqual(result.returncode, 0, result.stderr)
        return result.stderr

    def approve(self, commit):
        """What `preauth do` leaves after the user's yes: the answered question and the approval."""
        record = self.repo / '.lat/decisions/D1.md'
        record.parent.mkdir(parents=True, exist_ok=True)
        record.write_text(f'# Q\n- status: answered\n- action: push production {commit}\n')
        path = self.repo / '.lat/v2/release-approvals.jsonl'
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('a') as log:
            log.write(json.dumps({'commit': commit, 'question': 'D1', 'record': str(record)}) + '\n')

    def test_preview_needs_every_suite_then_passes(self):
        self.change()
        stderr = self.refused('main:preview')
        self.assertIn(f"    web: {self.full('web')}", stderr)
        self.passes()
        self.assertEqual(self.push('main:preview').returncode, 0)

    def test_preview_takes_only_dev_commits_that_contain_remote_main(self):
        git(self.repo, 'switch', '-qc', 'side')
        self.change()
        self.passes()
        self.assertIn('not on `main`', self.refused('side:preview'))
        # A released commit dev never merged: dev's tip does not contain it.
        git(self.repo, 'push', '-q', '--no-verify', 'origin', 'side:production')
        git(self.repo, 'switch', '-q', 'main')
        self.change('src/other.py')
        self.passes()
        self.assertIn('does not contain', self.refused('main:preview'))

    def test_production_takes_the_preview_tip_without_rerunning_suites(self):
        self.change()
        self.passes()
        self.assertIn('preview', self.refused('main:production'))
        self.assertEqual(self.push('main:preview').returncode, 0)
        runs = len(self.full_runs())
        self.assertIn('approv', self.refused('main:production'), 'the preview tip needs a yes too')
        path = self.repo / '.lat/v2/release-approvals.jsonl'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({'commit': rev(self.repo, 'HEAD')}) + '\n')
        self.assertIn('approv', self.refused('main:production'), 'a hand-written line')
        self.approve(rev(self.repo, 'HEAD'))
        self.assertEqual(self.push('main:production').returncode, 0)
        self.assertEqual(len(self.full_runs()), runs)

    def test_hotfix_needs_an_approval_and_then_outdates_the_waiting_preview(self):
        self.change()
        self.passes()
        self.assertEqual(self.push('main:preview').returncode, 0)
        git(self.repo, 'switch', '-qc', 'hotfix/1-login', 'origin/production')
        hotfix = self.change('src/fix.py')
        self.passes()
        self.assertIn('hotfix', self.refused('HEAD:production'))
        self.approve(hotfix)
        self.assertEqual(self.push('HEAD:production').returncode, 0)
        git(self.repo, 'switch', '-q', 'main')
        git(self.repo, 'merge', '-q', '--no-edit', 'hotfix/1-login')
        stderr = self.refused('--force', 'origin/preview:production')  # git alone refuses it unforced
        self.assertIn('send a new preview from `main`', stderr)

    def test_a_suite_failing_twice_is_not_run_again_and_a_rerun_pass_is_listed(self):
        self.change()
        self.registry['full_suites'][0]['command'] = 'test ! -e "$FLAG"'
        self.write_registry()
        git(self.repo, 'add', '-A', '--', '.suite-gate.json')
        self.commit(self.repo, 'suite reads a flag')
        flag = self.tmp / 'flag'
        flag.touch()
        self.env['FLAG'] = str(flag)

        def run(*extra):
            return self.gate('run', '--purpose', 'release', *extra, '--', 'test ! -e "$FLAG"')
        self.assertEqual(run().returncode, 1)
        refused = run()
        self.assertEqual(refused.returncode, 2, refused.stderr)
        self.assertIn('--rerun', refused.stderr)
        self.assertEqual(run('--rerun', 'timing').returncode, 1)
        third = run('--rerun', 'again')
        self.assertEqual(third.returncode, 2, third.stderr)
        self.assertIn('failed twice', third.stderr)
        self.change('src/fixed.py')
        self.assertEqual(run().returncode, 1)
        flag.unlink()
        self.assertEqual(run('--rerun', 'timing').returncode, 0)
        listed = gate_call(self, 'rerun_passes', 'HEAD')
        self.assertEqual(len(listed), 1, listed)
        self.assertIn('timing', listed[0])

    def test_an_older_checkout_still_requires_the_suites_the_pushed_commit_registers(self):
        git(self.repo, 'branch', 'older')
        self.registry['full_suites'].append({'command': 'echo extra', 'cwd': '.'})
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'another suite')
        result = self.gate('run', '--registered', self.full('root'), self.full('web'),
                           '--purpose', 'release')
        self.assertEqual(result.returncode, 0, result.stderr)
        git(self.repo, 'switch', '-q', 'older')
        self.assertIn('.: echo extra', self.refused('main:preview'))

    def test_the_release_branches_cannot_be_deleted(self):
        self.change()
        self.passes()
        self.assertEqual(self.push('main:preview').returncode, 0)
        for branch in ('preview', 'production'):
            self.assertIn('may not be deleted', self.refused(f':{branch}'))

    def test_a_checkout_from_before_the_setting_is_still_gated(self):
        # Neither the work tree nor the pushed commit has release_flow; the integration branch does.
        git(self.repo, 'switch', '-qc', 'old', 'HEAD^')
        self.change()
        self.assertNotIn('release_flow', (self.repo / '.suite-gate.json').read_text())
        self.assertIn('not on `main`', self.refused('old:preview'))

    def test_content_that_failed_twice_does_not_reach_preview_by_another_purpose(self):
        flag = self.tmp / 'flag'
        flag.touch()
        self.env['FLAG'] = str(flag)
        suite = 'test ! -e "$FLAG"'
        self.registry['full_suites'] = [{'command': suite, 'cwd': '.'}]
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'suite reads a flag')
        for extra in (('--purpose', 'release'), ('--purpose', 'release', '--rerun', 'timing')):
            self.assertEqual(self.gate('run', *extra, '--', suite).returncode, 1)
        flag.unlink()
        result = self.gate('run', '--reason', 'once more', '--', suite)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('failed twice', self.refused('main:preview'))
        self.assertIn('once more', gate_call(self, 'rerun_passes', 'HEAD')[0])

    def test_estimate_adds_last_pass_times_of_suites_still_to_run(self):
        self.change()
        first = self.gate('estimate')
        self.assertIn('no passing record', first.stdout)
        self.assertIn('cannot be estimated', first.stdout)
        self.assertNotIn('up to 0s', first.stdout)
        self.passes()
        done = self.gate('estimate')
        self.assertIn('already passed', done.stdout)
        self.assertIn('Asia/Taipei', done.stdout)


class BackgroundRunTests(PrePushCase):
    def setUp(self):
        super().setUp()
        git(self.repo, 'checkout', '-q', 'main')
        self.registry['full_suites'][1]['depends_on'] = []
        self.registry['cleanup'] = {'github_repo': 'o/r'}
        self.commit_registry()

    def commit_registry(self):
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'registry')

    def test_push_reuses_the_background_pass_of_the_same_content(self):
        self.assertEqual(self.install().returncode, 0)
        self.assertEqual(self.gate('background', '--repo', str(self.repo)).returncode, 0)
        result = self.push('main')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('every registered full suite passed', result.stderr)

    def timer(self):
        preview = self.gate('install-background', '--repo', str(self.repo), '--preview')
        self.assertEqual(preview.returncode, 0, preview.stderr)
        return [line[1:] for line in preview.stdout.splitlines()
                if line.startswith(('+OnCalendar=', '+Persistent='))]

    def test_without_a_release_flow_the_timer_is_hourly_and_a_recent_pass_skips(self):
        self.assertEqual(self.timer(), ['OnCalendar=hourly', 'Persistent=true'])
        self.assertEqual(self.gate('background', '--repo', str(self.repo)).returncode, 0)
        self.commit_change()
        again = self.gate('background', '--repo', str(self.repo))
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertIn('not run, it passed', again.stderr)
        self.assertEqual(sorted(self.full_runs()), ['root', 'web'])

    def commit_change(self):
        self.touch('src/app.py', f'{len(self.full_runs())}\n')
        git(self.repo, 'commit', '-qam', 'new content')

    def release_flow(self):
        self.registry['release_flow'] = {'integration': 'main', 'preview': 'preview',
                                         'production': 'production'}
        self.registry['affected']['core'] = ['tests/test_app.py']
        self.commit_registry()

    def test_with_a_release_flow_only_passed_content_is_skipped_at_0430_taipei(self):
        self.release_flow()
        self.assertEqual(self.timer(),
                         ['OnCalendar=*-*-* 04:30:00 Asia/Taipei', 'Persistent=false'])
        self.assertEqual(self.gate('background', '--repo', str(self.repo)).returncode, 0)
        same = self.gate('background', '--repo', str(self.repo))
        self.assertEqual(same.stderr.count('not run, this content already passed'), 2, same.stderr)
        self.commit_change()
        new = self.gate('background', '--repo', str(self.repo))
        self.assertEqual(new.returncode, 0, new.stderr)
        # web has depends_on [], so its content did not change
        self.assertEqual(sorted(self.full_runs()), ['root', 'root', 'web'])


class RemoteMixin:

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


    def long_run_there(self):
        """(gate process, pid of the suite that runs on s3)"""
        self.add_host('s3')
        self.brake_here()
        pid = self.tmp / 'suite.pid'
        proc = self.start('run', '--', f'echo $$ > {pid}.new && mv {pid}.new {pid}; exec sleep 60')
        self.wait_until(pid.exists, message='the suite to start on s3')
        # The gate follows the run once its start was confirmed. Killed before that, its guard
        # looks for a late start for a minute more.
        self.wait_until(lambda: any('/tail' in c or 'tail -c' in c for c in
                                    processes_with_tmpdir(self.tmp).values()),
                        message='the gate to follow the run')
        self.assertEqual([h['host'] for h in self.status()['remote']], ['s3'])
        return proc, int(pid.read_text())


class RemoteWatchdogTests(unittest.TestCase):
    def test_watchdog_cleans_up_after_the_job_directory_disappears(self):
        with tempfile.TemporaryDirectory(prefix='suite-gate-watchdog-') as directory:
            root = Path(directory)
            folder = root / 'jobs'
            folder.mkdir()
            job = folder / 'job-12345678-1'
            container = root / f'suite-gate-{job.name}'
            container.touch()
            for suffix in ('container', 'out', 'err', 'wpid'):
                job.with_suffix(f'.{suffix}').touch()
            job.with_suffix('.out').write_text(f'{gate.CONTAINER_STARTED}\n')
            job.with_suffix('.run').write_text('echo "$$" > suite.pid\nexec sleep 30\n')
            docker = root / 'docker'
            docker.write_text(f'''#!/bin/sh
echo "$*" >> docker.log
case "$1" in
    events) echo "$$" > events.pid; exec sleep 30 ;;
    kill) [ "$2" = {container.name} ] ;;
    rm) [ "$2" = -f ] && [ "$3" = {container.name} ] && rm "$3" ;;
    *) exit 1 ;;
esac
''')
            docker.chmod(0o755)
            date = root / 'date'
            date.write_text(f'#!/bin/sh\n[ ! -f jobs/{job.name}.pid ] || : > watchdog.polling\n'
                            'exec /bin/date "$@"\n')
            date.chmod(0o755)
            watch = job.with_suffix('.watch')
            watch.write_text(gate.REMOTE_WATCHDOG)
            env = dict(os.environ, PATH=f'{root}{os.pathsep}{os.environ["PATH"]}')
            self.assertEqual(shutil.which('docker', path=env['PATH']), str(docker))
            with subprocess.Popen(['/bin/sh', str(watch), str(job), '25', '3', '25', '0'],
                                  cwd=root, env=env, stderr=subprocess.PIPE, text=True) as watchdog:
                suite_pid = events_pid = None
                try:
                    deadline = time.monotonic() + 2
                    pid_files = (root / 'suite.pid', root / 'events.pid')
                    while time.monotonic() < deadline and not (
                            (root / 'watchdog.polling').exists()
                            and all(path.exists() and path.stat().st_size for path in pid_files)):
                        time.sleep(0.01)
                    suite_pid = int((root / 'suite.pid').read_text())
                    events_pid = int((root / 'events.pid').read_text())
                    self.assertEqual(os.getpgid(suite_pid), suite_pid)
                    self.assertIsNotNone(running_since(events_pid))
                    self.assertTrue((root / 'watchdog.polling').exists())
                    self.assertIsNone(watchdog.poll())
                    self.assertTrue(container.exists())
                    folder.rename(root / 'moved')
                    _, stderr = watchdog.communicate(timeout=12)
                    calls = (root / 'docker.log').read_text().splitlines()
                    suite_running = running_since(suite_pid) is not None
                    events_running = running_since(events_pid) is not None
                    observed = (f'watchdog exit={watchdog.returncode}, container exists={container.exists()}, '
                                f'suite running={suite_running}, events running={events_running}, '
                                f'docker calls={calls!r}, stderr={stderr!r}')
                    self.assertEqual(watchdog.returncode, 0, observed)
                    self.assertIn(f'kill {container.name}', calls, observed)
                    self.assertIn(f'rm -f {container.name}', calls, observed)
                    self.assertFalse(container.exists(), observed)
                    self.assertFalse(suite_running, observed)
                    self.assertFalse(events_running, observed)
                    self.assertEqual(stderr, '', observed)
                finally:
                    if watchdog.poll() is None:
                        watchdog.kill()
                    for pid in (suite_pid, events_pid):
                        if pid is not None and running_since(pid) is not None:
                            with contextlib.suppress(ProcessLookupError):
                                os.kill(pid, signal.SIGKILL)

    def test_missing_heartbeat_keeps_the_last_valid_timestamp(self):
        with tempfile.TemporaryDirectory(prefix='suite-gate-heartbeat-') as directory:
            root = Path(directory)
            job = root / 'job'
            clock = root / 'clock'
            clock.write_text('100\n')
            for stream in ('out', 'err'):
                job.with_suffix(f'.{stream}').touch()
            job.with_suffix('.wpid').touch()
            job.with_suffix('.run').write_text('exec sleep 30\n')
            date = root / 'date'
            date.write_text(f'#!/bin/sh\nexec /bin/cat {shlex.quote(str(clock))}\n')
            date.chmod(0o755)
            cat = root / 'cat'
            # A heartbeat at 109 keeps the job alive through failed reads at 109–114.
            # Once the clock reaches 120, the watchdog must still enforce the 10-second limit.
            cat.write_text(f'''#!/bin/sh
clock={shlex.quote(str(clock))}
case "$1" in
    *.alive)
        case "$(/bin/cat "$clock")" in
            100) echo 109 > "$clock"; echo 109 ;;
            109) echo 112 > "$clock" ;;
            112) echo 114 > "$clock"; exit 1 ;;
            114) echo 120 > "$clock"; echo malformed ;;
            120) exit 1 ;;
        esac
        ;;
    *) exec /bin/cat "$@" ;;
esac
''')
            cat.chmod(0o755)
            env = dict(os.environ, PATH=f"{root}{os.pathsep}{os.environ['PATH']}")
            result = subprocess.run(['/bin/sh', '-s', str(job), '40', '40', '10', '0'],
                                    input=gate.REMOTE_WATCHDOG, text=True, env=env,
                                    capture_output=True, timeout=12, check=True)
            self.assertEqual(job.with_suffix('.result').read_text(), 'lost 20\n', result.stderr)


class ContainerOffloadTests(RemoteMixin, GateCase):
    def setUp(self):
        super().setUp()
        self.host = self.add_host('s3')
        self.brake_here()
        self.context = self.repo / '.suite-gate/env'
        self.context.mkdir(parents=True)
        (self.context / 'Dockerfile').write_text('FROM scratch\n')
        (self.context / 'inputs.txt').write_text('# locks\nfiles/a lock\n\nfiles/b.lock\n')
        (self.repo / 'files').mkdir()
        (self.repo / 'files/a lock').write_text('first\n')
        (self.repo / 'files/b.lock').write_text('second\n')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'container environment')
        self.docker_log = self.host / 'docker.jsonl'
        fake = self.host / 'bin/docker'
        fake.write_text(f"""#!{sys.executable}
import json, os, re, subprocess, sys, tempfile, time
from pathlib import Path
base = Path({str(self.host)!r})
home = base / 'home'
args = sys.argv[1:]
if Path(os.environ['HOME']) != home or not home.is_dir():
    sys.exit('docker outside simulated host')
with (base / 'docker.jsonl').open('a') as log:
    print(json.dumps(args), file=log)
if (base / 'cleanup-down').exists() and args[0] in ('kill', 'rm', 'ps'):
    sys.exit(1)
image_pattern = r'suite-gate-env/repo:[0-9a-f]{{12}}'
if args[:2] == ['image', 'ls']:
    assert args[2:] == ['--format', '{{{{.Repository}}}}:{{{{.Tag}}}}']
    for entry in sorted(base.iterdir()):
        if re.fullmatch(r'[0-9a-f]{{12}}', entry.name):
            print(json.loads(entry.read_text())['image'])
elif args[:2] == ['image', 'rm']:
    assert args[2:-1] == ['--no-prune']
    assert re.fullmatch(image_pattern, args[-1])
    assert not any(p.read_text() == args[-1] for p in base.glob('suite-gate-job-*')
                   if not p.name.endswith('.oom'))
    (base / args[-1].split(':')[1]).unlink()
elif args[:2] == ['image', 'inspect'] or args[0] == 'build':
    image = args[-1] if args[0] == 'image' else args[args.index('-t') + 1]
    assert re.fullmatch(image_pattern, image), image
    saved = base / image.split(':')[1]
    if args[0] == 'image':
        if not saved.is_file():
            sys.exit(1)
        if args[2:-1]:
            assert args[2:-1] == ['--format',
                                 '{{{{index .Config.Labels "suitegate.project"}}}}/{{{{index .Config.Labels "suitegate.envversion"}}}}']
            labels = json.loads(saved.read_text())['labels']
            print(labels.get('suitegate.project', '') + '/' + labels.get('suitegate.envversion', ''))
        sys.exit(0)
    context = Path(args[-1]).resolve()
    assert context.is_relative_to(home) and context.name == 'env-context'
    assert (context / 'Dockerfile').read_text().splitlines()[0] == 'FROM scratch'
    if (base / 'build-fails').exists():
        print('builder failed', file=sys.stderr)
        sys.exit(1)
    if (base / 'build-stalls').exists():
        time.sleep(30)
    labels = dict(arg.split('=', 1) for i, arg in enumerate(args) if args[i - 1] == '--label')
    assert labels == {{'suitegate.project': 'repo', 'suitegate.envversion': image.split(':')[1]}}
    (context / 'inputs/files/a lock').read_bytes()
    (context / 'inputs/files/b.lock').read_bytes()
    saved.write_text(json.dumps({{'image': image, 'labels': labels}}))
elif args[0] == 'run':
    if (base / 'start-fails').exists():
        print('docker: Error response from daemon: failed to start', file=sys.stderr)
        sys.exit(125)
    pairs = [arg for arg in args[3:args.index('--entrypoint')] if '=' not in arg
             or not arg.startswith('--')]
    switches = dict(zip(pairs[::2], pairs[1::2]))
    mount = switches['--mount']
    source = Path(mount.split(',')[1].removeprefix('source=')).resolve()
    assert source.is_relative_to(home) and source.name == 'tree', mount
    cwd = source / switches['--workdir'].removeprefix('/work').lstrip('/')
    assert cwd.resolve().is_relative_to(source)
    name = switches['--name']
    assert re.fullmatch(r'suite-gate-job-[0-9a-f]{{8}}-[0-9]+', name)
    shell, image, flag, body, arg0, host_home, command = args[args.index('--entrypoint') + 1:]
    assert (shell, flag, arg0, host_home) == ('/bin/sh', '-c', 'suite-gate', str(home))
    assert (base / image.split(':')[1]).is_file()
    running = base / name
    running.write_text(image)
    if (base / 'oom').exists():
        (base / f'{{name}}.oom').touch()
    with tempfile.TemporaryDirectory(dir=base) as tmp:
        env = {{'HOME': str(Path(tmp) / 'home'), 'PATH': os.environ['PATH']}}
        missing_home = str(Path(tmp) / 'hidden-host-home')
        body = ("test() {{ case \\"$3\\" in /var/run/docker.sock|/run/docker.sock) return 0;; "
                "esac; command test \\"$@\\"; }}\\n" + body)
        code = subprocess.run([shell, flag, body, arg0, missing_home, command], cwd=cwd,
                              env=env).returncode
    running.unlink()
    sys.exit(code)
elif args[0] in ('kill', 'rm'):
    name = args[-1]
    assert re.fullmatch(r'suite-gate-job-[0-9a-f]{{8}}-[0-9]+', name)
    running = base / name
    if not running.exists():
        sys.exit(1)
    if args[0] == 'rm':
        running.unlink()
elif args[0] == 'events':
    name = next(a.removeprefix('container=') for a in args if a.startswith('container='))
    assert re.fullmatch(r'suite-gate-job-[0-9a-f]{{8}}-[0-9]+', name)
    # The watchdog that reads the events is gone when a test that failed removed its folder.
    watchdog = os.getppid()
    while not (base / f'{{name}}.oom').exists():
        if os.getppid() != watchdog:
            sys.exit(1)
        time.sleep(0.05)
    print('oom', flush=True)
elif args[0] == 'ps':
    pattern = args[args.index('--filter') + 1]
    ancestor = pattern.removeprefix('ancestor=') if pattern.startswith('ancestor=') else None
    if ancestor:
        assert args == ['ps', '--filter', pattern, '--quiet'] and re.fullmatch(image_pattern, ancestor)
    else:
        assert pattern.startswith('name=') and args == [
            'ps', '-a', '--filter', pattern, '--format', '{{{{.Names}}}}']
    for path in base.glob('suite-gate-job-*'):
        if ancestor:
            if path.read_text() == ancestor:
                print(path.name.removeprefix('suite-gate-job-').replace('-', '').zfill(12))
        elif re.fullmatch(pattern.removeprefix('name='), '/' + path.name):
            print(path.name)
else:
    sys.exit('unexpected Docker arguments')
""")
        fake.chmod(0o755)
        self.assertEqual(shutil.which('docker', path=f'{fake.parent}:{self.env["PATH"]}'), str(fake))

    def docker_calls(self):
        return [json.loads(line) for line in self.docker_log.read_text().splitlines()] \
            if self.docker_log.exists() else []

    def test_a_failure_under_the_container_checkout_is_rerun_in_the_container(self):
        (self.repo / 'pytest').write_text(FAKE_RUNNER.replace('{python}', sys.executable)
                                          .replace('{tmp!r}', repr(str(self.tmp))))
        (self.repo / 'pytest').chmod(0o755)
        (self.repo / 'test_once.py').write_text('FLAKY')
        (self.repo / '.suite-gate.json').write_text(json.dumps({
            'full_suites': [{'command': './pytest test_once.py'}],
            'affected': {'commands': {'.': './pytest {tests}'},
                         'map': [{'paths': ['app.py'], 'tests': ['test_once.py']}]}}))
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'flaky')
        (self.tmp / 'as-container').touch()
        result = self.gate('run', '--reason', 'retry', '--', './pytest test_once.py')
        self.assertEqual(result.returncode, 0, result.stderr)
        record = self.records()[-1]
        self.assertEqual((record['host'], record['mode'], record['rerun_only']),
                         ('s3', 'container', True), result.stderr)
        self.assertEqual(len([c for c in self.docker_calls() if c[0] == 'run']), 2)

    def fake_image_list(self):
        result = subprocess.run([str(self.host / 'bin/docker'), 'image', 'ls', '--format',
                                 '{{.Repository}}:{{.Tag}}'],
                                env=dict(self.env, HOME=str(self.host / 'home')),
                                capture_output=True, text=True, check=True, timeout=10)
        return set(result.stdout.splitlines())

    def test_remote_contact_keeps_a_shared_image_and_removes_an_expired_one(self):
        def run(cwd=None):
            result = self.gate('run', '--rerun', 'image lifecycle', '--', 'echo inside', cwd=cwd)
            self.assertEqual(result.returncode, 0, result.stderr)
            return self.records()[-1]['envversion']

        def age(path, days):
            at = time.time() - days * 24 * 3600
            os.utime(path, (at, at))

        old = run()
        (self.repo / 'files/b.lock').write_text('shared environment')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'shared environment')
        shared = run()
        linked = self.tmp / 'linked'
        git(self.repo, 'worktree', 'add', '-qb', 'linked', str(linked))
        cache = self.host / 'home/.cache/suite-gate'
        usage = cache / 'env-used'
        shared_stamp = usage / f'repo-{shared}'
        age(shared_stamp, 13)
        earlier = shared_stamp.stat().st_mtime
        self.assertEqual(run(cwd=linked), shared)
        self.assertGreater(shared_stamp.stat().st_mtime, earlier)
        [first_cache] = [path for path in (cache / 'remote').glob('*/repo-*/used')]
        age(first_cache, 15)
        age(usage / f'repo-{old}', 15)
        self.assertEqual(self.fake_image_list(), {f'suite-gate-env/repo:{v}' for v in (old, shared)})

        self.assertEqual(run(cwd=linked), shared)
        self.assertEqual(self.fake_image_list(), {f'suite-gate-env/repo:{shared}'})
        self.assertFalse((usage / f'repo-{old}').exists())
        self.assertEqual(len(list(usage.iterdir())), 1)

    def test_clean_remote_checks_age_running_containers_labels_and_image_lock(self):
        now = 2_000_000_000
        self.host_tool('s3', 'date',
                       f'if [ "$#" -eq 1 ] && [ "$1" = +%s ]; then echo {now}; '
                       'else exec /bin/date "$@"; fi')
        usage = self.host / 'home/.cache/suite-gate/env-used'
        locks = usage.with_name('env-build')
        usage.mkdir(parents=True)
        locks.mkdir()
        versions = {name: digit * 12 for name, digit in zip(
            ('expired', 'boundary', 'running', 'unmanaged', 'locked', 'untracked'), 'abcdef')}
        images = {key: f'suite-gate-env/repo:{version}' for key, version in versions.items()}
        for key, version in versions.items():
            labels = {} if key == 'unmanaged' else {
                'suitegate.project': 'repo', 'suitegate.envversion': version}
            (self.host / version).write_text(json.dumps({'image': images[key], 'labels': labels}))
            if key == 'untracked':
                continue
            marker = usage / f'repo-{version}'
            marker.touch()
            used = now - 14 * 86400 - (key != 'boundary')
            os.utime(marker, (used, used))
        (self.host / 'suite-gate-job-0123abcd-1').write_text(images['running'])
        self.assertEqual(self.fake_image_list(), set(images.values()))
        with (locks / f"repo-{versions['locked']}").open('w') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            result = self.gate('clean-remote', '--days', '1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fake_image_list(), set(images.values()) - {images['expired']})
        self.assertIn(f"removed unused environment image {images['expired']}", result.stderr)
        self.assertIn(['ps', '--filter', f"ancestor={images['running']}", '--quiet'],
                      self.docker_calls())
        self.assertEqual([c for c in self.docker_calls() if c[:2] == ['image', 'rm']],
                         [['image', 'rm', '--no-prune', images['expired']]])

    def test_case_only_rename_uses_one_stamp_and_preserves_newer_legacy_usage(self):
        first = self.gate('run', '--', 'echo inside')
        self.assertEqual(first.returncode, 0, first.stderr)
        version = self.records()[-1]['envversion']
        renamed = self.repo.with_name('Repo')
        self.repo.rename(renamed)
        self.repo = renamed
        second = self.gate('run', '--rerun', 'renamed project', '--', 'echo inside')
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(self.records()[-1]['envversion'], version)
        self.assertEqual(sum(c[0] == 'build' for c in self.docker_calls()), 1)
        usage = self.host / 'home/.cache/suite-gate/env-used'
        canonical = usage / f'repo-{version}'
        self.assertEqual(list(usage.iterdir()), [canonical])

        # Simulate a split left by the older runner. The original spelling is stale, and
        # the later rename already wrote a fresh alias for the same Docker image.
        legacy = usage / f'Repo-{version}'
        legacy.touch()
        fresh = legacy.stat().st_mtime_ns
        old = time.time() - 15 * 86400
        os.utime(canonical, (old, old))
        result = self.gate('clean-remote')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fake_image_list(), {f'suite-gate-env/repo:{version}'})
        self.assertEqual(list(usage.iterdir()), [canonical])
        self.assertEqual(canonical.stat().st_mtime_ns, fresh)

    def test_clean_remote_discovers_an_expired_legacy_hidden_stamp(self):
        version = 'a' * 12
        image = f'suite-gate-env/repo:{version}'
        (self.host / version).write_text(json.dumps({'image': image, 'labels': {
            'suitegate.project': '.repo', 'suitegate.envversion': version}}))
        usage = self.host / 'home/.cache/suite-gate/env-used'
        usage.mkdir(parents=True)
        stamp = usage / f'.repo-{version}'
        stamp.touch()
        old = time.time() - 15 * 86400
        os.utime(stamp, (old, old))
        result = self.gate('clean-remote')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.fake_image_list(), set())
        self.assertEqual(list(usage.iterdir()), [])

    def test_running_worktree_does_not_block_reuse_by_another_worktree(self):
        self.brake_here(hosts=({'host': 's3', 'max_runs': 2},))
        linked = self.tmp / 'linked'
        git(self.repo, 'worktree', 'add', '-qb', 'linked', str(linked))
        release = self.tmp / 'release'
        first = self.start('run', '--', until_released(release))
        try:
            self.wait_until(lambda: any(c[0] == 'run' for c in self.docker_calls()))
            second = self.gate('run', '--', 'echo concurrent', cwd=linked)
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertIsNone(first.poll())
        finally:
            release.touch()
        code, _, err = self.finish(first)
        self.assertEqual(code, 0, err)
        self.assertEqual(sum(c[0] == 'build' for c in self.docker_calls()), 1)

    def enable_controller(self):
        sessions = self.tmp / 'xdg-state/lat2/sessions'
        sessions.mkdir(parents=True)
        (sessions / 'codex-fixture.json').write_text(json.dumps({
            'version': 2, 'status': 'active', 'client': 'codex', 'session_id': 'fixture',
            'workspace': str(self.repo), 'agent': 'controller', 'round': 1,
        }))

    def run_fallback(self, *args, cwd=None):
        before = len(self.status()['environment_faults'])
        proc = self.start('run', *args, cwd=cwd)
        self.wait_until(lambda: len(self.status()['environment_faults']) > before)
        self.unbrake_here()
        return self.finish(proc)

    def test_build_fault_falls_back_and_notifies_once_per_version(self):
        self.enable_controller()
        (self.host / 'build-fails').touch()
        for options in ((), ('--rerun', 'fresh')):
            self.brake_here()
            code, _, err = self.run_fallback(*options, '--', 'echo local')
            self.assertEqual(code, 0, err)
            self.assertIn('環境故障，已改本機跑：通過', err)
        first, second = self.status()['environment_faults']
        self.assertEqual((first['project'], first['host'], first['stage']),
                         (str(self.repo), 's3', 'build'))
        self.assertRegex(first['envversion'], '^[0-9a-f]{12}$')
        self.assertEqual(first['envversion'], second['envversion'])
        self.assertEqual([(r['mode'], r['exit_code']) for r in self.records()],
                         [('local', 0), ('local', 0)])
        message, = self.notices.read_text().splitlines()
        self.assertIn('環境故障，已改本機跑：通過', json.loads(message)['message'])
        self.assertIn(str(self.repo), json.loads(message)['message'])
        again = self.gate('run', '--', 'echo local')
        self.assertIn('already passed', again.stdout)
        self.assertEqual(len(self.status()['environment_faults']), 2)
        (self.repo / 'files/b.lock').write_text('new version')
        self.brake_here()
        self.assertEqual(self.run_fallback('--', 'echo local')[0], 0)
        self.assertEqual(len(self.notices.read_text().splitlines()), 2)

    def test_linked_worktree_fault_notifies_the_assigned_controller(self):
        self.enable_controller()
        linked = self.tmp / 'linked'
        git(self.repo, 'worktree', 'add', '-qb', 'linked', str(linked))
        ledger = linked / '.lat/v2/ledgers/linked-r1.json'
        ledger.parent.mkdir(parents=True)
        ledger.write_text(json.dumps({'items': [
            {'agent': 'tester', 'worktree': str(linked), 'status': 'in_progress'},
        ]}))
        (self.tmp / 'xdg-state/lat2/sessions/codex-linked.json').write_text(json.dumps({
            'version': 2, 'status': 'active', 'client': 'codex', 'session_id': 'linked',
            'workspace': str(linked), 'agent': 'linked-controller', 'ledger': str(ledger), 'round': 1,
        }))
        (self.host / 'build-fails').touch()
        code, _, err = self.run_fallback('--', 'echo local', cwd=linked)
        self.assertEqual(code, 0, err)
        notice, = self.notices.read_text().splitlines()
        self.assertEqual(json.loads(notice)['to'], 'linked-controller')
        event, = self.status()['environment_faults']
        self.assertEqual(event['project'], str(self.repo))

    def test_failed_notice_retries_for_the_same_environment(self):
        self.enable_controller()
        (self.host / 'build-fails').touch()
        fails = self.tmp / 'hcom-fails'
        fails.touch()
        self.assertEqual(self.run_fallback('--', 'echo local')[0], 0)
        self.assertFalse(self.notices.exists())
        fails.unlink()
        self.brake_here()
        self.assertEqual(self.run_fallback('--rerun', 'retry notice', '--', 'echo local')[0], 0)
        self.assertEqual(len(self.notices.read_text().splitlines()), 1)

    def test_unconfirmed_receipt_checks_the_delivered_event_before_resending(self):
        self.enable_controller()
        (self.host / 'build-fails').touch()
        (self.tmp / 'hcom-unconfirmed').touch()
        self.assertEqual(self.run_fallback('--', 'echo local')[0], 0)
        self.brake_here()
        self.assertEqual(self.run_fallback('--rerun', 'check prior notice', '--', 'echo local')[0], 0)
        self.assertEqual(len(self.notices.read_text().splitlines()), 1)

    def test_fake_hcom_rejects_an_empty_notice(self):
        run = subprocess.run(['hcom', 'send', '@controller', '--intent', 'inform',
                              '--name', 'tester', '--json', '--', ''], env=self.env, capture_output=True)
        self.assertNotEqual(run.returncode, 0)
        self.assertFalse(self.notices.exists())

    def test_notice_window_allows_a_new_notice_after_24_hours(self):
        self.enable_controller()
        (self.host / 'build-fails').touch()
        self.assertEqual(self.run_fallback('--', 'echo local')[0], 0)
        # Age the persisted send time so the fixture can exercise the next day's request.
        def age(state):
            for key in state['environment_notices']:
                state['environment_notices'][key] -= 24 * 60 * 60
        self.change_state(age)
        self.brake_here()
        self.assertEqual(self.run_fallback('--rerun', 'new day', '--', 'echo local')[0], 0)
        self.assertEqual(len(self.notices.read_text().splitlines()), 2)

    def test_affected_group_counts_the_local_result_and_links_the_fault(self):
        (self.host / 'start-fails').touch()
        (self.repo / 'test_app.py').touch()
        (self.repo / '.suite-gate.json').write_text(json.dumps({
            'full_suites': [{'command': 'echo full'}],
            'affected': {'full_suite_share': 1, 'commands': {'.': 'echo selected {tests}'},
                         'map': [{'paths': ['app.py'], 'tests': ['test_app.py']}]},
        }))
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'registered test')
        (self.repo / 'app.py').write_text('x = 2\n')
        result = self.gate('affected', '--base', 'HEAD', '--purpose', 'pre-merge')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('環境故障，已改本機跑：通過', result.stderr)
        event, = self.status()['environment_faults']
        record, summary = self.records()
        self.assertEqual((record['kind'], record['mode']), ('affected', 'local'))
        self.assertTrue(summary['passed'])
        self.assertEqual(summary['groups'][0]['environment_fault'], event['id'])
        self.assertIn('環境故障，已改本機跑：PASS', self.gate('status').stdout)

    def test_build_timeout_records_event_and_runs_here(self):
        self.brake_here(remote_prepare_seconds=2)
        (self.host / 'build-stalls').touch()
        code, _, err = self.run_fallback('--', 'echo fallback')
        self.assertEqual(code, 0, err)
        event, = self.status()['environment_faults']
        self.assertEqual(event['stage'], 'build')
        self.assertIn('limit', event['summary'])
        self.assertRegex(event['envversion'], '^[0-9a-f]{12}$')
        record, = self.records()
        self.assertEqual((record['mode'], record['environment_fault']), ('local', event['id']))

    def test_startup_fault_falls_back_and_records_the_real_local_failure(self):
        self.enable_controller()
        (self.host / 'start-fails').touch()
        code, _, err = self.run_fallback('--', 'exit 7')
        self.assertEqual(code, 7, err)
        self.assertIn('環境故障，已改本機跑：失敗（exit 7）', err)
        event, = self.status()['environment_faults']
        self.assertEqual(event['stage'], 'startup')
        self.assertIn('125', event['summary'])
        record, = self.records()
        self.assertEqual((record['mode'], record['exit_code'], record['environment_fault']),
                         ('local', 7, event['id']))
        self.assertFalse(record['reusable'])
        self.assertIn('環境故障，已改本機跑：失敗', self.notices.read_text())

    def test_suite_can_exit_125_without_becoming_a_startup_fault(self):
        result = self.gate('run', '--', 'echo test-output; exit 125')
        self.assertEqual(result.returncode, 125, result.stderr)
        self.assertEqual(result.stdout, 'test-output\n')
        self.assertEqual(self.status()['environment_faults'], [])
        record, = self.records()
        self.assertEqual(record['mode'], 'container')

    def test_container_build_is_reused_and_record_identifies_the_source_run(self):
        (self.host / 'home/.ssh').mkdir()
        (self.host / 'home/.codex').mkdir()
        git(self.repo, 'add', '-A')
        suite = 'test -d "$HOME" && test ! -e "$HOME/.ssh" && echo inside'
        for options in ((), ('--rerun', 'fresh run')):
            result = self.gate('run', *options, '--', suite)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('inside', result.stdout)
        first, second = self.records()
        version = hashlib.sha256(b'FROM scratch\n# locks\nfiles/a lock\n\nfiles/b.lock\n'
                                 b'first\nsecond\n').hexdigest()[:12]
        self.assertEqual((first['mode'], first['host'], first['envversion'], first['reused_from']),
                         ('container', 's3', version, None))
        self.assertEqual(second['envversion'], version)
        self.assertTrue((self.host / 'home/.cache/suite-gate/env-used' / f'repo-{version}').is_file())
        calls = self.docker_calls()
        self.assertEqual(sum(c[0] == 'build' for c in calls), 1)
        [run, _] = [c for c in calls if c[0] == 'run']
        self.assertEqual(run[:3], ['run', '--rm', '--init'])
        for option, value in {
            '--user': f'{os.getuid()}:{os.getgid()}', '--env': 'HOME=/tmp/suite-gate-home',
            '--tmpfs': '/tmp:exec,nosuid,nodev', '--cap-drop': 'ALL',
            '--security-opt': 'no-new-privileges', '--pids-limit': '2048',
            '--ulimit': 'core=0:0',
            '--network': 'bridge', '--workdir': '/work',
        }.items():
            self.assertEqual(run[run.index(option) + 1], value)
        self.assertIn('--memory=17179869184', run)
        self.assertIn('--memory-swap=17179869184', run)
        self.assertIn('--cpus=4', run)
        (self.repo / 'files/b.lock').write_text('changed\n')
        self.assertEqual(self.gate('run', '--', suite).returncode, 0)
        self.assertNotEqual(self.records()[-1]['envversion'], version)
        self.assertEqual(sum(c[0] == 'build' for c in self.docker_calls()), 2)
        (self.repo / '.suite-gate.json').write_text(json.dumps({'full_suites': [{'command': suite}]}))
        self.assertEqual(self.gate('run', '--', suite).returncode, 0)
        original = self.records()[-1]
        self.unbrake_here()
        result = self.gate('run', '--purpose', 'release', '--', suite)
        self.assertEqual(result.returncode, 0, result.stderr)
        reused = self.records()[-1]
        self.assertEqual((reused['kind'], reused['reused_from']), ('reuse', original['record_id']))

    def register_scoped_suite(self, **options):
        suite = {'cwd': 'backend', 'command': 'echo backend', 'depends_on': [], **options}
        directory = self.repo / suite['cwd']
        directory.mkdir()
        (directory / 'app.py').write_text('x = 1\n')
        (self.repo / '.suite-gate.json').write_text(json.dumps({'full_suites': [suite]}))
        return directory, suite['command']

    def run_scoped_suite(self, directory, command):
        result = self.gate('run', '--purpose', 'release', '--', command, cwd=directory)
        self.assertEqual(result.returncode, 0, result.stderr)
        return self.records()[-1]

    def test_dockerfile_change_invalidates_full_suite_pass(self):
        directory, command = self.register_scoped_suite()
        first = self.run_scoped_suite(directory, command)
        self.assertEqual(first['mode'], 'container')

        (self.context / 'Dockerfile').write_text('FROM scratch\n# new image\n')
        second = self.run_scoped_suite(directory, command)

        self.assertEqual(second['mode'], 'container')
        self.assertIsNone(second['reused_from'])
        self.assertEqual(second['tree'], first['tree'])
        self.assertNotEqual(second['envversion'], first['envversion'])
        self.assertNotEqual(second['fingerprint'], first['fingerprint'])

    def test_listed_lock_change_invalidates_a_full_suite_outside_its_scope(self):
        directory, command = self.register_scoped_suite()
        first = self.run_scoped_suite(directory, command)

        (self.repo / 'files/b.lock').write_text('updated lock\n')
        second = self.run_scoped_suite(directory, command)

        self.assertEqual(second['mode'], 'container')
        self.assertIsNone(second['reused_from'])
        self.assertEqual(second['tree'], first['tree'])
        self.assertNotEqual(second['fingerprint'], first['fingerprint'])

    def test_identical_image_and_suite_reuse_the_previous_pass(self):
        directory, command = self.register_scoped_suite()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'registered suite')
        tested = rev(self.repo, 'HEAD')
        first = self.run_scoped_suite(directory, command)
        second = self.run_scoped_suite(directory, command)
        self.assertEqual(first['mode'], 'container')
        self.assertEqual((second['kind'], second['reused_from']), ('reuse', first['record_id']))

        # Release checks validate the committed image, even if the work tree has a different one.
        (self.context / 'inputs.txt').write_text('# dirty image\nfiles/b.lock\n')
        self.assertEqual(gate_call(self, 'lacking_full_suites', tested), [])

    def test_image_change_keeps_the_pass_for_suites_that_skip_the_container(self):
        for options, mode in (({'local_only': True}, 'local'), ({'container': False}, 'remote-host')):
            with self.subTest(mode=mode):
                if mode == 'local':
                    self.unbrake_here()
                else:
                    self.brake_here()
                directory, command = self.register_scoped_suite(cwd=mode, **options)
                first = self.run_scoped_suite(directory, command)
                self.assertEqual(first['mode'], mode)
                (self.context / 'inputs.txt').write_text(f'# image change for {mode}\nfiles/b.lock\n')
                second = self.run_scoped_suite(directory, command)
                self.assertEqual((second['kind'], second['reused_from']), ('reuse', first['record_id']))
        self.assertEqual(self.docker_calls(), [])

    def test_no_dockerfile_keeps_the_legacy_fingerprint(self):
        (self.context / 'Dockerfile').unlink()
        directory, command = self.register_scoped_suite()
        first = self.run_scoped_suite(directory, command)
        legacy = hashlib.sha256(f"{first['tree']}\0shell\0echo backend\0backend".encode()).hexdigest()
        self.assertEqual(first['fingerprint'], legacy)
        self.assertEqual(first['mode'], 'remote-host')
        self.assertEqual(self.docker_calls(), [])

    def test_directory_opt_out_runs_on_remote_host_without_reading_bad_contract(self):
        (self.context / 'inputs.txt').write_text('../outside\n')
        (self.repo / '.suite-gate.json').write_text(json.dumps({
            'full_suites': [{'command': 'echo registered', 'container': False}]}))
        result = self.gate('run', '--', 'echo manual')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records()[-1]['mode'], 'remote-host')
        self.assertEqual(self.docker_calls(), [])

    def test_local_only_precedes_container(self):
        (self.repo / '.suite-gate.json').write_text(json.dumps({
            'full_suites': [{'command': 'echo local', 'local_only': True}]}))
        proc = self.start('run', '--', 'echo local')
        self.wait_until(lambda: any(w.get('remote') for w in self.status()['waiting']))
        self.unbrake_here()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.records()[-1]['mode'], 'local')
        self.assertEqual(self.docker_calls(), [])

    def test_invalid_input_cannot_run_on_the_remote_host(self):
        (self.context / 'inputs.txt').write_text('files/../app.py\n')
        code, _, err = self.run_fallback('--', 'echo local')
        self.assertEqual(code, 0, err)
        event, = self.status()['environment_faults']
        self.assertEqual((event['stage'], event['envversion']), ('description', None))
        self.assertIn('repository-relative ordinary file', event['summary'])
        self.assertEqual(self.records()[-1]['mode'], 'local')
        self.assertEqual(self.docker_calls(), [])

    def test_watchdog_removes_the_container_on_silence(self):
        self.env['SUITE_GATE_SILENCE_SECONDS'] = '1'
        result = self.gate('run', '--', 'sleep 30')
        self.assertEqual(result.returncode, 124, result.stderr)
        [run] = [c for c in self.docker_calls() if c[0] == 'run']
        name = run[run.index('--name') + 1]
        self.assertIn(['kill', name], self.docker_calls())
        self.assertIn(['rm', '-f', name], self.docker_calls())
        self.assertFalse((self.host / name).exists())

    def test_watchdog_removes_the_container_when_docker_reports_oom(self):
        (self.host / 'oom').touch()
        result = self.gate('run', '--', 'sleep 30')
        self.assertEqual(result.returncode, 137, result.stderr)
        [run] = [c for c in self.docker_calls() if c[0] == 'run']
        name = run[run.index('--name') + 1]
        self.assertIn(['kill', name], self.docker_calls())
        self.assertIn(['rm', '-f', name], self.docker_calls())
        self.assertFalse((self.host / name).exists())

    def test_watchdog_removes_the_container_on_time_limit(self):
        suite = 'echo launched; sleep 30'
        (self.repo / '.suite-gate.json').write_text(json.dumps({
            'full_suites': [{'command': suite}], 'time_limit_minutes': 0.04}))
        result = self.gate('run', '--', suite)
        self.assertEqual(result.returncode, 124, result.stderr)
        self.assertIn('limit', result.stderr)
        [run] = [c for c in self.docker_calls() if c[0] == 'run']
        name = run[run.index('--name') + 1]
        self.assertIn(['kill', name], self.docker_calls())
        self.assertIn(['rm', '-f', name], self.docker_calls())
        self.assertFalse((self.host / name).exists())

    def test_reconnecting_gate_removes_only_the_unconfirmed_container(self):
        self.brake_here(remote_lost_seconds=2, remote_heartbeat_seconds=0.15,
                        remote_retry_seconds=0.1)
        # The fake SSH client checks "down" at connect time. Close existing
        # followers too so the simulated disconnect stops their heartbeats. Like the real one it
        # ends with the process --pid names, so none outlives the test (#1019).
        self.host_tool('s3', 'tail', '''for output do :; done
for arg do
    case "$arg" in
        --pid=*)
            [ -f "${output%.*}.container" ] || break
            while [ ! -f "$HOME/../down" ] && kill -0 "${arg#--pid=}" 2>/dev/null; do sleep 0.05; done
            exit 0 ;;
    esac
done
exec /usr/bin/tail "$@"''')
        # Never released: the lost connection ends it, or the end of this test, however that comes.
        proc = self.start('run', '--', until_released(self.tmp / 'release'))
        self.wait_until(lambda: any(c[0] == 'run' for c in self.docker_calls()))
        [run] = [c for c in self.docker_calls() if c[0] == 'run']
        name = run[run.index('--name') + 1]
        residual = self.host / name
        self.wait_until(residual.exists)
        unrelated = self.host / 'suite-gate-job-12345678-42'
        unrelated.touch()
        (self.host / 'cleanup-down').touch()
        (self.host / 'down').touch()
        self.wait_until(lambda: ['kill', name] in self.docker_calls())
        self.wait_until(lambda: any(h.get('phase') == 'unconfirmed' for h in self.status()['remote']))
        self.assertTrue(residual.exists())
        (self.host / 'cleanup-down').unlink()
        (self.host / 'down').unlink()
        self.wait_until(lambda: not residual.exists())
        self.assertTrue(unrelated.exists())
        proc.terminate()
        self.finish(proc)

    def test_the_reconnecting_test_leaves_no_process_however_it_ends(self):
        # The test above in a process of its own. Everything it starts, the simulated host's
        # processes included, has its TMPDIR, by which they are found here.
        name = 'test_reconnecting_gate_removes_only_the_unconfirmed_container'
        for ending in ('passes', 'fails', 'killed', 'killed with its group'):
            with self.subTest(ending=ending):
                root = self.tmp / f'run-{ending.replace(" ", "-")}'
                root.mkdir()
                stage = root / 'stage'
                code = ('import sys, time, unittest\nfrom pathlib import Path\n'
                        f'sys.path.insert(0, {str(Path(__file__).parent)!r})\nimport test_gate\n'
                        f'case = test_gate.ContainerOffloadTests({name!r})\n'
                        'wait, calls = case.wait_until, []\n'
                        'def wait_until(*args, **kwargs):\n'
                        '    wait(*args, **kwargs)\n'
                        '    calls.append(1)\n'
                        # Its second wait ends with the container running; "down" is not there yet.
                        f'    if len(calls) == 2 and {ending!r} != "passes":\n'
                        # Not this process: its own command line holds '/tail'.
                        "        wait(lambda: any('/tail' in c for (pid, _), c in\\\n"
                        f'            test_gate.processes_with_tmpdir({str(root)!r}).items()\\\n'
                        '            if pid != test_gate.os.getpid()))\n'
                        f'        Path({str(stage)!r}).touch()\n'
                        f'        if {ending!r} != "fails": time.sleep(600)\n'
                        "        case.fail('on purpose')\n"
                        'case.wait_until = wait_until\n'
                        'result = unittest.TextTestRunner().run(case)\n'
                        'sys.exit(not result.wasSuccessful())\n')
                run = subprocess.Popen([sys.executable, '-c', code], cwd=root, text=True,
                                       env=dict(os.environ, TMPDIR=str(root)), start_new_session=True,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                self.addCleanup(end_processes_with_tmpdir, root)
                if ending.startswith('killed'):
                    self.wait_until(lambda: stage.exists() or run.poll() is not None, timeout=120)
                    self.assertTrue(stage.exists(), 'the test ended before it was killed')
                    (os.kill if ending == 'killed' else os.killpg)(run.pid, signal.SIGKILL)
                    run.wait()
                    run.stderr.close()
                else:
                    _, err = run.communicate(timeout=180)
                    self.assertEqual(run.returncode, ending == 'fails', err)
                    self.assertEqual('on purpose' in err, ending == 'fails', err)
                deadline = time.monotonic() + 30
                while (left := processes_with_tmpdir(root)) and time.monotonic() < deadline:
                    time.sleep(0.2)
                self.assertEqual(left, {}, "\n".join(left.values()))


class OffloadTests(RemoteMixin, GateCase):
    def gate_module(self):
        try:
            return gate
        except NameError:
            from test_suite_gate import gate as loaded_gate
            return loaded_gate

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

    def test_remote_uv_prepares_registered_and_no_sync_extras(self):
        host = self.add_host('s3')
        self.brake_here()
        uv = host / 'bin/uv'
        uv.write_text(f'''#!{sys.executable}
import os, sys
from pathlib import Path
args = sys.argv[1:]
if args == ['python', 'find', '3.13']:
    sys.exit(0)
if args == ['sync', '--frozen', '--python', '3.13', '--extra', 'dev', '--group', 'lint']:
    Path('.venv').mkdir(exist_ok=True)
elif args == ['run', '--no-sync', '--extra', 'dev', 'python', '-c', 'pass']:
    sys.exit(0 if os.getenv('UV_PYTHON') == '3.13' and Path('.venv').is_dir() else 1)
else:
    sys.exit(2)
''')
        uv.chmod(0o755)
        bad = [uv, 'sync', '--frozen', '--python', '3.13', '--extra dev', '--group', 'lint']
        self.assertEqual(subprocess.run(bad, cwd=host).returncode, 2)
        (self.repo / 'uv.lock').write_text('version = 1\n')
        (self.repo / '.python-version').write_text('3.13\n')
        (self.repo / 'pyproject.toml').write_text('[project]\nname = "demo"\n')
        registry = {'full_suites': [{'command': 'uv run --group lint python -c pass'}]}
        (self.repo / '.suite-gate.json').write_text(json.dumps(registry))
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'pinned project')
        result = self.gate('run', '--', 'uv run --no-sync --extra dev python -c pass')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records()[-1]['host'], host.name)

    def test_the_copy_there_has_one_commit_of_what_was_sent(self):
        self.add_host('s3')
        self.brake_here()
        suite = ('git show HEAD:new.txt && test -z "$(git status --porcelain)" '
                 '&& test "$(git rev-list --count HEAD)" = 1 '
                 '&& test -z "$(git remote)" && test "$(git for-each-ref | wc -l)" = 1 '
                 # What a run leaves behind must not reach the next one.
                 '&& git remote add origin /nowhere && git branch left && touch .git/HEAD.lock')
        for text in ('first', 'second'):
            with self.subTest(text=text):
                (self.repo / 'new.txt').write_text(f'{text}\n')
                result = self.gate('run', '--', suite)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(text, result.stdout)
                self.assertEqual(self.records()[-1]['host'], 's3')

    def test_a_pass_there_is_reused_here_and_status_shows_the_run_there(self):
        self.add_host('s3')
        self.brake_here()
        release = self.tmp / 'release'
        suite = f'echo run >> {self.counter}; {until_released(release)}'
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


    def guards(self):
        return [c for c in processes_with_tmpdir(self.tmp).values() if 'suite-gate-guard' in c]

    def test_killing_the_gate_ends_the_run_there(self):
        proc, suite = self.long_run_there()
        proc.kill()
        self.wait_until(lambda: running_since(suite) is None, timeout=15,
                        message='the suite on s3 to end')
        self.wait_until(lambda: not self.guards(), message='the guard to leave')
        self.assertEqual(self.records(), [])

    def test_the_guard_tries_until_the_host_answers(self):
        proc, suite = self.long_run_there()
        down = self.remotes / 's3/down'
        down.touch()
        proc.kill()
        time.sleep(5)
        self.assertIsNotNone(running_since(suite))
        down.unlink()
        self.wait_until(lambda: running_since(suite) is None, timeout=15,
                        message='the suite on s3 to end after the link came back')
        self.wait_until(lambda: not self.guards(), message='the guard to leave')

    def test_the_guard_ends_a_job_that_starts_after_the_kill(self):
        self.add_host('s3')
        ended = self.tmp / 'stops'
        host = gate.RemoteHost({'host': 's3'}, 'x', dict(gate.DEFAULTS), 'late')
        host.connect = -57  # looks for a late start for 3 s
        host.stop_script = lambda jobs: ''
        host.prelude = lambda: 'x'
        host.ssh_argv = lambda: ['/bin/sh', '-c', f'cat >> {ended}']
        for line, least, most in (('starting', 2, 9), ('started', 1, 1)):
            with self.subTest(line=line):
                ended.unlink(missing_ok=True)
                host.start_guard()
                guard, host.guard = host.guard, None
                guard.stdin.write(f'{line}\n'.encode())
                guard.stdin.close()
                self.assertEqual(guard.wait(timeout=15), 0)
                self.assertTrue(least <= len(ended.read_text()) <= most, ended.read_text())

    def test_the_guard_never_turns_to_another_ssh(self):
        """Its ssh is the one found at the start; once that is gone it gives up."""
        first, other = self.tmp / 'first', self.tmp / 'other'
        used = self.tmp / 'other-used'
        for directory, body in ((first, 'exit 255'), (other, f'touch {used}')):
            directory.mkdir()
            (directory / 'ssh').write_text(f'#!/bin/sh\n{body}\n')
            (directory / 'ssh').chmod(0o755)
        host = gate.RemoteHost({'host': 's3'}, 'x', dict(gate.DEFAULTS), 'gone')
        path = f"{first}{os.pathsep}{other}{os.pathsep}{os.environ['PATH']}"
        with unittest.mock.patch.dict(os.environ, PATH=path):
            host.start_guard()
        guard, host.guard = host.guard, None
        (first / 'ssh').unlink()
        guard.stdin.close()
        self.assertEqual(guard.wait(timeout=10), 1)
        self.assertFalse(used.exists())

    def test_a_guard_ends_only_the_jobs_of_its_own_claim(self):
        proc, suite = self.long_run_there()
        host = gate.RemoteHost({'host': 's3'}, 'x', dict(gate.DEFAULTS), 'other')
        self.assertIn(f'job-{host.tag}-*', host.stop_script(f'job-{host.tag}-*'))
        [job] = list((self.remotes / 's3/home').rglob('job/job-*.wpid'))
        done = subprocess.run(['/bin/sh', '-s'], text=True, capture_output=True, timeout=30,
                              input=f'J={job.parent}\n' + host.stop_script(f'job-{host.tag}-*'))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIsNotNone(running_since(suite))
        proc.terminate()
        self.finish(proc)
        self.assertIsNone(running_since(suite))

    def test_no_guard_is_left_after_a_run_there(self):
        self.add_host('s3')
        self.brake_here()
        result = self.gate('run', '--', 'true')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.records()[-1]['host'], 's3')
        self.assertEqual(self.guards(), [])


class HcomClaimTests(RemoteMixin, GateCase):
    """What hcom is told about running suites (`hcom scope sync --source gate:<run id>`)."""

    def syncs(self):
        path = self.tmp / 'scope.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def shown(self):
        """The claims hcom shows now: the last sync of each source, until it runs out."""
        last = {s['source']: s['claims'] for s in self.syncs()}
        return [c for claims in last.values() for c in claims if datetime.fromisoformat(
            c['until'].replace('Z', '+00:00')).timestamp() > time.time()]

    def mode(self, mode):
        (self.tmp / 'scope-mode').write_text(mode)

    def held_suite(self):
        release = self.tmp / 'release'
        release.unlink(missing_ok=True)
        return until_released(release), release

    def test_the_claim_is_valid_15_minutes_and_renewed_every_5(self):
        with unittest.mock.patch.object(gate, 'hcom_scope', return_value=(0, '')) as sent, \
                unittest.mock.patch.object(gate.threading, 'Thread'), \
                unittest.mock.patch.dict(os.environ):
            os.environ.pop('SUITE_GATE_CLAIM_SECONDS', None)
            claim = gate.SuiteClaim(['hcom'], 'gate:x', {}, None)
            claim.start()
        [until] = [c['until'] for c in json.loads(sent.call_args.args[2])['claims']]
        left = datetime.fromisoformat(until.replace('Z', '+00:00')).timestamp() - time.time()
        self.assertAlmostEqual(left, 15 * 60, delta=5)

    def test_renewals_keep_to_every_5_minutes_whatever_a_report_took(self):
        clock, attempts = [1000.0], []

        def wait(seconds):
            clock[0] += seconds
            return len(attempts) == 4

        def send(running):
            attempts.append(clock[0] - 1000)
            clock[0] += (2, 2, 301, 0)[len(attempts) - 1]
        with unittest.mock.patch.object(gate.threading, 'Thread'), \
                unittest.mock.patch.object(gate.time, 'monotonic', lambda: clock[0]):
            claim = gate.SuiteClaim(['hcom'], 'gate:x', {}, None)
            claim.done, claim.send = unittest.mock.Mock(wait=wait), send
            claim.start()
            claim._renew()
        self.assertEqual(attempts, [0, 300, 600, 1200])  # one that took 301 s skips a turn

    def test_a_suite_past_its_estimate_stays_shown_here_and_on_another_host(self):
        self.env['SUITE_GATE_CLAIM_SECONDS'] = '4'
        for host in (socket.gethostname(), 's3'):
            with self.subTest(host):
                if host == 's3':
                    self.add_host('s3')
                    self.brake_here()
                suite, release = self.held_suite()
                release.touch()  # a quick pass to estimate by
                code, _, err = self.finish(self.start('run', '--rerun', 'again', '--', suite))
                self.assertEqual(code, 0, err)
                release.unlink()
                before = len(self.syncs())
                proc = self.start('run', '--rerun', 'again', '--', suite)
                self.wait_until(self.shown, message='the claim')
                deadline = time.monotonic() + 6
                while time.monotonic() < deadline:
                    self.assertEqual([c['host'] for c in self.shown()], [host])
                    time.sleep(0.1)
                self.assertGreaterEqual(len(self.syncs()) - before, 4)  # renewed every 4/3 s
                self.assertIsNone(self.shown()[0]['ends_at'])  # the estimate is over
                release.touch()
                code, _, err = self.finish(proc)
                self.assertEqual(code, 0, err)
                self.assertEqual(self.shown(), [])

    def test_a_badly_quoted_hcom_command_does_not_break_the_gate(self):
        self.env['SUITE_GATE_HCOM'] = "hcom 'oops"
        result = self.gate('run', '--', 'true')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('SUITE_GATE_HCOM', result.stderr)

    def test_a_suite_here_is_shown_past_its_validity_until_it_ends(self):
        self.env['SUITE_GATE_CLAIM_SECONDS'] = '4'
        suite, release = self.held_suite()
        proc = self.start('run', '--', suite)
        self.wait_until(self.shown, message='the claim')
        [claim] = self.shown()
        self.assertEqual({k: v for k, v in claim.items() if k != 'until'}, {
            'id': 'suite', 'agent': 't-tester', 'session_id': None, 'resource': 'repo',
            'host': socket.gethostname(), 'purpose': '執行整套測試', 'ends_at': None})
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            self.assertEqual(len(self.shown()), 1)
            time.sleep(0.1)
        release.touch()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.shown(), [])
        suite, release = self.held_suite()  # now there is a past duration to go by
        # A Codex started by a Claude has both variables.
        self.env.update(HCOM_TOOL='codex', CODEX_THREAD_ID='mine', CLAUDE_CODE_SESSION_ID='starter')
        proc = self.start('run', '--rerun', 'again', '--', suite)
        self.wait_until(self.shown, message='the second claim')
        self.assertIsNotNone(self.shown()[0]['ends_at'])
        self.assertEqual(self.shown()[0]['session_id'], 'mine')
        release.touch()
        self.finish(proc)

    def test_a_suite_on_another_host_names_that_host(self):
        self.add_host('s3')
        self.brake_here()
        suite, release = self.held_suite()
        proc = self.start('run', '--', suite)
        self.wait_until(self.shown, message='the claim')
        self.assertEqual(self.shown()[0]['host'], 's3')
        release.touch()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.shown(), [])

    def test_a_killed_gate_leaves_a_claim_that_runs_out(self):
        self.env['SUITE_GATE_CLAIM_SECONDS'] = '4'
        proc = self.start('run', '--', self.held_suite()[0])
        self.wait_until(self.shown, message='the claim')
        proc.kill()
        proc.wait()
        self.assertEqual(len(self.shown()), 1)
        self.wait_until(lambda: not self.shown(), timeout=5, message='the claim to run out')

    def test_an_interrupted_suite_is_taken_off(self):
        proc = self.start('run', '--', self.held_suite()[0])
        self.wait_until(lambda: self.status()['running'] and self.shown(), message='the claim')
        proc.send_signal(signal.SIGTERM)
        self.finish(proc)
        self.assertEqual(self.shown(), [])

    def test_a_run_not_confirmed_ended_there_keeps_its_claim_until_it_runs_out(self):
        proc, _ = self.long_run_there()
        (self.remotes / 's3/down').touch()
        proc.send_signal(signal.SIGTERM)
        self.finish(proc)
        self.assertEqual([c['host'] for c in self.shown()], ['s3'])

    def test_a_missed_first_report_is_made_up_and_a_missed_removal_runs_out(self):
        self.env['SUITE_GATE_CLAIM_SECONDS'] = '4'
        self.mode('fail')
        suite, release = self.held_suite()
        proc = self.start('run', '--', suite)
        self.wait_until(lambda: self.status()['running'], message='the suite to run')
        self.assertEqual(self.shown(), [])
        time.sleep(0.5)
        self.mode('')
        self.wait_until(self.shown, timeout=5, message='the renewal')
        self.mode('fail')
        release.touch()
        code, _, err = self.finish(proc)
        self.assertEqual(code, 0, err)
        self.assertIn('its claim runs out by itself', err)
        self.wait_until(lambda: not self.shown(), timeout=5, message='the claim to run out')

    def test_a_hanging_failing_or_older_hcom_never_fails_a_suite(self):
        for mode in ('hang', 'fail', 'old'):
            with self.subTest(mode):
                self.mode(mode)
                started = time.monotonic()
                result = self.gate('run', '--rerun', 'again', '--', 'true')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertLess(time.monotonic() - started, 10)
                self.assertEqual('hcom does not show' in result.stderr, mode != 'old',
                                 result.stderr)

    def test_an_interrupt_during_the_first_report_still_stops_the_run(self):
        self.mode('hang')
        proc = self.start('run', '--', self.suite())
        self.wait_until(lambda: any('scope sync' in c for c in processes_with_tmpdir(self.tmp).values()),
                        message='the report to start')
        proc.send_signal(signal.SIGTERM)
        code, _, err = self.finish(proc)
        self.assertEqual((code, self.runs()), (128 + signal.SIGTERM, 0), err)

    def test_a_gate_with_temporary_state_never_reaches_the_real_hcom(self):
        self.env.pop('SUITE_GATE_HCOM')  # leaves the one on PATH
        result = self.gate('run', '--', 'true')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.syncs(), [])


class RemoteRetryTests(RemoteMixin, AffectedCase):
    def setUp(self):
        super().setUp()
        self.add_host('s3')

    def mark(self, **changes):
        self.registry.update(changes)
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'marks')

    def where(self, there, here):
        """A command running `there` on any other host and `here` on this one. Before it
        ends there it frees this host (as unbrake_here()), so the run here starts at once."""
        free = self.tmp / 'proc/pressure/io.free'
        free.write_text('some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n'
                        'full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n')
        unbrake = (f'cp {free} {free}.tmp && mv {free}.tmp {self.tmp}/proc/pressure/io')
        return (f'echo run >> {self.counter}; case "$PWD" in {self.remotes}/*) {unbrake}; '
                f'{there};; *) {here};; esac')

    def gaps(self):
        return {g['host']: g for g in self.status()['remote_gaps']}

    def test_an_affected_group_sent_there_runs_again_here_and_the_summary_has_it(self):
        self.brake_here()
        self.mark(affected=dict(self.registry['affected'], commands=dict(
            self.registry['affected']['commands'],
            **{'.': self.where('echo "bash: pytest: command not found" >&2; exit 127',
                               f'echo "$PWD {{tests}}" >> {self.log}')})))
        self.touch('src/app.py')
        result = self.gate('affected', '--base', 'HEAD', '--purpose', 'pre-merge')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('it is not recorded as a pass or a fail and it runs here at once',
                      result.stderr)
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py'])])
        [group] = [r for r in self.records() if r.get('kind') == 'affected']
        self.assertEqual((group['host'], group['exit_code']), (None, 0))
        [summary] = [r for r in self.records() if r.get('kind') == 'affected-summary']
        self.assertTrue(summary['passed'])
        [entry] = summary['groups']
        self.assertEqual((entry['kind'], entry['dir'], entry['exit_code'], entry['reused']),
                         ('affected', '.', 0, None))
        self.assertIn('pytest: command not found', self.gaps()['s3']['missing'])


class TicketTests(unittest.TestCase):
    """The background failure ticket, through the ticket flow it shares with the cleanup one."""

    def report(self, opened=None, issues=(), label_error=None):
        """(the URL reported, the gh calls, the state kept) with these issues in the tracker."""
        suite, calls = {'cwd': '.', 'command': 'pytest'}, []
        title = f'Background full suite failed: {Path(self.root).name} (.) pytest'
        issues = [dict(i, title=title if i.get('title') is None else i['title'], url=f"u/issues/{i['number']}")
                  for i in issues]
        state = {'background_issues': {json.dumps(['o/r', 'key']): opened}} if opened else {}

        def gh(args, tracker):
            calls.append(args[:2])
            if args[1] == 'view':
                return json.dumps(next(i for i in issues if str(i['number']) == args[2]))
            if args[1] == 'list':
                return json.dumps([i for i in issues if i['state'] == 'OPEN'])
            if args[1] == 'create' and '--label' in args and label_error:
                raise RuntimeError(label_error)
            return 'https://github.com/o/r/issues/9\n' if args[1] == 'create' else ''
        with unittest.mock.patch.object(gate, 'gh', gh), \
                unittest.mock.patch.object(gate, 'with_state', lambda change: change(state)), \
                unittest.mock.patch.object(gate, 'warn'):
            url = gate.report_failure(self.root, {'cleanup': {'github_repo': 'o/r'}}, suite, 'key',
                                      'a' * 40, 'f' * 64, 1, None)
        return url, [call[1] for call in calls], state.get('background_issues', {}).get(json.dumps(['o/r', 'key']))

    def setUp(self):
        root = tempfile.TemporaryDirectory(prefix='suite-gate-test-')
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        git(self.root, 'init', '-q')

    def test_it_comments_on_its_open_ticket_and_otherwise_opens_one(self):
        new = 'https://github.com/o/r/issues/9'
        cases = {
            'its own, still open': (dict(opened=3, issues=[dict(number=3, state='OPEN')]),
                                    ('u/issues/3', ['view', 'comment'], 3)),
            'its own is closed, another has the title': (
                dict(opened=3, issues=[dict(number=3, state='CLOSED'), dict(number=4, state='OPEN', title='other'),
                                       dict(number=5, state='OPEN')]),
                ('u/issues/5', ['view', 'list', 'comment'], 5)),
            'only another title': (dict(issues=[dict(number=4, state='OPEN', title='other')]),
                                   (new, ['list', 'create'], 9)),
            'no such label': (dict(label_error='label not found'), (new, ['list', 'create', 'create'], 9))}
        for name, (given, expected) in cases.items():
            with self.subTest(name):
                self.assertEqual(self.report(**given), expected)


class ObjectionTests(unittest.TestCase):
    def test_a_lat_that_cannot_answer_holds_the_approval_back(self):
        """No LAT there, one that fails, and one whose answer is not readable."""
        with tempfile.TemporaryDirectory(prefix='suite-gate-test-') as tmp:
            root = Path(tmp)
            lat = root / 'lat/scripts/lat.py'
            lat.parent.mkdir(parents=True)
            script = root / 'three-tier-testing/scripts/suite-gate.py'
            answers = {None: 'cannot check', 'raise SystemExit("broken")': 'broken', 'print("yes")': 'cannot check',
                       'print("{}")': 'cannot check', 'print("null")': 'cannot check',
                       """print('{"objection": "D2 said no"}')""": 'D2 said no'}
            with unittest.mock.patch.object(gate, 'SCRIPT', script):
                for text, why in answers.items():
                    with self.subTest(text):
                        if text:
                            lat.write_text(text)
                        self.assertIn(why, gate.later_objection(root, root, 'main', 'a' * 40))
                lat.write_text("""print('{"objection": null}')""")
                self.assertIsNone(gate.later_objection(root, root, 'main', 'a' * 40))


class RetiredPreCommitTests(GateCase):
    """The pre-commit check is gone; the block earlier gates put in the hook can still be removed."""
    BLOCK = ('# >>> suite-gate pre-commit >>>\n'
             '# Added by suite-gate.py install-pre-commit; remove with uninstall-pre-commit.\n'
             'uv run --no-project python /skills/suite-gate.py pre-commit || exit 1\n'
             '# <<< suite-gate pre-commit <<<\n')

    def setUp(self):
        super().setUp()
        self.hook = self.repo / '.git/hooks/pre-commit'

    def install(self, text):
        self.hook.parent.mkdir(exist_ok=True)
        self.hook.write_bytes(text if isinstance(text, bytes) else text.encode())
        self.hook.chmod(0o755)

    def uninstall(self, *extra):
        return self.gate('uninstall-pre-commit', '--repo', str(self.repo), *extra)

    def test_the_commands_are_gone(self):
        for command in (['pre-commit'], ['install-pre-commit', '--repo', str(self.repo)]):
            result = self.gate(*command)
            self.assertEqual(result.returncode, 2)
            self.assertIn('invalid choice', result.stderr)
        self.assertFalse(self.hook.exists())

    def test_only_the_block_goes_and_the_users_own_lines_stay(self):
        cases = {'after': ('#!/bin/sh\n', '\necho mine\n'),
                 'around': ('#!/usr/bin/env bash\nset -e\nlint || exit 1\n', 'echo last'),
                 'no shebang': ('', 'echo mine\n'),
                 'crlf and other text': ('#!/bin/sh\n', 'echo \u6e2c\u8a66\r\n# suite-gate is great\n'),
                 'comment only': ('#!/bin/sh\n# keep me\n', ''),
                 'a checker as the shebang': ('#!/usr/local/bin/check-commit\n', ''),
                 'a checker behind env': ('#!/usr/bin/env -S check-commit --strict\n', '\n'),
                 'a shell with options': ('#!/bin/sh -e\n', '')}
        for name, (before, after) in cases.items():
            with self.subTest(name):
                self.install(before + self.BLOCK + after)
                result = self.uninstall()
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.hook.read_bytes(), (before + after).encode())
                self.assertTrue(os.access(self.hook, os.X_OK))
                again = self.uninstall()
                self.assertIn('No changes', again.stdout)
                self.assertEqual(self.hook.read_bytes(), (before + after).encode())

    def test_a_block_naming_the_gate_by_any_plain_absolute_path_goes(self):
        for path in ('/skills/suite-gate.py', '/my skills/suite-gate.py', "/it's here/suite-gate.py", '/技能/suite-gate.py'):
            with self.subTest(path):
                self.install('#!/bin/sh\n' + self.BLOCK.replace('/skills/suite-gate.py', shlex.quote(path)) + 'lint\n')
                result = self.uninstall()
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.hook.read_text(), '#!/bin/sh\nlint\n')

    def test_a_block_saved_with_other_line_ends_goes_too(self):
        crlf = self.BLOCK.replace('\n', '\r\n')
        begin, *_, end = self.BLOCK.splitlines(True)
        marks_only = self.BLOCK.replace(begin, begin[:-1] + '\r\n').replace(end, end[:-1] + ' \r\n')
        for name, block in {'crlf': crlf, 'only the markers': marks_only, 'no last line end': crlf[:-2]}.items():
            for before, after in (('#!/bin/sh\r\nset -e\n', ''), ('#!/bin/sh\n', 'lint\r\necho a\n')):
                if after and not block.endswith('\n'):
                    continue
                with self.subTest(name, after=after):
                    self.install(before + block + after)
                    result = self.uninstall()
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(self.hook.read_bytes(), (before + after).encode())
        self.install('#!/bin/sh\r\n' + crlf)
        self.assertEqual(self.uninstall().returncode, 0)
        self.assertFalse(self.hook.exists())

    def test_a_commit_works_again_and_still_runs_the_users_check(self):
        mark = self.tmp / 'mine-ran'
        self.install('#!/bin/sh\n' + self.BLOCK + f'touch {mark}\n')
        replace(self.repo / 'app.py', 'changed\n')
        refused = subprocess.run(['git', 'commit', '-qam', 'x'], cwd=self.repo, env=GIT_ENV, capture_output=True)
        self.assertNotEqual(refused.returncode, 0)
        self.assertEqual(self.uninstall().returncode, 0)
        git(self.repo, 'commit', '-qam', 'x')
        self.assertTrue(mark.exists())

    def test_a_file_with_nothing_else_is_removed(self):
        for name, text in {'created by the gate': '#!/bin/sh\n' + self.BLOCK.replace(
                                '>>>\n', '>>>\n# suite-gate created this file; uninstall removes it.\n', 1),
                           'shebang only': '#!/usr/bin/env bash\n\n' + self.BLOCK, 'block only': self.BLOCK}.items():
            with self.subTest(name):
                self.install(text)
                self.assertEqual(self.uninstall().returncode, 0)
                self.assertFalse(self.hook.exists())

    def test_what_it_cannot_tell_apart_is_left_unchanged(self):
        begin, added, run, end = self.BLOCK.splitlines(True)
        cases = {'no end': '#!/bin/sh\n' + begin + 'echo mine\n', 'no begin': '#!/bin/sh\necho mine\n' + end,
                 'reversed': end + 'echo mine\n' + begin, 'twice': self.BLOCK + 'echo mine\n' + self.BLOCK,
                 # The inner markers were changed or lost: the outer two must not take the lint line.
                 **{f'twice, inner markers {name}': self.BLOCK.replace(end, inner_end) + 'lint || exit 1\n'
                    + self.BLOCK.replace(begin, inner_begin) for name, inner_end, inner_begin in (
                        ('crlf', end.replace('\n', '\r\n'), begin.replace('\n', '\r\n')),
                        ('with spaces', end.replace('\n', ' \n'), begin.replace('\n', '\t \n')),
                        ('indented', '  ' + end, '  ' + begin), ('edited', '#' + end, begin.replace('# ', '#')),
                        ('commented on', end.replace('\n', ' old\n'), begin.replace('\n', ' old\n')),
                        ('gone', '', ''))},
                 'own line inside': self.BLOCK.replace(end, 'lint || exit 1\n' + end),
                 'own comment inside': self.BLOCK.replace(end, '# why we lint\n' + end),
                 'changed command': self.BLOCK.replace('uv run', 'lint && uv run'),
                 'a second command': self.BLOCK.replace(end, run.replace('/skills/', '/project/tools/') + end),
                 'the command twice': self.BLOCK.replace(run, run * 2),
                 'no command': self.BLOCK.replace(run, ''),
                 'its comment twice': self.BLOCK.replace(added, added * 2),
                 'its comment after the command': self.BLOCK.replace(added + run, run + added),
                 **{f'the project\'s own script as {path}': self.BLOCK.replace('/skills/suite-gate.py', path) for path in (
                     '"$(git rev-parse --show-toplevel)/tools/suite-gate.py"', '"`pwd`/suite-gate.py"', '"$PWD"/suite-gate.py',
                     '/$TOOLS/suite-gate.py', "'/$TOOLS/suite-gate.py'", 'tools/suite-gate.py', './suite-gate.py', 'suite-gate.py',
                     '~/suite-gate.py', '/tools/*/suite-gate.py', '"/tools/suite-gate.py"', '/tools/my-suite-gate.py')},
                 'more after the command': self.BLOCK.replace('exit 1', 'exit 1; lint'),
                 'a command that goes on': self.BLOCK.replace('exit 1', 'exit 1 \\'),
                 'indented command': self.BLOCK.replace('uv run', '  uv run'),
                 'not text': b'#!/bin/sh\n' + self.BLOCK.encode() + b'\xff\xfe\n'}
        for name, text in cases.items():
            with self.subTest(name):
                self.install(text)
                before = self.hook.read_bytes()
                self.assertEqual(self.uninstall().returncode, 1)
                self.assertEqual(self.hook.read_bytes(), before)

    def test_preview_another_hook_and_a_missing_file_change_nothing(self):
        self.install('#!/bin/sh\n' + self.BLOCK)
        before = self.hook.read_bytes()
        self.assertIn('-# >>> suite-gate pre-commit >>>', self.uninstall('--preview').stdout)
        self.assertEqual(self.hook.read_bytes(), before)
        custom = '#!/bin/sh\n# >>> suite-gate pre-push >>>\necho mine\n'
        self.install(custom)
        self.assertIn('No changes', self.uninstall().stdout)
        self.assertEqual(self.hook.read_text(), custom)
        self.hook.unlink()
        self.assertEqual(self.uninstall().returncode, 0)
        self.assertFalse(self.hook.exists())


class QueueTests(GateCase):
    def test_build_runs_directly(self):
        self.assertIn('directly', self.gate('--help').stdout)
        (self.repo / '.suite-gate.json').write_text('{"heavy":["*bun run build"]}')
        self.assertEqual(run_hook('bun run build', self.repo, self.env).returncode, 0)
        self.assertEqual(self.gate('light', '--', 'true').returncode, 2)

    def test_slot_limit_comes_from_the_config(self):
        self.set_config(max_slots=1)
        a, release_a = self.blocker('a')
        self.wait_until(lambda: len(self.status()['running']) == 1, message='one running')
        b, release_b = self.blocker('b')
        self.wait_until(lambda: len(self.status()['waiting']) == 1, message='second queued')
        release_b.touch()
        time.sleep(0.3)
        self.assertIsNone(b.poll(), 'the queued suite must not start while the slot is taken')
        release_a.touch()
        self.assertEqual(self.finish(a)[0], 0)
        self.assertEqual(self.finish(b)[0], 0)

    def test_two_identical_requests_run_once(self):
        first = self.start('run', '--', self.suite(sleep=1))
        self.wait_until(lambda: self.runs() == 1, message='first run to start')
        second = self.start('run', '--', self.suite(sleep=1))
        self.assertEqual(self.finish(first)[0], 0)
        code, out, err = self.finish(second)
        self.assertEqual(code, 0)
        self.assertIn('already passed', out)
        self.assertIn('waiting for t-tester', err)
        self.assertEqual(self.runs(), 1)


class RegisteredCheckoutTests(AffectedCase):
    def test_nested_suites_can_build_the_same_path_concurrently(self):
        self.touch('.gitignore', '/web/build-test\n/fixture-input\n')
        self.touch('fixture-input', 'included\n')
        self.registry['fingerprint_include'] = ['fixture-input']
        for suite, name, other in zip(self.registry['full_suites'], ('root', 'web'), ('web', 'root')):
            suite['command'] = (
                'cd "$(git rev-parse --show-toplevel)" && '
                'test "$(git rev-parse HEAD)" = "$EXPECTED_HEAD" && '
                f'echo {name} > web/build-test && touch {self.tmp / name} && '
                f'while [ ! -f {self.tmp / other} ]; do sleep 0.05; done; '
                f'test "$(cat web/build-test)" = {name} || '
                f'{{ echo "{name} build was overwritten" >&2; exit 1; }}; '
                'test "$(cat fixture-input)" = included')
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'two suites with the same build path')
        self.env['EXPECTED_HEAD'] = rev(self.repo, 'HEAD')
        fingerprints = None
        for flags in ((), ('--rerun', 'verify parallel builds again')):
            with self.subTest(flags=flags):
                for name in ('root', 'web'):
                    (self.tmp / name).unlink(missing_ok=True)
                result = self.gate('run', '--registered', '.', 'web', '--purpose', 'release', *flags)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stderr.count('temporary checkout:'), 2, result.stderr)
                latest = {r['rel_cwd']: r['fingerprint'] for r in self.records()[-2:]}
                self.assertEqual(set(latest), {'.', 'web'})
                if fingerprints is not None:
                    self.assertEqual(latest, fingerprints)
                fingerprints = latest
                self.assertEqual(list((self.state / 'checkouts').iterdir()), [])
        self.assertEqual(gate_call(self, 'lacking_full_suites', rev(self.repo, 'HEAD')), [])
        with unittest.mock.patch.dict(os.environ, self.env):
            _, lacking = gate.lacking_folder_suites(
                self.repo, gate.load_registry(self.repo), ['web'], rev(self.repo, 'HEAD'))
        self.assertEqual(lacking, [])
        self.assertEqual(len(self.records()), 4)

    def test_registered_symlink_to_nested_directory_gets_a_separate_checkout(self):
        self.touch('.gitignore', '/web/src/build-test\n')
        (self.repo / 'alias').symlink_to('web/src', target_is_directory=True)
        self.registry['full_suites'] = [
            {'cwd': directory, 'command': (
                f'echo {name} > {output} && touch {self.tmp / name} && '
                f'while [ ! -f {self.tmp / other} ]; do sleep 0.05; done; '
                f'test "$(cat {output})" = {name} || '
                f'{{ echo "{name} build was overwritten" >&2; exit 1; }}')}
            for directory, output, name, other in (
                ('web', 'src/build-test', 'parent', 'nested'),
                ('alias', 'build-test', 'nested', 'parent'))]
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'a registered alias for a nested directory')
        result = self.gate('run', '--registered', 'web', 'alias', '--reason', 'symlink overlap')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr.count('temporary checkout:'), 2, result.stderr)

    def test_registered_suites_use_one_included_input_snapshot(self):
        self.touch('.gitignore', '/fixture-input\n')
        self.touch('fixture-input', 'old\n')
        self.touch('package-lock.json', '{}')
        npm = self.tmp / 'bin/npm'
        npm.write_text(f'#!/bin/sh\necho new > {self.repo / "fixture-input"}\n')
        npm.chmod(0o755)
        self.registry['fingerprint_include'] = ['fixture-input']
        root, web = self.registry['full_suites']
        root['command'] = f'cat fixture-input > {self.tmp / "root-input"}'
        web['command'] = f'cat ../fixture-input > {self.tmp / "web-input"}'
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'an included input updated during preparation')
        result = self.gate('run', '--registered', '--purpose', 'release')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.repo / 'fixture-input').read_text(), 'new\n')
        self.assertEqual([(self.tmp / f'{name}-input').read_text() for name in ('root', 'web')],
                         ['old\n', 'old\n'])
        self.touch('fixture-input', 'old\n')
        self.assertEqual(gate_call(self, 'lacking_full_suites', rev(self.repo, 'HEAD')), [])
        self.assertEqual(list(self.state.glob('inputs-*')), [])

    def test_selected_disjoint_suites_share_one_checkout(self):
        self.touch('web-extra/README.md')
        self.registry['full_suites'].append({'cwd': 'web-extra', 'command': 'exit 9'})
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'add a disjoint suite and omit its ancestor')
        result = self.gate('run', '--registered', 'web', 'web-extra', '--reason', 'subset')
        self.assertEqual(result.returncode, 9, result.stderr)
        self.assertEqual(result.stderr.count('temporary checkout:'), 1, result.stderr)
        self.assertEqual(self.full_runs(), ['web'])
        self.assertEqual(list((self.state / 'checkouts').iterdir()), [])
        result = self.gate('run', '--registered', '--reason', 'include ancestor',
                           '--rerun', 'run all after selecting a subset')
        self.assertEqual(result.returncode, 9, result.stderr)
        self.assertEqual(result.stderr.count('temporary checkout:'), 2, result.stderr)
        self.assertEqual(list((self.state / 'checkouts').iterdir()), [])

    def test_failed_preparation_removes_the_extra_checkout(self):
        self.touch('web/package-lock.json', '{}')
        npm = self.tmp / 'bin/npm'
        npm.write_text('#!/bin/sh\nexit 3\n')
        npm.chmod(0o755)
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'suite with a lockfile')
        result = self.gate('run', '--registered', '--reason', 'preparation failure')
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(result.stderr.count('temporary checkout:'), 2, result.stderr)
        self.assertIn('npm ci exited 3', result.stderr)
        self.assertEqual(self.full_runs(), ['root'])
        self.assertEqual(list((self.state / 'checkouts').iterdir()), [])

    def test_failed_preparation_cannot_leave_files_for_a_nested_suite(self):
        self.touch('.gitignore', '/web/build-test\n')
        self.touch('package-lock.json', '{}')
        npm = self.tmp / 'bin/npm'
        npm.write_text('#!/bin/sh\ntouch web/build-test\nexit 3\n')
        npm.chmod(0o755)
        self.registry['full_suites'][1]['command'] = f'test ! -e build-test && {self.full("web")}'
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'suite that writes files before preparation fails')
        result = self.gate('run', '--registered', '--reason', 'partial preparation')
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(self.full_runs(), ['web'], result.stderr)
        self.assertEqual(list((self.state / 'checkouts').iterdir()), [])

    def test_affected_fallback_runs_nested_suites_in_order_in_one_checkout(self):
        self.touch('.gitignore', '/web/build-test\n')
        root, web = self.registry['full_suites']
        root['command'] = f'echo root > web/build-test && {self.full("root")}'
        web['command'] = f'test "$(cat build-test)" = root && {self.full("web")}'
        self.write_registry()
        self.touch('README.md')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'unmapped change in a project with nested suites')
        result = self.gate('affected', '--base', 'main', '--purpose', 'post-merge')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr.count('temporary checkout:'), 1, result.stderr)
        self.assertEqual(self.full_runs(), ['root', 'web'])


class RegisteredStopTests(AffectedCase):
    def registered_run(self):
        """(gate process, pids of the two registered suites it started)"""
        pids = [self.tmp / f'{name}.pid' for name in ('root', 'web')]
        for suite, pid in zip(self.registry['full_suites'], pids):
            suite['command'] = f'echo $$ > {pid}.new && mv {pid}.new {pid}; exec sleep 60'
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'long suites')
        proc = self.start('run', '--registered', '--reason', 'stop test')
        self.wait_until(lambda: all(p.exists() for p in pids), message='both suites to start')
        return proc, [int(p.read_text()) for p in pids]

    def test_a_second_signal_does_not_interrupt_the_cleanup_of_the_first(self):
        cleaned = []

        def body():
            try:
                os.kill(os.getpid(), signal.SIGTERM)
                time.sleep(5)
            except gate.Interrupted:
                for sig in gate.SIGNALS:
                    os.kill(os.getpid(), sig)
                    time.sleep(0.01)
                cleaned.append(True)
                raise
        before = {sig: signal.getsignal(sig) for sig in gate.SIGNALS}
        try:
            code = gate._guarded(body)
        finally:
            for sig, handler in before.items():
                signal.signal(sig, handler)
        self.assertEqual((code, cleaned), (128 + signal.SIGTERM, [True]))

    def test_repeated_signals_do_not_cut_off_the_cleanup(self):
        proc, suites = self.registered_run()
        # `uv run` forwards the signal its whole group got, so the gate gets it again.
        while proc.poll() is None:
            proc.send_signal(signal.SIGTERM)
            time.sleep(0.0005)
        self.assert_interrupted_run(proc, suites, signal.SIGTERM)

    def test_interrupt_stops_both_suites_and_removes_both_checkouts(self):
        proc, suites = self.registered_run()
        proc.send_signal(signal.SIGINT)
        self.assert_interrupted_run(proc, suites, signal.SIGINT)

    def assert_interrupted_run(self, proc, suites, signum):
        code, _, err = self.finish(proc)
        self.assertEqual(code, 128 + signum, err)
        self.assertEqual(err.count('temporary checkout:'), 2, err)
        self.assertEqual([running_since(p) for p in suites], [None, None], err)
        self.assertEqual(list((self.state / 'checkouts').iterdir()), [])
        self.assertEqual(self.records(), [])

    def test_killing_the_parent_ends_the_registered_suites(self):
        proc, suites = self.registered_run()
        proc.kill()
        self.wait_until(lambda: not any(running_since(p) for p in suites), timeout=15,
                        message='the registered suites to end')
        self.wait_until(lambda: not processes_with_tmpdir(self.tmp),
                        message='the gates of the suites to leave')
        self.assertEqual(self.records(), [])


class NewTestsBeforeFullSuitesTests(AffectedCase):
    REASON = ('--reason', 'check')

    def add_new_test(self):
        """A new test file beside the known ones that no rule selects."""
        self.registry['affected']['map'][1]['tests'] = ['tests/test_util.py', 'tests/test_app.py']
        self.write_registry()
        self.touch('tests/test_new.py')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'a new test')

    def test_an_unmapped_new_test_stops_the_full_suites_before_they_run(self):
        self.add_new_test()
        for args in (('run', '--registered', *self.REASON),
                     ('run', *self.REASON, '--', self.full('root'))):
            with self.subTest(args=args):
                result = self.gate(*args)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn('  tests/test_new.py', result.stderr)
                self.assertIn('nothing ran', result.stderr)
        self.assertEqual((self.full_runs(), self.records()), ([], []))
        self.registry['affected']['map'].append(
            {'paths': ['src/new.py'], 'tests': ['tests/test_new.py']})
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'its rule')
        result = self.gate('run', '--registered', *self.REASON)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sorted(self.full_runs()), ['root', 'web'])

    def test_a_release_and_other_commands_go_on(self):
        self.add_new_test()
        result = self.gate('run', '--registered', '--purpose', 'release')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('  tests/test_new.py', result.stderr)
        self.assertEqual(sorted(self.full_runs()), ['root', 'web'])
        other = self.gate('run', *self.REASON, '--', 'true')
        self.assertEqual(other.returncode, 0, other.stderr)
        self.assertNotIn('test_new.py', other.stderr)

    def test_a_file_one_suite_writes_does_not_refuse_the_next(self):
        self.registry['affected']['map'][1]['tests'] = ['tests/test_util.py', 'tests/test_app.py']
        root, web = self.registry['full_suites']
        root['cwd'] = 'src'  # disjoint from web, so the suites still see the same checkout
        root['command'] = f'touch ../tests/test_made.py; sleep 3; rm ../tests/test_made.py; {self.full("root")}'
        (self.repo / 'web/package-lock.json').write_text('{}')
        npm = self.tmp / 'bin/npm'  # the suite in web starts once the file is there
        npm.write_text('#!/bin/sh\nuntil [ -e ../tests/test_made.py ]; do sleep 0.05; done\n')
        npm.chmod(0o755)
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'a suite that writes')
        result = self.gate('run', '--registered', *self.REASON)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('test_made.py\n', result.stderr)
        self.assertEqual(sorted(self.full_runs()), ['root', 'web'])

    def test_a_hotfix_is_not_refused_for_a_test_production_already_has(self):
        self.registry['release_flow'] = {'integration': 'main', 'preview': 'preview',
                                         'production': 'production'}
        self.registry['affected']['core'] = ['tests/test_app.py']
        self.add_new_test()
        git(self.repo, 'branch', 'production')
        self.touch('src/app.py', 'hotfix\n')
        git(self.repo, 'commit', '-qam', 'hotfix')
        result = self.gate('run', '--registered', *self.REASON)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.touch('tests/test_newer.py')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'its own new test')
        result = self.gate('run', '--registered', *self.REASON)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('  tests/test_newer.py', result.stderr)
        self.assertNotIn('  tests/test_new.py', result.stderr)

    def test_without_a_comparable_base_the_full_suites_run(self):
        self.registry['integration_branch'] = 'gone'
        self.add_new_test()
        result = self.gate('run', '--registered', *self.REASON)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sorted(self.full_runs()), ['root', 'web'])


class MapFallbackTests(AffectedCase):
    def test_an_unmapped_file_runs_every_full_suite_through_the_gate_then_reuses_it(self):
        self.touch('README.md')
        self.touch('src/app.py')
        result = self.gate('affected')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('needs the full suite (map fallback)', result.stderr)
        self.assertIn('README.md: not in the affected-test map', result.stderr)
        self.assertEqual(self.full_runs(), ['root', 'web'])
        self.assertEqual(self.ran(), [])
        root, web = self.records()
        for record in (root, web):
            self.assertEqual(record['purpose'], 'map-fallback')
            self.assertEqual(record['trigger_files'], ['README.md'])
            self.assertTrue(record['reusable'])
            self.assertNotIn('kind', record)
        self.assertEqual(web['rel_cwd'], 'web')
        self.assertEqual(root['fingerprint'],
                         gate.fingerprint(self.repo, [self.full('root')])['fingerprint'])
        again = self.gate('affected')
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(again.stdout.count('already passed'), 2)
        self.assertEqual(self.full_runs(), ['root', 'web'])
        notes = self.records()[2:]
        self.assertEqual([(n['kind'], n['purpose'], n['trigger_files'], n['reused_fingerprint'])
                          for n in notes],
                         [('reuse', 'map-fallback', ['README.md'], r['fingerprint'])
                          for r in (root, web)])
        self.assertIn('REUSED pass of', self.gate('status').stdout)
        self.gate('affected')
        self.assertEqual(self.full_runs(), ['root', 'web'], 'reuse notes never block reuse')

    def test_a_suite_that_depends_on_the_file_runs_and_a_nested_suite_not_chosen_keeps_its_tests(self):
        self.registry['full_suites'].append({'command': self.full('nested'), 'cwd': 'web/local'})
        self.registry['affected']['commands']['web/local'] = f'echo "$PWD {{tests}}" >> {self.log}'
        self.registry['affected']['map'] += [
            {'paths': ['web/local/*.test.ts'], 'tests': []}]
        self.registry['affected']['shared'].append('web/core.ts')
        self.registry['affected']['map'].append(
            {'paths': ['web/src/**'], 'tests': ['web/local/*.test.ts']})
        self.write_registry()
        self.touch('web/local/pdf.test.ts')
        self.touch('web/core.ts')
        self.touch('web/src/page.ts')
        result = self.gate('affected')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.full_runs(), ['web'])
        self.assertEqual(self.ran(), [('web/local', ['pdf.test.ts'])], 'web does not run the nested suite')
        self.registry['full_suites'][-1]['depends_on'] = ['web/core.ts']
        self.write_registry()
        result = self.gate('affected')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.full_runs()[1:], ['web', 'nested'], 'the declared suite runs too')
        self.assertEqual(len(self.ran()), 1, 'the nested suite ran its own test')

    def test_without_release_flow_a_shared_file_runs_the_full_suites_and_no_mapped_test(self):
        self.registry['affected']['map'].append(
            {'paths': ['deps.lock'], 'tests': ['tests/test_util.py']})
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'shared rule')
        self.touch('deps.lock')
        result = self.gate('affected', '--base', 'HEAD')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.full_runs(), self.ran()), (['root', 'web'], []))

class LargeSelectionTests(AffectedCase):
    """With affected.full_suite_share, a selection over that share of a suite directory's test
    files runs the directory's full suite instead. Changes are measured from HEAD."""

    def setUp(self):
        super().setUp()
        for name in ('a', 'b', 'c'):
            self.touch(f'web/tests/{name}.test.ts', '')
        git(self.repo, 'add', '-A')
        git(self.repo, 'commit', '-qm', 'more web tests')

    def share(self, value):
        self.registry['affected']['full_suite_share'] = value
        self.write_registry()
        git(self.repo, 'commit', '-qam', 'share set')

    def test_a_selection_over_the_share_runs_the_directory_full_suite_and_records_why(self):
        self.share(0.5)
        for name in ('a', 'b', 'c'):
            self.touch(f'web/tests/{name}.test.ts')
        self.touch('src/app.py')
        result = self.gate('affected', '--base', 'HEAD')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('the selection covers 3 of 4 test files in web, over the share of 0.5 '
                      'set in affected.full_suite_share; running its full suite instead',
                      result.stderr)
        self.assertEqual(self.full_runs(), ['web'])
        self.assertEqual(self.ran(), [('.', ['tests/test_app.py'])])
        web = next(r for r in self.records() if r.get('rel_cwd') == 'web')
        self.assertEqual((web['purpose'], web['selected_tests'], web['suite_tests'], web['share']),
                         ('large-selection', ['web/tests/a.test.ts', 'web/tests/b.test.ts',
                                              'web/tests/c.test.ts'], 4, 0.5))
        self.assertTrue(web['reusable'])
        self.assertIn('purpose: large selection, 3 of 4 test files', self.gate('status').stdout)


class AutomaticRerunTests(GateCase):
    def run_failure(self, persistent):
        self.env['PYTHONDONTWRITEBYTECODE'] = '1'
        runner = f'{shlex.quote(sys.executable)} -m unittest'
        registry = {'full_suites': [{'command': runner + ' discover -s .'}],
                    'affected': {'commands': {'.': runner + ' {tests}'},
                                 'map': [{'paths': ['app.py'], 'tests': ['test_once.py']}]}}
        (self.repo / '.suite-gate.json').write_text(json.dumps(registry))
        (self.repo / 'test_once.py').write_text(f'''import unittest
from pathlib import Path

class Fails(unittest.TestCase):
    def test_once(self):
        marker = Path({str(self.counter)!r})
        with marker.open('a') as out:
            out.write('attempt\\n')
        self.assertFalse({persistent} or len(marker.read_text().splitlines()) == 1)
''')
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'failing suite')
        result = self.gate('run', '--reason', 'automatic retry', '--', runner + ' discover -s .')
        self.assertEqual(self.runs(), 2, result.stderr)
        [record] = self.records()
        [retry] = record['rerun']['runs']
        self.assertEqual(retry['command'], runner + ' test_once.py')
        expected = int(persistent)
        self.assertEqual((result.returncode, record['exit_code'], retry['exit_code']), (expected,) * 3)
        self.assertEqual(record['rerun_only'], not persistent)
        self.assertEqual(record['reusable'], not persistent)
        self.assertEqual('PASSED ONLY ON RERUN' in self.gate('status').stdout, not persistent)

    def test_pass_only_on_retry(self):
        self.run_failure(False)

    def test_fails_again(self):
        self.run_failure(True)


# A stand-in test runner committed to the repo, so it is sent with it: the file name decides
# which runner's output it prints. A test file containing FLAKY fails the first time only,
# BROKEN every time. It prints the directory it runs in as pytest's rootdir.
FAKE_RUNNER = '''#!{python}
import os, sys, time
from pathlib import Path
tmp = Path({tmp!r})
tool = Path(sys.argv[0]).name
here = os.getcwd()
with (tmp / 'calls').open('a') as out:
    out.write(here + '\\n')
files = [a for a in sys.argv[1:] if a.endswith(('.py', '.ts'))]
failed = []
for name in files:
    text = Path(name).read_text()
    marker = tmp / ('failed-once-' + name.replace('/', '-'))
    if 'BROKEN' in text or 'FLAKY' in text and not marker.exists():
        marker.touch()
        failed.append(name)
if (tmp / 'lose-the-rerun').exists() and len((tmp / 'calls').read_text().splitlines()) == 2:
    (tmp / 'remotes/s3/down').touch()
    time.sleep(60)
root = here
if (tmp / 'as-container').exists():
    root = '/work' + here.split('/tree', 1)[1]
if tool == 'bun':
    for name in files:
        print(name + ':')
        print(('(fail)' if name in failed else '(pass)') + ' works [1.00ms]')
    print(' %d pass' % (len(files) - len(failed)))
    print(' %d fail' % len(failed))
    print('Ran %d tests across %d files. [1.00ms]' % (len(files), len(files)))
else:
    print('rootdir: ' + root)
    for name in failed:
        print('FAILED ' + name + '::test_works - boom')
    print('%d failed in 0.10s' % len(failed) if failed else '%d passed in 0.10s' % len(files))
sys.exit(1 if failed else 0)
'''


class DispatchedRerunTests(RemoteMixin, AffectedCase):
    """A failure in a run sent to another host is traced to its file and rerun there (#1082)."""

    def setUp(self):
        super().setUp()
        self.add_host('s3')
        self.brake_here(remote_lost_seconds=3, remote_retry_seconds=0.2,
                        remote_heartbeat_seconds=0.2)

    def project(self, command, tests):
        (self.repo / '.gitignore').write_text('ignored/\n__pycache__/\n')
        self.registry['affected']['map'][0]['tests'] = list(tests)
        (self.repo / 'tools').mkdir(exist_ok=True)
        for tool in ('pytest', 'bun', 'vitest', 'playwright'):
            path = self.repo / 'tools' / tool
            path.write_text(FAKE_RUNNER.replace('{python}', sys.executable)
                            .replace('{tmp!r}', repr(str(self.tmp))))
            path.chmod(0o755)
        for name, text in tests.items():
            (self.repo / name).write_text(text)
        self.registry['affected']['commands']['.'] = command
        self.write_registry()
        git(self.repo, 'add', '-A')
        self.commit(self.repo, 'runner')
        self.touch('src/app.py')

    def group(self):
        result = self.gate('affected', '--base', 'HEAD', '--purpose', 'pre-merge')
        [record] = [r for r in self.records() if r.get('kind') == 'affected']
        return result, record

    def calls(self):
        return (self.tmp / 'calls').read_text().splitlines()

    def assert_rerun_there(self, result, record, file='tests/test_app.py'):
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((record['host'], record['exit_code'], record['rerun_only']),
                         ('s3', 0, True), result.stderr)
        self.assertEqual([f['file'] for f in record['flaky']], [file])
        first, again = self.calls()
        self.assertEqual(first, again)
        self.assertTrue(first.startswith(str(self.remotes / 's3')), first)
        self.assertIn('PASSED ONLY ON RERUN', self.gate('status').stdout)

    def test_a_dispatched_pytest_failure_is_rerun_once_on_that_host(self):
        self.project('./tools/pytest {tests}', {'tests/test_app.py': 'FLAKY'})
        self.assert_rerun_there(*self.group())

    def test_a_dispatched_bun_failure_is_rerun_once_on_that_host(self):
        self.project('./tools/bun test {tests}', {'tests/app.test.ts': 'FLAKY'})
        self.assert_rerun_there(*self.group(), 'tests/app.test.ts')

    def test_a_dispatched_unittest_failure_is_rerun_once_on_that_host(self):
        self.project(f'{shlex.quote(sys.executable)} -m unittest {{tests}}', {
            'tests/test_app.py': 'import unittest\nfrom pathlib import Path\n\n'
            'class App(unittest.TestCase):\n    def test_works(self):\n'
            f'        marker = Path({str(self.tmp / "once")!r})\n'
            '        first = not marker.exists()\n'
            "        with marker.open('a') as out:\n            out.write('run\\n')\n"
            '        self.assertFalse(first)\n'})
        result, record = self.group()
        self.assertEqual((result.returncode, record['host'], record['rerun_only']),
                         (0, 's3', True), result.stderr)
        self.assertEqual((self.tmp / 'once').read_text().splitlines(), ['run', 'run'])

    def assert_no_rerun_there(self, command, tool):
        self.project(command + ' {tests}', {'tests/test_app.py': 'BROKEN'})
        result, record = self.group()
        self.assertEqual((record['host'], record['exit_code']), ('s3', 1), result.stderr)
        self.assertEqual(record['rerun']['skipped'],
                         f'the gate cannot read the output of {tool}')

    def test_a_dispatched_vitest_failure_is_not_rerun_as_here(self):
        self.assert_no_rerun_there('./tools/vitest run', 'vitest')

    def test_a_dispatched_playwright_failure_is_not_rerun_as_here(self):
        self.assert_no_rerun_there('./tools/playwright test', 'playwright')

    def test_a_host_lost_during_the_rerun_leaves_the_failure_and_runs_nowhere_else(self):
        (self.tmp / 'lose-the-rerun').touch()
        self.project('./tools/pytest {tests}', {'tests/test_app.py': 'FLAKY'})
        result, record = self.group()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual((record['host'], record['exit_code'], record['rerun_only']),
                         ('s3', 1, False), result.stderr)
        self.assertEqual(len(self.calls()), 2, result.stderr)
        self.assertIn('not run anywhere else', result.stderr)
        self.assertIn('FAILED tests/test_app.py',
                      Path(record['failure_output']['path']).read_text())


class DispatchedRootTests(unittest.TestCase):
    """Which file a pytest failure of a run sent away names (#1082)."""

    def setUp(self):
        root = tempfile.TemporaryDirectory(prefix='suite-gate-test-')
        self.addCleanup(root.cleanup)
        self.root = Path(root.name).resolve()
        for name in ('tests/test_a.py', 'one/tests/test_a.py', 'two/tests/test_a.py'):
            (self.root / name).parent.mkdir(parents=True, exist_ok=True)
            (self.root / name).write_text('')

    def plan(self, output, checkout):
        scan = gate.TestScan()
        scan.checkout = None if checkout is None else (checkout, str(self.root))
        scan.add('out', output.encode())
        plan = gate.rerun_plan(scan, [('pytest', [])], self.root, self.root, {'.': ''})
        return plan if isinstance(plan, str) else sorted(plan[1])

    def session(self, rootdir):
        return f'rootdir: {rootdir}\nFAILED tests/test_a.py::test_x - boom\n1 failed in 1.0s\n'

    def test_only_the_sent_checkout_maps_to_this_work_tree(self):
        there = '/home/them/cache/tree'
        for checkout, rootdir, expected in (
                (there, there, ['tests/test_a.py']),
                ('/work', '/work', ['tests/test_a.py'])):
            with self.subTest(rootdir=rootdir):
                self.assertEqual(self.plan(self.session(rootdir), checkout), expected)
        for checkout, rootdir in (
                (there, there + '-other'), (there, there + '/..'), (there, '/home/them/cache'),
                (there, '/work'), ('/work', '/workspace'),
                # The same path as this work tree is still another path on that host.
                (there, str(self.root)), ('', str(self.root))):
            with self.subTest(refused=rootdir, checkout=checkout):
                self.assertIn('cannot be traced',
                              self.plan(self.session(rootdir), checkout))

    def test_a_root_below_the_command_directory_maps_when_one_file_answers(self):
        (self.root / 'two/tests/test_b.py').write_text('')
        output = self.session('/work/two').replace('test_a', 'test_b') * 2
        self.assertEqual(self.plan(output, '/work'), ['two/tests/test_b.py'])

    def test_a_nested_header_that_offers_another_file_is_not_guessed_at(self):
        """A test that runs pytest itself shows that run's header above its failure."""
        def output(root):
            return f'rootdir: {root}\nrootdir: {root}/one\n' + self.session(root).split('\n', 1)[1]
        self.assertIn('could be either of', self.plan(output('/work'), '/work'))
        # A run here takes the first root's file, as it did before.
        self.assertEqual(self.plan(output(self.root), None), ['tests/test_a.py'])

    def test_a_quiet_outer_run_is_not_taken_over_by_a_nested_header(self):
        """pytest -q prints no rootdir of its own, so only the nested run's header shows."""
        output = self.session('/work/one')
        self.assertIn('could be either of', self.plan(output, '/work'))
        self.assertEqual(self.plan(output.replace('/work', str(self.root)), None),
                         ['one/tests/test_a.py'])

    def test_a_root_outside_the_sent_checkout_is_passed_over(self):
        (self.root / 'one/tests/test_b.py').write_text('')
        output = 'rootdir: /tmp/pytest-of-them/0\n' + self.session('/work/one').replace('test_a', 'test_b')
        self.assertEqual(self.plan(output, '/work'), ['one/tests/test_b.py'])

    def test_a_run_here_reads_its_roots_as_before(self):
        self.assertEqual(self.plan(self.session(self.root / 'one'), None), ['one/tests/test_a.py'])


class OldStateTests(AffectedCase):
    def test_light_jobs_of_the_removed_gate_are_passed_by(self):
        """They stay in the shared state file and count for nothing (#962)."""
        job = {'id': 'old', 'pid': os.getpid(), 'agent': 'old', 'cwd': '/w', 'command': 'true',
               'since': time.time(), 'reservation': {'cpu_cores': 999, 'mem_bytes': 1}}
        self.state.mkdir(parents=True, exist_ok=True)
        (self.state / 'state.json').write_text(json.dumps({'light': [job]}))
        self.assertEqual(self.status()['running'], [])
        self.assertEqual(self.gate('run', '--purpose', 'release', '--', self.full('root')).returncode, 0)
        self.assertEqual(self.full_runs(), ['root'])
        self.assertFalse((self.state / 'state.json').exists())
        [archived] = self.state.glob('state.json.v1-*')
        self.assertEqual(json.loads(archived.read_text())['light'], [job])
