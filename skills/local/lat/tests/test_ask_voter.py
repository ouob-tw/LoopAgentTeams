"""A vote leaves no process behind, however it ends. The voters are fake programs, really started."""
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
sys.path.insert(0, str(SCRIPTS))
import lat_ask_votes as votes
from lat_ask_voter import guarded

TOOLS = ('codex', 'claude', 'agy')
# Like the codex command: a wrapper whose child does the work. The second child leaves the wrapper's
# process group and session, as the tool servers Codex starts do. Both keep the wrapper's output open.
WRAPPER = '''#!/bin/sh
pids="$FAKE_PIDS/${0##*/}"
sleep 60 &
echo $! >> "$pids"
setsid sh -c 'echo $$ >> "$1"; exec sleep 60' sh "$pids" &
until [ "$(wc -l < "$pids")" -ge 2 ]; do sleep 0.02; done
touch "$pids.ready"
case "$FAKE_END" in
  reply) echo '{"vote": "A", "must_ask": "none", "reason": "fits"}'; exit 0;;
  fail) exit 3;;
esac
wait
'''
CONSULT = '''
import sys
sys.path.insert(0, sys.argv[1])
import lat_ask_votes as votes
votes.plan = lambda tool, unattended: ('test-model', 'medium')
votes.consult(dict(card='## Pick', direct_ticket=False), ['A', 'B'], False, [])
'''


def alive(pid):
    try:
        return Path(f'/proc/{pid}/stat').read_text().rpartition(')')[2].split()[0] != 'Z'
    except OSError:
        return False


def until(check, seconds=10):
    end = time.monotonic() + seconds
    while not check() and time.monotonic() < end:
        time.sleep(0.02)
    return check()


