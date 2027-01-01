"""A vote leaves no process behind, however it ends. The voters are fake programs, really started."""
from concurrent.futures import ThreadPoolExecutor
import contextlib
import io
import json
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
IDENTITY_VOTER = '''#!/bin/sh
for name in $FAKE_IDENTITY_NAMES; do
    if printenv "$name" >/dev/null; then exit 41; fi
done
[ "$HCOM_DIR" = "$FAKE_PIDS/hcom" ] && [ "$GEMINI_CLI_HOME" = "$FAKE_PIDS/agy" ] || exit 42
[ "$CODEX_HOME" = "$FAKE_PIDS/codex-home" ] && [ "$CLAUDE_CONFIG_DIR" = "$FAKE_PIDS/claude" ] || exit 43
case "$*" in *"--model test-model"*) ;; *) exit 44;; esac
case "${0##*/}" in
    agy)
        case "$*" in
            *"Previous opinions:"*) vote=A;;
            *)
                if [ ! -f "$FAKE_PIDS/agy-first" ]; then touch "$FAKE_PIDS/agy-first"; exit 3; fi
                vote=C;;
        esac;;
    claude) vote=B;;
    codex) vote=A;;
esac
printf '{"vote":"%s","reason":"fits","must_ask":"none"}\\n' "$vote"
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
        self.programs = programs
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

    def test_votes_retries_and_debate_do_not_inherit_the_controllers_hcom_identity(self):
        identity = dict.fromkeys((
            'HCOM_PROCESS_ID', 'HCOM_INSTANCE_NAME', 'HCOM_TOOL', 'HCOM_TAG',
            'HCOM_LAUNCHED', 'HCOM_LAUNCHED_BY', 'HCOM_LAUNCHED_PRESET', 'HCOM_LAUNCH_BATCH_ID',
            'HCOM_LAUNCH_EVENT_ID', 'HCOM_LAUNCH_START_EVENT_ID', 'HCOM_PTY_MODE', 'HCOM_BACKGROUND',
            'HCOM_CLAUDE_ACTOR', 'HCOM_CLAUDE_ACTOR_SESSION',
        ), 'fake-controller')
        for tool in TOOLS:
            (self.programs / tool).write_text(IDENTITY_VOTER)
        with (patch.dict(os.environ, identity, FAKE_IDENTITY_NAMES=' '.join(identity),
                         HCOM_DIR=str(self.pids / 'hcom'), GEMINI_CLI_HOME=str(self.pids / 'agy'),
                         CODEX_HOME=str(self.pids / 'codex-home'), CLAUDE_CONFIG_DIR=str(self.pids / 'claude')),
              patch.object(votes, 'plan', return_value=('test-model', 'medium'))):
            choice, _, history = votes.consult(dict(card='## Pick', direct_ticket=False), ['A', 'B', 'C'],
                                               False, [])
            self.assertEqual(choice, 'A', history)
            self.assertIn('- 0 agy test-model failed must_ask=invalid — CalledProcessError', history)
            self.assertIn('- 0 agy test-model C must_ask=none — fits', history)
            self.assertIn('- 1 agy test-model A must_ask=none — fits', history)
            self.assertTrue(all(os.environ[name] == value for name, value in identity.items()))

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


class CodexStandIn(unittest.TestCase):
    """Who casts the third vote when Codex cannot. `lat-quota` is a fake on PATH; the advisors are fakes."""

    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        env = patch.dict(os.environ, HOME=home.name, XDG_CONFIG_HOME=home.name, PATH=f'{home.name}:/usr/bin:/bin')
        env.start()
        self.addCleanup(env.stop)
        self.codex = 'A'  # what Codex does: a vote, or an error class name

    def quota(self, *accounts, script=None, stale=False):
        """Each account is the percent left of its windows."""
        data = dict(stale=stale, codex=dict(accounts=[
            dict(windows=[dict(remainingPercent=left) for left in windows]) for windows in accounts]))
        fake = self.home / 'lat-quota'
        fake.write_text(script or f"#!/bin/sh\nprintf '%s' '{json.dumps(data)}'\n")
        fake.chmod(0o755)

    def consult(self, unattended=False, claude='A'):
        self.asked = []

        def ballot(tool, model, effort, prompt, *_):
            self.asked.append((tool, model))
            if tool == 'codex' and self.codex != 'A':
                return None, self.codex, 'invalid'
            return claude if model == 'claude-attended' else 'A', 'fits', 'none'

        def plan(tool, unattended):
            return (('claude-unattended' if unattended else 'claude-attended') if tool == 'claude'
                    else f'{tool}-model'), 'medium'

        with patch.object(votes, 'vote', ballot), patch.object(votes, 'plan', plan):
            return votes.consult(dict(card='## Pick', direct_ticket=False), ['A', 'B'], unattended, [])

    def calls(self, tool):
        return [model for name, model in self.asked if name == tool]

    def test_without_codex_quota_the_other_claude_model_votes_at_once(self):
        self.quota([100, 0], [0, 80])
        for unattended, own, other in ((False, 'claude-attended', 'claude-unattended'),
                                       (True, 'claude-unattended', 'claude-attended')):
            with self.subTest(unattended=unattended):
                choice, last, history = self.consult(unattended)
                self.assertEqual(sorted(self.calls('claude')), sorted([own, other]))
                self.assertEqual(self.calls('codex'), [])
                self.assertEqual((choice, [vote for _, _, vote, _ in last]), ('A', ['A', 'A', 'A']))
                self.assertIn(f'- 0 補位 {other} A must_ask=none — Codex 沒有可用額度：fits', history)

    def test_the_stand_in_vote_counts_like_the_others(self):
        self.quota([0])
        self.assertEqual(self.consult(claude='B')[0], 'A')

    def test_codex_votes_while_any_account_has_quota(self):
        self.quota([0, 50], [3, 3])
        choice, last, history = self.consult()
        self.assertEqual((choice, self.calls('codex'), self.calls('claude')), ('A', ['codex-model'], ['claude-attended']))
        self.assertIn('- 0 codex codex-model A must_ask=none — fits', history)
        self.assertNotIn('補位', history)

    def test_a_quota_that_cannot_be_read_still_calls_codex(self):
        for name, script, stale in (('missing', None, None), ('fails', '#!/bin/sh\nexit 1\n', False),
                                    ('unreadable', '#!/bin/sh\necho no\n', False),
                                    ('odd', '#!/bin/sh\necho "[]"\n', False), ('stale', None, True)):
            with self.subTest(name):
                (self.home / 'lat-quota').unlink(missing_ok=True)
                if stale is not None:
                    self.quota([0], script=script, stale=stale)
                self.assertEqual((self.consult()[0], self.calls('codex')), ('A', ['codex-model']))
        with patch.object(subprocess, 'run', side_effect=subprocess.TimeoutExpired('lat-quota', 10)):
            self.assertEqual((self.consult()[0], self.calls('codex')), ('A', ['codex-model']))

    def test_one_codex_timeout_brings_in_the_stand_in(self):
        self.codex = 'TimeoutExpired'
        # A against the attended Claude's B leaves the stand-in and agy to make the majority.
        choice, last, history = self.consult(claude='B')
        self.assertEqual((choice, self.calls('codex')), ('A', ['codex-model']))
        self.assertIn('- 0 codex codex-model failed must_ask=invalid — TimeoutExpired', history)
        self.assertIn('- 0 補位 claude-unattended A must_ask=none — Codex 逾時：fits', history)

    def test_a_timed_out_retry_does_not_erase_a_declared_item(self):
        replies = iter([(None, 'ValueError', 'invalid-declared'), (None, 'TimeoutExpired', 'invalid')])

        def ballot(tool, *_):
            return next(replies) if tool == 'codex' else ('A', 'fits', 'none')

        with patch.object(votes, 'vote', ballot), patch.object(votes, 'plan', lambda *_: ('test-model', 'medium')):
            choice, _, history = votes.consult(dict(card='## Pick', direct_ticket=False), ['A', 'B'], False, [])
        self.assertEqual(choice, 'human')
        self.assertNotIn('補位', history)

    def test_a_later_round_does_not_wait_for_codex_again(self):
        self.codex = 'TimeoutExpired'
        replies = iter(['B', 'A'])

        def ballot(tool, model, *_):
            self.asked.append((tool, model))
            if tool == 'codex':
                return None, 'TimeoutExpired', 'invalid'
            if model == 'claude-attended':
                return 'human', 'ask', 'none'
            if model == 'claude-unattended':
                return next(replies), 'fits', 'none'
            return 'A', 'fits', 'none'

        self.asked = []
        with (patch.object(votes, 'vote', ballot),
              patch.object(votes, 'plan', lambda tool, unattended: (
                  ('claude-unattended' if unattended else 'claude-attended') if tool == 'claude'
                  else f'{tool}-model', 'medium'))):
            choice, _, history = votes.consult(dict(card='## Pick', direct_ticket=False), ['A', 'B'], False, [])
        self.assertEqual((choice, self.calls('codex')), ('A', ['codex-model']))
        self.assertIn('- 1 補位 claude-unattended A', history)

    def test_the_advisor_switch_off_also_brings_in_the_stand_in(self):
        (self.home / 'lat').mkdir()
        (self.home / 'lat/codex-use.json').write_text('{"worker": true, "advisor": false}')
        choice, _, history = self.consult()
        self.assertEqual((choice, self.calls('codex'), len(self.asked)), ('A', [], 3))
        self.assertIn('- 0 補位 claude-unattended A must_ask=none — 參謀的 Codex 開關已關閉：fits', history)

    def test_the_next_vote_and_its_stand_in_use_the_host_settings_and_repeat_their_notices(self):
        self.quota([0])
        settings = self.home / 'lat/models.toml'
        settings.parent.mkdir()
        state = patch.dict(os.environ, XDG_STATE_HOME=f'{self.home}/state')
        state.start()
        self.addCleanup(state.stop)

        def consult():
            asked, said = [], io.StringIO()

            def ballot(tool, model, effort, *_):
                asked.append((tool, model, effort))
                return 'A', 'fits', 'none'

            with (patch.object(votes, 'vote', ballot), patch.object(votes, 'TOLD', set()),
                  contextlib.redirect_stderr(said)):
                self.assertEqual(votes.consult(dict(card='## Pick', direct_ticket=False), ['A', 'B'], False, [])[0], 'A')
            return sorted(asked), said.getvalue()

        agy = ('agy', 'gemini-4-hydrogen-medium', '')
        self.assertEqual(consult(), ([agy, ('claude', 'claude-fable-5-2', 'medium'), ('claude', 'claude-opus-5-6', 'high')], ''))
        settings.write_text('[models]\nfable = "claude-fable-9"\n[routes]\nadvisor-claude = ["sonnet low"]\n'
                            '[uses]\nagy-advisor = "gemini-9-high"\n')
        new = [('agy', 'gemini-9-high', ''), ('claude', 'claude-fable-9', 'medium'), ('claude', 'claude-sonnet-5-6', 'low')]
        self.assertEqual(consult(), (new, ''))
        settings.write_text('[routes]\nadvisor-claude = ["fable low"]\n')  # the stand-in would be the same model
        asked, said = consult()
        self.assertEqual((asked, said.count('模型設定：')), (new, 1))
        self.assertIn('必須不同', said)


if __name__ == '__main__':
    unittest.main()