@unittest.skipUnless(sys.platform == 'linux', 'reads /proc')
class VotersEnd(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.pids = Path(home.name, 'pids')
        self.pids.mkdir()
        programs = Path(home.name, 'bin')
        programs.mkdir()
        for tool in TOOLS:
            (programs / tool).write_text(WRAPPER)
            (programs / tool).chmod(0o755)
        env = patch.dict(os.environ, FAKE_PIDS=str(self.pids), PATH=f'{programs}:/usr/bin:/bin',
                         XDG_CONFIG_HOME=home.name)
        env.start()
        self.addCleanup(env.stop)
        self.addCleanup(self.end_started)
        self.lifeline, write_end = os.pipe()
        self.addCleanup(os.close, self.lifeline)
        self.addCleanup(os.close, write_end)

    def started(self):
        return [int(pid) for tool in TOOLS if (self.pids / tool).exists()
                for pid in (self.pids / tool).read_text().split()]

    def end_started(self):
        for pid in filter(alive, self.started()):
            os.kill(pid, signal.SIGKILL)

    def vote(self, tools, end, seconds):
        for tool in tools:
            (self.pids / tool).unlink(missing_ok=True)
        with (patch.dict(os.environ, FAKE_END=end), patch.object(votes, 'VOTE_SECONDS', seconds),
              ThreadPoolExecutor() as pool):
            results = list(pool.map(lambda tool: votes.vote(
                tool, 'test-model', 'medium', 'Pick', ['A', 'B'], [], False, self.lifeline), tools))
        self.assertEqual(len(self.started()), 2 * len(tools))
        self.assertEqual([pid for pid in self.started() if alive(pid)], [])
        return results

    def test_a_vote_that_times_out_ends_all_its_processes(self):
        self.assertEqual(self.vote(TOOLS, 'hang', 8), [(None, 'TimeoutExpired', 'invalid')] * 3)

    def test_a_vote_that_ends_leaves_no_child_and_does_not_wait_for_one(self):
        for end, expected in (('reply', ('A', 'fits', 'none')), ('fail', (None, 'CalledProcessError', 'invalid'))):
            with self.subTest(end=end):
                before = time.monotonic()
                self.assertEqual(self.vote(['codex'], end, 40), [expected])
                self.assertLess(time.monotonic() - before, 30)

    def guard(self, end, **options):
        return subprocess.Popen(guarded(['codex'], 40, self.lifeline), env=dict(os.environ, FAKE_END=end),
                                pass_fds=[self.lifeline], stdout=subprocess.DEVNULL, start_new_session=True, **options)

    def test_a_caller_that_ignores_sigchld_does_not_break_the_guard(self):
        guard = self.guard('fail', preexec_fn=lambda: signal.signal(signal.SIGCHLD, signal.SIG_IGN))
        self.assertEqual(guard.wait(30), 3)
        self.assertEqual([len(self.started()), *filter(alive, self.started())], [2])

    def test_a_guard_told_to_stop_still_ends_everything(self):
        guard = self.guard('hang')
        self.assertTrue(until((self.pids / 'codex.ready').exists))
        # Again and again, so that some arrive while it is ending the processes.
        while guard.poll() is None:
            guard.terminate()
            time.sleep(0.001)
        self.assertEqual([len(self.started()), *filter(alive, self.started())], [2])

    def test_a_missing_program_is_a_failed_vote(self):
        with patch.dict(os.environ, PATH='/nonexistent'):
            result = votes.vote('codex', 'test-model', 'medium', 'Pick', ['A'], [], False, self.lifeline)
        self.assertEqual(result, (None, 'FileNotFoundError', 'invalid'))

    def test_an_interrupted_vote_ends_its_own_processes_only(self):
        (self.pids / 'other').mkdir()
        other = subprocess.Popen(['codex'], start_new_session=True, stdout=subprocess.DEVNULL,
                                 env=dict(os.environ, FAKE_PIDS=str(self.pids / 'other'), FAKE_END='hang'))
        others = self.pids / 'other/codex'
        self.assertTrue(until((self.pids / 'other/codex.ready').exists))
        strangers = [other.pid, *map(int, others.read_text().split())]

        def end_strangers():
            for pid in filter(alive, strangers):
                os.kill(pid, signal.SIGKILL)
            other.wait()
        self.addCleanup(end_strangers)
        # SIGKILL: how a client ends a command that ran too long.
        for number in (signal.SIGINT, signal.SIGTERM, signal.SIGKILL):
            with self.subTest(signal=number.name):
                for tool in TOOLS:
                    (self.pids / tool).unlink(missing_ok=True)
                    (self.pids / f'{tool}.ready').unlink(missing_ok=True)
                asking = subprocess.Popen([sys.executable, '-c', CONSULT, str(SCRIPTS)], start_new_session=True,
                                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                          env=dict(os.environ, FAKE_END='hang'))
                try:
                    self.assertTrue(until(lambda: all((self.pids / f'{tool}.ready').exists() for tool in TOOLS)))
                    os.killpg(asking.pid, number)
                    asking.wait(10)
                    self.assertTrue(until(lambda: not any(map(alive, self.started())), 5))
                finally:
                    asking.kill()
                    asking.wait()
                    self.end_started()
                self.assertEqual(len(self.started()), 6)
                self.assertTrue(all(map(alive, strangers)))


class AdvisorSwitch(unittest.TestCase):
    def test_codex_off_is_recorded_at_once_without_a_call(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        (Path(home.name) / 'lat').mkdir()
        (Path(home.name) / 'lat/codex-use.json').write_text('{"worker": true, "advisor": false}')
        asked = []

        def ballot(tool, *_):
            asked.append(tool)
            return 'A', 'fits', 'none'

        def model(tool, unattended):
            self.assertNotEqual(tool, 'codex')
            return 'test-model', 'medium'

        with (patch.dict(os.environ, XDG_CONFIG_HOME=home.name), patch.object(votes, 'vote', ballot),
              patch.object(votes, 'plan', model)):
            choice, _, history = votes.consult(dict(card='## Pick', direct_ticket=False), ['A', 'B'], False, [])
        self.assertEqual((choice, sorted(asked)), ('A', ['agy', 'claude']))
        self.assertIn('- 0 codex off failed must_ask=disabled — ', history)


if __name__ == '__main__':
    unittest.main()
