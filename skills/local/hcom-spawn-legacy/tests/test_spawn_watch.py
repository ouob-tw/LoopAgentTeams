import contextlib
import importlib.util
import io
import json
import os
import pty
import shutil
import signal
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/spawn-watch.py'

CLAUDE_START = ['▝▜██████▀  Sonnet 5.5 with low effort · Claude Pro', '❯',
                '  ⏵⏵ bypass permissions on (shift+tab to cycle)      ○ low · /effort']
CLAUDE_LATER = ['● Listing 1 directory…', '❯', '  Sonnet 5.5 L · /tmp/probe',
                '  ⏵⏵ bypass permissions on (shift+tab to cycle)', '      ○ low · /effort']
CLAUDE_AUTO = ['▝▜██████▀  Opus 5.5 with low effort · Claude Pro', '❯',
               '  ⏵⏵ auto mode on (shift+tab to cycle)']
CODEX_SCREEN = ['› Ask Codex to do anything',
                '  GPT-6.1-Sol low · /tmp/probe  ⚠ 1 warning · f2 to view']
CAPACITY = '■ Selected model is at capacity. Please try a different model.'
CAPACITY_SCREEN = [CAPACITY, '', *CODEX_SCREEN]
RECOVERED_SCREEN = [CAPACITY, '› Continue', '• Picking up the task again.',
                    'Working (3s · esc to interrupt)', *CODEX_SCREEN]
API_ERROR = ('■ {"type":"error","status":400,"error":{"type":"invalid_request_error",'
             '"message":"The \'gpt-6.1-sol\' model is not supported when using Codex with a '
             'ChatGPT account.","code":"model_not_found"}}')
API_ERROR_SCREEN = [API_ERROR, '', *CODEX_SCREEN]
USAGE_LIMIT = ("■ You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), "
               'visit https://chatgpt.com/settings/usage to purchase more credits or try again '
               'at Oct 30th, 2026 12:03 AM.')
USAGE_LIMIT_SCREEN = [USAGE_LIMIT, '', *CODEX_SCREEN]
# Captured from a real Codex 0.164.0 agent started on a model its account does not support:
# rows wrap at 62 columns without indent.
UNSUPPORTED_MODEL_SCREEN = [
    '', '› Reply OK', '', '  When done, send your result back to @hubo via hcom.', '', '',
    '■ {"type":"error","status":400,"error":',
    '{"type":"invalid_request_error","message":"The \'gpt-6-fake\'',
    'model is not supported when using Codex with a ChatGPT',
    'account.","code":"model_not_found"}}', '', '', '› Ask Codex to do anything', '',
    '  gpt-6-fake low · /tmp · Context …  ⚠ 1 warning · f2 to view']
# A launch carrying its task (--hcom-prompt): the agent works at once, so the first screen read
# may already show the prompt and work, with Claude's opening banner scrolled away.
PROMPT = 'Your task from vare is in /ws/brief.md. Read that file and follow it.'
CLAUDE_PROMPTED = [f'❯ {PROMPT}', '● Read(/ws/brief.md)', '  ⎿  Read 120 lines',
                   '✻ Working… (6s · esc to interrupt)', '❯',
                   '  ⏵⏵ bypass permissions on (shift+tab to cycle)', '      ○ low · /effort']
CODEX_PROMPTED = [f'› {PROMPT}', '', '• Ran cat /ws/brief.md', '  └ # Task brief',
                  'Working (5s • esc to interrupt)', '', *CODEX_SCREEN]
# A busy Claude agent seen after its banner scrolled away: the status bar names the model with
# only an effort initial (captured from a real Opus 5.5 agent, ouob-tw/LoopAgentTeams-work#680).
CLAUDE_BUSY_STATUS = [f'❯ {PROMPT}', '● Read(/ws/brief.md)',
                      '✻ Working… (6s · esc to interrupt)', '❯',
                      '  Opus 5.5 L · ~/Morari · Context 12%',
                      '  ⏵⏵ bypass permissions on (shift+tab to cycle)', '      ○ low · /effort']
REPLY = {'type': 'event_msg', 'payload': {'type': 'agent_message', 'message': 'OK'}}
ECHO = {'type': 'event_msg', 'payload': {'type': 'user_message', 'message': 'Continue'}}


def load():
    spec = importlib.util.spec_from_file_location('spawn_watch', SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeHcom:
    """Answers the hcom calls spawn-watch makes; the clock moves one second per sleep."""

    def __init__(self, tool='claude', screens=(), log=None, stop_after=None):
        self.now, self.calls, self.subs, self.sent = 0.0, [], {}, []
        self.tool, self.screens, self.log, self.stop_after = tool, list(screens), log, stop_after
        self.batch = {'id': 100, 'type': 'life', 'instance': 'vare', 'data': {
            'action': 'batch_launched', 'by': 'vare', 'batch_id': 'b1', 'tool': tool,
            'tag': 'vare-review', 'instances': ['kilo']}}
        self.batches = [self.batch]
        self.blocked_early = False
        self.unsub_fails = False
        self.injected, self.on_inject = [], None
        self.agents = None  # `hcom list --json` rows; None answers like `hcom list <name>`
        self.launch_failed = None  # data of hcom's launch_failed event for the agent
        self.term_fails = 0  # first `hcom term` reads that fail as before the terminal exists
        self.ready = True    # `ready` in `hcom term --json`; False while the agent is busy

    def clock(self):
        return self.now

    def sleep(self, seconds):
        self.now += max(seconds, 1)

    def __call__(self, *args, timeout=30):
        self.calls.append(args)
        if args[:2] == ('events', 'sub') and args[2:3] != ('list',):
            sub = f'sub-{len(self.subs) + 1:08x}'
            self.subs[sub] = args
            return 0, f'Subscription {sub} created\n'
        if args[:2] == ('events', 'unsub'):
            if self.unsub_fails:
                return 1, ''
            self.subs.pop(args[2], None)
            return 0, f'Removed {args[2]}\n'
        if args[:3] == ('events', 'sub', 'list'):
            return 0, ''.join(f'{sub}         vare     continuous {{}}\n' for sub in self.subs)
        if args[0] == 'events':
            if 'batch_launched' in args:
                return 0, ''.join(json.dumps(batch) + '\n' for batch in self.batches)
            if 'launch_failed' in args:
                return 0, (json.dumps({'id': 290, 'data': self.launch_failed}) + '\n'
                           if self.launch_failed else '')
            if 'stopped' in args:
                stopped = self.stop_after is not None and self.now >= self.stop_after
                return 0, ('{"id": 300, "data": {"action": "stopped"}}\n' if stopped else '')
            if 'blocked' in args:
                return 0, ('{"id": 150, "data": {"status": "blocked"}}\n'
                           if self.blocked_early else '')
            return 0, ''
        if args[:2] == ('term', 'inject'):
            self.injected.append(args)
            if self.on_inject:
                self.on_inject()
            return 0, ''
        if args[0] == 'term':
            if not self.screens or self.term_fails:
                self.term_fails = max(self.term_fails - 1, 0)
                return 1, ''  # hcom writes the error to stderr, which hcom() does not return
            lines = self.screens.pop(0) if len(self.screens) > 1 else self.screens[0]
            return 0, json.dumps({'lines': lines, 'ready': self.ready, 'prompt_empty': True,
                                  'input_text': ''})
        if args == ('list', '--json') and self.agents is not None:
            return 0, json.dumps(self.agents)
        if args[0] == 'list':
            return 0, json.dumps({'transcript_path': self.log or ''})
        if args[0] == 'send':
            self.sent.append(args)
            return 0, ''
        raise AssertionError(f'unexpected hcom call {args}')


class FakeHerdr:
    """Answers `herdr pane get|process-info|close` and `herdr tab rename`; panes maps pane id
    -> tab id, processes maps pane id -> foreground process ids."""

    def __init__(self, panes=None, get_fails=False, rename_fails=False, missing=False,
                 processes=None, cwds=None):
        self.panes, self.calls = panes or {}, []
        self.get_fails, self.rename_fails, self.missing = get_fails, rename_fails, missing
        self.processes, self.cwds = processes or {}, cwds or {}

    def __call__(self, *args):
        self.calls.append(args)
        if self.missing:
            return 1, "[Errno 2] No such file or directory: 'herdr'"
        if args[:2] == ('pane', 'get'):
            if self.get_fails or args[2] not in self.panes:
                return 1, json.dumps({'error': {'code': 'pane_not_found'}})
            return 0, json.dumps({'result': {'pane': {'pane_id': args[2],
                                                      'tab_id': self.panes[args[2]]}}})
        if args[:2] == ('tab', 'rename'):
            return (1, 'rename failed') if self.rename_fails else (0, '{}')
        if args[:3] == ('pane', 'process-info', '--pane'):
            if args[3] not in self.panes:
                return 1, json.dumps({'error': {'code': 'pane_not_found'}})
            return 0, json.dumps({'result': {'process_info': {'foreground_processes': [
                {'name': 'bash', 'pid': pid} for pid in self.processes.get(args[3], [])]}}})
        if args[:2] == ('pane', 'list'):
            return 0, json.dumps({'result': {'panes': [
                {'pane_id': pane, 'cwd': self.cwds.get(pane, '/home/u')} for pane in self.panes]}})
        if args[:2] == ('pane', 'close'):
            self.panes.pop(args[2], None)
            return 0, '{}'
        raise AssertionError(f'unexpected herdr call {args}')


def fake_process(proc_root, herdr, pid, argv=('bash', '-l'), state='S', children='',
                 wchan='do_select', cwd='/home/u', **env):
    """A process in a fake /proc, by default a login shell waiting at its prompt, listed by
    herdr as the foreground of its HERDR_PANE_ID."""
    proc = Path(proc_root) / str(pid)
    (proc / 'task' / str(pid)).mkdir(parents=True)
    (proc / 'environ').write_bytes(''.join(f'{key}={value}\0' for key, value in env.items()).encode())
    (proc / 'cmdline').write_bytes(''.join(f'{word}\0' for word in argv).encode())
    (proc / 'stat').write_text(f'{pid} ({argv[0]}) {state} 1 {pid} {pid} 0')
    (proc / 'task' / str(pid) / 'children').write_text(children)
    (proc / 'wchan').write_text(wchan)
    (proc / 'cwd').symlink_to(cwd)
    herdr.processes.setdefault(env.get('HERDR_PANE_ID'), []).append(pid)


def agent_row(name, pane=None, preset='herdr', tag='vare-review'):
    context = {'process_id': name, 'terminal_preset_effective': preset}
    if pane:
        context['pane_id'] = pane
    return {'base_name': name, 'name': f'{tag}-{name}', 'launch_context': context}


class AgyWatchTests(unittest.TestCase):
    """agy's permission state comes from the log its own process writes."""

    def watch(self, log, extra=(), argv=('/bin/agy', '--model', 'gemini-4-neon', '--effort', 'low')):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        fake_process(root / 'proc', FakeHerdr(), 10, argv=('python', 'mcp-server'), HCOM_PROCESS_ID='p1')
        fake_process(root / 'proc', FakeHerdr(), 11, argv=argv, HCOM_PROCESS_ID='p1')
        (root / 'cli.log').write_text(log)
        (root / 'proc/11/fd').mkdir()
        (root / 'proc/11/fd/1').symlink_to(root / 'cli.log')
        fake = FakeHcom(tool='antigravity', screens=[['Gemini Neon L']], stop_after=400)
        module = load()
        module.PROC, module.herdr = root / 'proc', FakeHerdr()
        module.LABEL_WAIT, module.LABEL_POLL = 0.05, 0.01
        module.hcom, module.clock, module.sleep = fake, fake.clock, fake.sleep
        module.process_ids = lambda: {'kilo': 'p1'}
        with mock.patch.dict(os.environ, {'XDG_STATE_HOME': tmp.name}):
            module.main(['--spawner', 'vare', '--tool', 'antigravity', '--model', 'gemini-4-neon',
                         '--effort', 'low', '--after-id', '99', *extra])
        return fake

    def test_approved_agy_is_recognized_without_a_notice(self):
        fake = self.watch('I1219 overrides.go:64] --dangerously-skip-permissions: auto-approving '
                          'all tool permissions\nI1219 common.go:586] Starting CLI program\n')
        self.assertEqual(fake.sent, [])

    def test_agy_still_asking_is_told_to_the_spawner(self):
        fake = self.watch('I1219 common.go:586] Starting CLI program\n')
        self.assertEqual(len(fake.sent), 1)
        self.assertIn('permission: expected auto-approving all tool permissions, agy log shows '
                      'approvals still on', fake.sent[0][-1])

    def test_agy_launched_with_approvals_on_is_not_a_mismatch(self):
        fake = self.watch('Starting CLI program\n', extra=['--approvals-on'])
        self.assertEqual(fake.sent, [])

    def test_agy_without_a_log_is_unconfirmed(self):
        fake = self.watch('')
        self.assertIn('could not be checked', fake.sent[0][-1])

    def test_launch_without_a_model_is_still_attributed(self):
        module = load()
        with tempfile.TemporaryDirectory() as root:
            fake_process(root, FakeHerdr(), 11, argv=('/bin/agy', '--dangerously-skip-permissions'),
                         HCOM_PROCESS_ID='p1')
            module.PROC = Path(root)
            self.assertEqual(module.launched_with('antigravity', 'p1'), ('', ''))


class SpawnWatchTests(unittest.TestCase):
    def setUp(self):
        self.state = tempfile.TemporaryDirectory()
        self.addCleanup(self.state.cleanup)
        patcher = mock.patch.dict(os.environ, {'XDG_STATE_HOME': self.state.name})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.watch = load()
        self.watch.herdr = FakeHerdr()
        self.watch.LABEL_WAIT, self.watch.LABEL_POLL = 0.05, 0.01

    def run_watch(self, fake, tool='claude', model='claude-sonnet-5-5', effort='low', tag=None,
                  launched=None, extra=()):
        """launched maps agent base name -> (model, effort) on its command line; by default
        every agent was started with this watch's model and effort."""
        self.watch.hcom, self.watch.clock, self.watch.sleep = fake, fake.clock, fake.sleep
        self.watch.process_ids = lambda: {name: name for batch in fake.batches
                                          for name in batch['data']['instances']}
        self.watch.launched_with = lambda tool, process_id: (
            (launched or {}).get(process_id, (model, effort)))
        return self.watch.main(['--spawner', 'vare', '--tool', tool, '--model', model,
                                '--effort', effort, '--after-id', '99']
                               + (['--tag', tag] if tag else []) + list(extra))

    def add_batch(self, fake, event_id, name):
        batch = json.loads(json.dumps(fake.batch))
        batch['id'], batch['data']['instances'] = event_id, [name]
        batch['data']['batch_id'] = f'b{event_id}'
        fake.batches.append(batch)

    def write_log(self, entries):
        path = Path(self.state.name) / 'session.jsonl'
        path.write_text(''.join(json.dumps(entry) + '\n' for entry in entries))
        return str(path)

    def test_matching_claude_screen_sends_nothing_and_removes_the_sub_after_stop(self):
        fake = FakeHcom(screens=[CLAUDE_START, CLAUDE_LATER], stop_after=50)
        self.assertEqual(self.run_watch(fake), 0)
        self.assertEqual(fake.sent, [])
        sub_calls = [call for call in fake.calls if call[:2] == ('events', 'sub')]
        self.assertEqual(sub_calls, [('events', 'sub', '--blocked', 'kilo', '--for', 'vare')])
        self.assertEqual(fake.subs, {})
        self.assertEqual(list((Path(self.state.name) / 'hcom-spawn/subs').iterdir()), [])

    def test_mismatch_names_the_spawner_with_expected_and_actual_values(self):
        fake = FakeHcom(screens=[CLAUDE_AUTO], stop_after=50)
        self.run_watch(fake)
        self.assertEqual(len(fake.sent), 1)
        send = fake.sent[0]
        self.assertEqual(send[1], '@vare')
        text = send[-1]
        self.assertIn('vare-review-kilo (claude) does not match its launch command', text)
        self.assertIn('model: expected claude-sonnet-5-5, screen shows Opus 5.5', text)
        self.assertIn('permission: expected bypass permissions on, screen shows auto mode on', text)
        self.assertNotIn('effort', text)

    def test_agent_that_never_shows_a_screen_is_reported_as_unconfirmed(self):
        fake = FakeHcom(screens=[], stop_after=500)
        self.run_watch(fake)
        text = fake.sent[0][-1]
        for item in ('model', 'effort', 'permission'):
            self.assertIn(f'{item}: expected', text)
        self.assertIn('could not confirm (screen could not be read', text)

    def test_codex_reads_status_bar_and_permission_from_the_session_log(self):
        log = self.write_log([{'type': 'session_meta', 'payload': {}},
                              {'type': 'turn_context', 'payload': {
                                  'model': 'gpt-6.1-sol', 'effort': 'low',
                                  'approval_policy': 'never',
                                  'sandbox_policy': {'type': 'danger-full-access'}}}])
        fake = FakeHcom(tool='codex', screens=[CODEX_SCREEN], log=log, stop_after=60)
        self.run_watch(fake, tool='codex', model='gpt-6.1-sol')
        self.assertEqual(fake.sent, [])

    def test_codex_without_yolo_in_the_session_log_is_a_mismatch(self):
        log = self.write_log([{'type': 'turn_context', 'payload': {
            'model': 'gpt-6.1-sol', 'effort': 'low', 'approval_policy': 'on-request',
            'sandbox_policy': {'type': 'workspace-write'}}}])
        fake = FakeHcom(tool='codex', screens=[CODEX_SCREEN], log=log, stop_after=60)
        self.run_watch(fake, tool='codex', model='gpt-6.1-sol', effort='medium')
        text = fake.sent[0][-1]
        self.assertIn('effort: expected medium, screen shows low', text)
        self.assertIn('permission: expected YOLO, session log shows approval on-request, '
                      'sandbox workspace-write', text)

    def test_claude_items_missing_on_screen_come_from_the_session_log(self):
        log = self.write_log([
            {'type': 'permission-mode', 'permissionMode': 'bypassPermissions'},
            {'type': 'assistant', 'message': {'model': 'claude-sonnet-5-5'}, 'effort': 'low'}])
        fake = FakeHcom(screens=[['❯', '  ⏵⏵ bypass permissions on']], log=log, stop_after=60)
        self.run_watch(fake)
        self.assertEqual(fake.sent, [])

    def test_busy_agent_read_after_an_early_failed_read_gets_no_notice(self):
        fake = FakeHcom(screens=[CLAUDE_BUSY_STATUS], stop_after=500)
        fake.term_fails, fake.ready = 1, False
        self.run_watch(fake, model='claude-opus-5-5')
        self.assertEqual(fake.sent, [])

    def test_later_screen_reads_replace_an_early_could_not_be_read_reason(self):
        fake = FakeHcom(screens=[CLAUDE_PROMPTED], stop_after=500)
        fake.term_fails, fake.ready = 1, False
        self.run_watch(fake)
        text = fake.sent[0][-1]
        self.assertIn('vare-review-kilo (claude) could not be checked against its launch command',
                      text)
        self.assertIn('model: expected claude-sonnet-5-5, could not confirm (not shown on the '
                      'screen or in the session log within 180s)', text)
        self.assertNotIn('could not be read', text)
        self.assertNotIn('does not match', text)

    def test_busy_never_ready_agent_gets_the_model_from_its_session_log(self):
        log = self.write_log([
            {'type': 'permission-mode', 'permissionMode': 'bypassPermissions'},
            {'type': 'assistant', 'message': {'model': 'claude-sonnet-5-5'}, 'effort': 'low'}])
        fake = FakeHcom(screens=[CLAUDE_PROMPTED], log=log, stop_after=500)
        fake.ready = False
        self.run_watch(fake)
        self.assertEqual(fake.sent, [])
        self.assertIn(('list', 'vare-review-kilo', '--json'), fake.calls)

    def test_session_log_path_missing_at_first_is_looked_up_again_every_few_seconds(self):
        log = self.write_log([
            {'type': 'permission-mode', 'permissionMode': 'bypassPermissions'},
            {'type': 'assistant', 'message': {'model': 'claude-sonnet-5-5'}, 'effort': 'low'}])
        fake = FakeHcom(screens=[CLAUDE_PROMPTED], stop_after=500)
        fake.ready = False
        answer = fake.__call__

        def hcom(*args, timeout=30):
            if args[:1] == ('list',) and len(args) == 3:
                fake.calls.append(args)
                return 0, json.dumps({'transcript_path': log if fake.now >= 40 else ''})
            return answer(*args, timeout=timeout)

        hcom.clock, hcom.sleep, hcom.batches = fake.clock, fake.sleep, fake.batches
        self.run_watch(hcom)
        self.assertEqual(fake.sent, [])
        lookups = [call for call in fake.calls if call == ('list', 'vare-review-kilo', '--json')]
        self.assertTrue(2 <= len(lookups) <= 5, len(lookups))

    def test_busy_never_ready_agent_with_another_model_in_its_session_log_is_a_mismatch(self):
        log = self.write_log([
            {'type': 'assistant', 'message': {'model': 'claude-opus-5-5'}, 'effort': 'low'}])
        fake = FakeHcom(screens=[CLAUDE_PROMPTED], log=log, stop_after=500)
        fake.ready = False
        self.run_watch(fake)
        text = fake.sent[0][-1]
        self.assertIn('does not match its launch command', text)
        self.assertIn('model: expected claude-sonnet-5-5, session log shows claude-opus-5-5', text)

    def test_unreadable_screen_and_empty_session_log_is_could_not_check(self):
        fake = FakeHcom(screens=[], log=self.write_log([]), stop_after=500)
        self.run_watch(fake)
        self.assertEqual(len(fake.sent), 1)
        text = fake.sent[0][-1]
        self.assertIn('vare-review-kilo (claude) could not be checked against its launch command',
                      text)
        self.assertIn('could not confirm (screen could not be read: no output within 180s)', text)
        self.assertNotIn('does not match', text)

    def test_unreadable_screen_is_confirmed_from_the_session_log_before_the_deadline(self):
        log = self.write_log([
            {'type': 'permission-mode', 'permissionMode': 'bypassPermissions'},
            {'type': 'assistant', 'message': {'model': 'claude-sonnet-5-5'}, 'effort': 'low'}])
        fake = FakeHcom(screens=[], log=log, stop_after=500)
        self.run_watch(fake)
        self.assertEqual(fake.sent, [])

    def test_status_bar_model_that_differs_is_a_mismatch(self):
        fake = FakeHcom(screens=[CLAUDE_BUSY_STATUS], stop_after=500)
        fake.ready = False
        self.run_watch(fake)
        text = fake.sent[0][-1]
        self.assertIn('does not match its launch command', text)
        self.assertIn('model: expected claude-sonnet-5-5, screen shows Opus 5.5', text)

    def test_claude_status_bar_gives_the_model_but_not_the_effort(self):
        seen = {}
        self.watch.read_screen('claude', ['  Opus 5.5 M · ~/Morari · Context 3%'], seen)
        self.assertEqual(seen, {'model': ('Opus 5.5', 'screen')})
        for line in ('  Step 2 A · notes', '● Opus 5.5 M · quoted', '  Opus 5.5 · ~/x',
                     '  Opus 5.5 Max · ~/x'):
            self.assertFalse(self.watch.CLAUDE_STATUS.search(line), line)

    def test_agent_blocked_before_the_subscription_existed_is_reported_once(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        fake.blocked_early = True
        self.run_watch(fake)
        self.assertEqual(len(fake.sent), 1)
        self.assertIn('is waiting for approval', fake.sent[0][-1])

    def test_no_launch_within_the_wait_does_nothing(self):
        fake = FakeHcom()
        fake.batch['data']['tool'] = 'codex'
        self.assertEqual(self.run_watch(fake), 0)
        self.assertEqual(fake.subs, {})
        self.assertEqual(fake.sent, [])

    def test_a_watch_skips_a_batch_started_with_another_model_while_its_owner_takes_it(self):
        # `false && hcom ... opus; hcom ... sonnet`: only the Sonnet batch exists.
        fake = FakeHcom(stop_after=50)
        fake.batches[0]['data']['instances'] = ['mona']
        self.watch.hcom, self.watch.clock = fake, fake.clock
        self.watch.process_ids = lambda: {'mona': 'mona'}
        self.watch.launched_with = lambda tool, process_id: ('claude-sonnet-5-5', 'low')
        polls = []

        def sleep(seconds):
            fake.sleep(seconds)
            polls.append(seconds)
            if len(polls) == 20:  # the Sonnet watch claims its batch meanwhile
                self.assertTrue(self.watch.claim('b1'))
        self.watch.sleep = sleep
        watched = {}
        found, *_ = self.watch.find_batch('vare', 'claude', '', 99, 'claude-opus-5-5', 'low',
                                          watched)
        self.assertIsNone(found)
        self.assertGreater(len(polls), 20)
        self.assertEqual(list(watched), ['mona'])  # approval prompts watched all along

    def test_unattributed_agent_that_blocks_at_once_is_reported_within_a_minute(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=500)
        fake.blocked_early = True
        sends = []
        real = fake.__call__

        def call(*args, timeout=30):
            if args[0] == 'send':
                sends.append((fake.now, args))
            return real(*args, timeout=timeout)
        self.watch.process_ids = lambda: {'kilo': 'kilo'}
        self.watch.launched_with = lambda tool, process_id: ('claude-haiku-5-5', 'low')
        self.watch.hcom, self.watch.clock, self.watch.sleep = call, fake.clock, fake.sleep
        self.watch.main(['--spawner', 'vare', '--tool', 'claude', '--model', 'claude-opus-5-5',
                         '--effort', 'low', '--after-id', '99'])
        self.assertIn(('events', 'sub', '--blocked', 'kilo', '--for', 'vare'), fake.calls)
        first = sends[0]
        self.assertLess(first[0], 60)
        self.assertIn('is waiting for approval', first[1][-1])

    def test_a_batch_taken_by_another_watch_is_not_checked_twice(self):
        first = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        self.run_watch(first)
        second = FakeHcom(screens=[CLAUDE_AUTO], stop_after=50)
        self.run_watch(second)
        self.assertEqual(second.subs, {})
        self.assertEqual(second.sent, [])

    def test_unreadable_command_line_is_checked_without_borrowing_expectations(self):
        fake = FakeHcom(screens=[CLAUDE_AUTO], stop_after=50)
        self.run_watch(fake, model='claude-sonnet-5-5', launched={'kilo': None})
        self.assertIn(('events', 'sub', '--blocked', 'kilo', '--for', 'vare'), fake.calls)
        self.assertGreaterEqual(fake.now, self.watch.ARGS_WAIT)
        text = fake.sent[0][-1]
        self.assertIn('could not tell which launch command started vare-review-kilo', text)
        self.assertIn('its command line could not be read', text)
        self.assertIn('model: launch command unknown, screen shows Opus 5.5', text)
        self.assertIn('permission: expected bypass permissions on, screen shows auto mode on', text)
        self.assertNotIn('expected claude-sonnet-5-5', text)

    def test_unreadable_command_line_with_the_right_permission_is_only_logged(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            self.run_watch(fake, launched={'kilo': None})
        self.assertEqual(fake.sent, [])
        self.assertIn('vare-review-kilo (claude): its command line could not be read',
                      stderr.getvalue())
        self.assertIn('model: launch command unknown, screen shows Sonnet 5.5', stderr.getvalue())

    def real_lookup_watch(self, fake, launched):
        """Run with the real hcom-list lookup, so a bad row reaches find_batch."""
        self.watch.hcom, self.watch.clock, self.watch.sleep = fake, fake.clock, fake.sleep
        self.watch.launched_with = lambda tool, process_id: launched.get(process_id)
        self.watch.main(['--spawner', 'vare', '--tool', 'claude', '--model', 'claude-sonnet-5-5',
                         '--effort', 'low', '--after-id', '99'])

    def test_a_joined_agent_without_process_id_does_not_hide_the_launch_command(self):
        # `hcom start` in a session hcom did not launch lists launch_context {}.
        for index, joined in enumerate(({'launch_context': {}}, {'launch_context': None}, {})):
            with self.subTest(joined=joined):
                fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
                fake.batch['data']['batch_id'] = f'joined{index}'
                fake.agents = [{'base_name': 'tufe', 'name': 'tufe', **joined}, agent_row('kilo')]
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr):
                    self.real_lookup_watch(fake, {'kilo': ('claude-sonnet-5-5', 'low')})
                self.assertEqual(fake.sent, [])
                self.assertNotIn('could not be read', stderr.getvalue())

    def test_real_mismatch_is_still_told_when_a_joined_agent_is_listed(self):
        for index, (screen, wrong) in enumerate((
                (CLAUDE_START[:2] + CLAUDE_AUTO[2:], 'permission: expected bypass permissions on'),
                (['▝▜██████▀  Opus 5.5 with low effort · Claude Pro', *CLAUDE_START[1:]],
                 'model: expected claude-sonnet-5-5'),
                (['▝▜██████▀  Sonnet 5.5 with high effort · Claude Pro', *CLAUDE_START[1:2],
                  '  ⏵⏵ bypass permissions on (shift+tab to cycle)'], 'effort: expected low'))):
            with self.subTest(wrong=wrong):
                fake = FakeHcom(screens=[screen], stop_after=50)
                fake.batch['data']['batch_id'] = f'mismatch{index}'
                fake.agents = [{'base_name': 'tufe', 'name': 'tufe', 'launch_context': {}},
                               agent_row('kilo')]
                self.real_lookup_watch(fake, {'kilo': ('claude-sonnet-5-5', 'low')})
                self.assertEqual(len(fake.sent), 1)
                self.assertIn('does not match its launch command', fake.sent[0][-1])
                self.assertIn(wrong, fake.sent[0][-1])

    def test_batch_no_watch_claims_is_taken_unattributed_at_the_end(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=500)
        self.run_watch(fake, model='claude-opus-5-5',
                       launched={'kilo': ('claude-haiku-5-5', 'low')})
        self.assertGreaterEqual(fake.now, self.watch.BATCH_WAIT)
        text = fake.sent[0][-1]
        self.assertIn('it was started with model claude-haiku-5-5, effort low', text)
        self.assertNotIn('expected claude-opus-5-5', text)
        self.assertNotIn('permission', text.split('): ')[1].split('. ')[1])

    def run_variable_model_watch(self, screen, log=None):
        """A launch loop's `--model "$2"`: the agent was started with Opus 5.5, medium."""
        fake = FakeHcom(screens=[screen], log=log, stop_after=500)
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            self.run_watch(fake, model='$2', effort='medium',
                           launched={'kilo': ('claude-opus-5-5', 'medium')})
        return fake, stderr.getvalue()

    def test_variable_model_matching_its_started_arguments_is_only_logged(self):
        fake, logged = self.run_variable_model_watch(
            ['▝▜██████▀  Opus 5.5 with medium effort · Claude Pro', *CLAUDE_START[1:]])
        self.assertEqual(fake.sent, [])
        self.assertIn('vare-review-kilo (claude): it was started with model claude-opus-5-5, '
                      'effort medium.', logged)
        self.assertNotIn('launch command unknown', logged)

    def test_variable_model_differing_from_its_started_arguments_in_the_log_is_told(self):
        for found, wrong in (
                ({'model': 'claude-sonnet-5-5'}, 'model: expected claude-opus-5-5, session log '
                                                 'shows claude-sonnet-5-5'),
                ({'effort': 'low'}, 'effort: expected medium, session log shows low')):
            with self.subTest(wrong=wrong):
                self.watch = load()
                self.watch.herdr = FakeHerdr()
                self.watch.LABEL_WAIT, self.watch.LABEL_POLL = 0.05, 0.01
                entry = {'model': 'claude-opus-5-5', 'effort': 'medium', **found}
                log = self.write_log([
                    {'type': 'permission-mode', 'permissionMode': 'bypassPermissions'},
                    {'type': 'assistant', 'message': {'model': entry['model']},
                     'effort': entry['effort']}])
                (Path(self.state.name) / 'hcom-spawn/claims/b1').unlink(missing_ok=True)
                fake, _ = self.run_variable_model_watch(['❯', '  ⏵⏵ bypass permissions on'],
                                                        log)
                self.assertEqual(len(fake.sent), 1)
                self.assertIn(wrong, fake.sent[0][-1])

    def test_variable_model_with_the_wrong_permission_is_told(self):
        fake, _ = self.run_variable_model_watch(
            ['▝▜██████▀  Opus 5.5 with medium effort · Claude Pro', *CLAUDE_AUTO[1:]])
        self.assertEqual(len(fake.sent), 1)
        text = fake.sent[0][-1]
        self.assertIn('permission: expected bypass permissions on, screen shows auto mode on', text)
        self.assertNotIn('model:', text)

    def test_variable_model_keeps_the_hard_coded_effort_as_expected(self):
        fake = FakeHcom(screens=[['▝▜██████▀  Opus 5.5 with high effort · Claude Pro',
                                  *CLAUDE_START[1:]]], stop_after=500)
        self.run_watch(fake, model='$2', effort='medium',
                       launched={'kilo': ('claude-opus-5-5', 'high')})
        self.assertEqual(len(fake.sent), 1)
        self.assertIn('effort: expected medium, screen shows high', fake.sent[0][-1])
        self.assertNotIn('model:', fake.sent[0][-1])

    def test_hard_coded_model_unmatched_by_any_batch_is_told_even_if_the_screen_agrees(self):
        fake = FakeHcom(screens=[['▝▜██████▀  Haiku 5.5 with low effort · Claude Pro',
                                  *CLAUDE_START[1:]]], stop_after=500)
        self.run_watch(fake, model='claude-opus-5-5',
                       launched={'kilo': ('claude-haiku-5-5', 'low')})
        self.assertEqual(len(fake.sent), 1)
        self.assertIn('model: launch command unknown, screen shows Haiku 5.5', fake.sent[0][-1])

    def test_prompted_claude_agent_already_working_is_checked_without_a_notice(self):
        log = self.write_log([
            {'type': 'permission-mode', 'permissionMode': 'bypassPermissions'},
            {'type': 'user', 'message': {'content': PROMPT}},
            {'type': 'assistant', 'message': {'model': 'claude-sonnet-5-5'}, 'effort': 'low'}])
        fake = FakeHcom(screens=[CLAUDE_PROMPTED], log=log, stop_after=60)
        self.run_watch(fake)
        self.assertEqual(fake.sent, [])
        self.assertEqual(fake.subs, {})

    def test_prompted_codex_agent_already_working_is_checked_without_a_notice(self):
        log = self.write_log([{'type': 'turn_context', 'payload': {
            'model': 'gpt-6.1-sol', 'effort': 'low', 'approval_policy': 'never',
            'sandbox_policy': {'type': 'danger-full-access'}}}])
        fake = FakeHcom(tool='codex', screens=[CODEX_PROMPTED], log=log, stop_after=60)
        self.run_watch(fake, tool='codex', model='gpt-6.1-sol')
        self.assertEqual(fake.sent, [])
        self.assertEqual(fake.injected, [])

    def test_prompted_agent_with_the_wrong_effort_is_still_told(self):
        log = self.write_log([{'type': 'turn_context', 'payload': {
            'model': 'gpt-6.1-sol', 'effort': 'low', 'approval_policy': 'never',
            'sandbox_policy': {'type': 'danger-full-access'}}}])
        fake = FakeHcom(tool='codex', screens=[CODEX_PROMPTED], log=log, stop_after=60)
        self.run_watch(fake, tool='codex', model='gpt-6.1-sol', effort='medium')
        self.assertEqual(len(fake.sent), 1)
        self.assertIn('effort: expected medium, screen shows low', fake.sent[0][-1])

    def test_prompt_on_the_agent_command_line_does_not_hide_its_model(self):
        proc = Path(self.state.name) / 'proc'
        (proc / '11').mkdir(parents=True)
        (proc / '11' / 'environ').write_bytes(b'HCOM_PROCESS_ID=p1\0')
        argv = [b'claude', b'--dangerously-skip-permissions', b'--model', b'claude-sonnet-5-5',
                b'--effort', b'low', b'--', b'Use --model claude-opus-5-5 --effort high\nthen go']
        (proc / '11' / 'cmdline').write_bytes(b'\0'.join(argv) + b'\0')
        self.watch.PROC = proc
        self.assertEqual(self.watch.launched_with('claude', 'p1'), ('claude-sonnet-5-5', 'low'))

    def test_agent_process_is_found_by_its_hcom_process_id(self):
        proc = Path(self.state.name) / 'proc'
        for pid, env, argv in (
                ('10', b'HCOM_PROCESS_ID=other', [b'codex', b'--model', b'x']),
                ('11', b'HOME=/h\0HCOM_PROCESS_ID=p1', [b'hcom', b'pty', b'codex',
                        b'--hcom-tool-path', b'/bin/codex', b'--model', b'gpt-6.1-sol', b'-c',
                        b'model_reasoning_effort="Low"', b'--yolo']),
                ('12', b'HCOM_PROCESS_ID=p1', [b'bash', b'-l'])):
            (proc / pid).mkdir(parents=True)
            (proc / pid / 'environ').write_bytes(env + b'\0')
            (proc / pid / 'cmdline').write_bytes(b'\0'.join(argv) + b'\0')
        self.watch.PROC = proc
        self.assertEqual(self.watch.launched_with('codex', 'p1'), ('gpt-6.1-sol', 'low'))
        self.assertIsNone(self.watch.launched_with('codex', 'p2'))
        self.assertIsNone(self.watch.launched_with('codex', ''))

    def test_unsubscribe_keeps_the_record_when_hcom_cannot_list_subs(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        fake.unsub_fails = True
        real = fake.__call__
        fake_call = lambda *args, timeout=30: ((1, '') if args[:3] == ('events', 'sub', 'list')
                                              else real(*args, timeout=timeout))
        self.watch.process_ids = lambda: {}
        self.watch.launched_with = lambda tool, process_id: ('claude-sonnet-5-5', 'low')
        self.watch.hcom, self.watch.clock, self.watch.sleep = fake_call, fake.clock, fake.sleep
        self.watch.main(['--spawner', 'vare', '--tool', 'claude', '--model', 'claude-sonnet-5-5',
                         '--effort', 'low', '--after-id', '99'])
        self.assertEqual(len(list((Path(self.state.name) / 'hcom-spawn/subs').iterdir())), 1)

    def test_old_claims_are_cleared(self):
        claims = Path(self.state.name) / 'hcom-spawn/claims'
        claims.mkdir(parents=True)
        (claims / 'old').touch()
        os.utime(claims / 'old', (0, 0))
        (claims / 'new').touch()
        fake = FakeHcom()
        fake.batches = []
        self.run_watch(fake)
        self.assertEqual(sorted(path.name for path in claims.iterdir()), ['new'])

    def test_tag_given_on_the_command_selects_that_tags_batch(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        self.add_batch(fake, 120, 'mona')
        fake.batches[1]['data']['tag'] = 'vare-docs'
        self.run_watch(fake, tag='vare-docs')
        self.assertTrue((Path(self.state.name) / 'hcom-spawn/claims/b120').exists())
        self.assertIn(('events', 'sub', '--blocked', 'mona', '--for', 'vare'), fake.calls)
        self.assertNotIn(('events', 'sub', '--blocked', 'kilo', '--for', 'vare'), fake.calls)

    def test_tag_with_a_shell_variable_matches_the_tag_it_expanded_to(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        fake.batch['data']['tag'] = 'vare-other'
        self.add_batch(fake, 120, 'mona')
        fake.batches[1]['data']['tag'] = 'vare-t3'
        fake.agents = [agent_row('mona', 'w1:p2', tag='vare-t3')]
        self.watch.herdr = FakeHerdr(panes={'w1:p2': 'w1:t2'})
        self.run_watch(fake, tag='vare-t$n')
        self.assertTrue((Path(self.state.name) / 'hcom-spawn/claims/b120').exists())
        self.assertFalse((Path(self.state.name) / 'hcom-spawn/claims/b1').exists())
        renames = [call for call in self.watch.herdr.calls if call[0] == 'tab']
        self.assertEqual(renames, [('tab', 'rename', 'w1:t2', 'vare-mona')])
        self.assertTrue(any(call[:2] == ('term', 'vare-t3-mona') for call in fake.calls))
        self.assertEqual(fake.sent, [])

    def test_tag_patterns_cover_each_shell_expansion(self):
        for tag in ('vare-t$n', 'vare-t${n}', 'vare-t$(echo 3)', 'vare-t`echo 3`', '$TAG'):
            with self.subTest(tag=tag):
                self.assertTrue(self.watch.tag_matches(tag, 'vare-t3'))
        for tag in ('vare-t$((n+1))', 'vare-t$(printf %s $(echo 3))', 'vare-t$1'):
            with self.subTest(tag=tag):
                self.assertTrue(self.watch.tag_matches(tag, 'vare-t3'))
        self.assertFalse(self.watch.tag_matches('vare-t$n', 'mefa-t3'))
        self.assertTrue(self.watch.tag_matches('vare-$n-review', 'vare-3-review'))
        self.assertFalse(self.watch.tag_matches('vare-$n-review', 'vare-3-docs'))
        self.assertFalse(self.watch.tag_matches('vare-$1x', 'vare-3'))
        self.assertTrue(self.watch.tag_matches('vare-review', 'vare-review'))
        self.assertFalse(self.watch.tag_matches('vare-review', 'vare-review2'))
        self.assertTrue(self.watch.tag_matches('', 'anything'))

    def test_a_tag_pattern_leaves_a_batch_to_an_exact_tag_watch_first(self):
        fake = FakeHcom()
        fake.batch['data']['tag'] = 'vare-t3'
        self.watch.hcom, self.watch.clock = fake, fake.clock
        self.watch.process_ids = lambda: {'kilo': 'kilo'}
        self.watch.launched_with = lambda tool, process_id: ('claude-sonnet-5-5', 'low')
        polls = []

        def sleep(seconds):
            fake.sleep(seconds)
            polls.append(seconds)
            if len(polls) == 3:  # the `--tag vare-t3` watch claims it within the grace
                self.assertTrue(self.watch.claim('b1'))
        self.watch.sleep = sleep
        found, *_ = self.watch.find_batch('vare', 'claude', 'vare-t$n', 99, 'claude-sonnet-5-5',
                                          'low', {})
        self.assertIsNone(found)

    def test_a_tag_pattern_still_takes_a_batch_with_another_model_at_the_end(self):
        fake = FakeHcom()
        fake.batch['data']['tag'] = 'vare-t3'
        self.watch.hcom, self.watch.clock, self.watch.sleep = fake, fake.clock, fake.sleep
        self.watch.process_ids = lambda: {'kilo': 'kilo'}
        self.watch.launched_with = lambda tool, process_id: ('claude-opus-5-5', 'low')
        found, why, _ = self.watch.find_batch('vare', 'claude', 'vare-t$n', 99,
                                              'claude-sonnet-5-5', 'low', {})
        self.assertEqual(found, fake.batch)
        self.assertIn('claude-opus-5-5', why)

    def test_no_launch_found_is_logged_with_the_reason(self):
        fake = FakeHcom()
        fake.batches = []
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            self.run_watch(fake, tag='vare-t$n')
        self.assertIn('no claude launch by vare with tag vare-t$n after event 99',
                      stderr.getvalue())
        self.assertIn('tab not renamed', stderr.getvalue())

    def test_loop_launch_hands_on_to_a_new_watch_for_the_next_batch(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        fake.batch['data']['tag'] = 'vare-t1'
        with mock.patch.object(self.watch.subprocess, 'Popen') as popen:
            self.run_watch(fake, tag='vare-t$n', extra=['--repeat'])
        argv = popen.call_args.args[0]
        self.assertTrue(argv[1].endswith('spawn-watch.py'))
        self.assertEqual(argv[2:], ['--spawner', 'vare', '--tool', 'claude', '--model',
                                    'claude-sonnet-5-5', '--effort', 'low', '--after-id', '99',
                                    '--tag', 'vare-t$n', '--repeat', '--found', '1'])
        self.assertTrue(popen.call_args.kwargs['start_new_session'])

    def test_loop_watches_each_take_their_own_batch(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        fake.batch['data']['tag'] = 'vare-t1'
        self.add_batch(fake, 120, 'mona')
        fake.batches[1]['data']['tag'] = 'vare-t2'
        with mock.patch.object(self.watch.subprocess, 'Popen') as popen:
            self.run_watch(fake, tag='vare-t$n', extra=['--repeat'])
            self.run_watch(fake, tag='vare-t$n', extra=['--repeat', '--found', '1'])
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                self.run_watch(fake, tag='vare-t$n', extra=['--repeat', '--found', '2'])
        claims = Path(self.state.name) / 'hcom-spawn/claims'
        self.assertTrue((claims / 'b1').exists() and (claims / 'b120').exists())
        self.assertEqual(popen.call_count, 2)  # the third watch found nothing to hand on
        self.assertIn('launch loop: 2 launches found', stderr.getvalue())

    def test_single_launch_hands_on_to_no_one(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        with mock.patch.object(self.watch.subprocess, 'Popen') as popen:
            self.run_watch(fake, tag='vare-review')
        popen.assert_not_called()

    def test_agent_already_stopped_gets_no_waiting_for_approval_notice(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=0)
        fake.blocked_early = True
        self.run_watch(fake)
        self.assertEqual(fake.sent, [])
        self.assertEqual(fake.subs, {})

    def test_agent_that_stops_during_the_check_gets_no_report_and_loses_its_sub(self):
        fake = FakeHcom(screens=[], stop_after=10)
        self.run_watch(fake)
        self.assertEqual(fake.sent, [])
        self.assertEqual(fake.subs, {})
        self.assertLess(fake.now, 20)

    def test_failed_unsubscribe_keeps_the_record_for_the_next_sweep(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        fake.unsub_fails = True
        self.run_watch(fake)
        subs = Path(self.state.name) / 'hcom-spawn/subs'
        self.assertEqual(len(list(subs.iterdir())), 1)
        fake.unsub_fails = False
        fake.batches = []
        self.run_watch(fake)
        self.assertEqual(list(subs.iterdir()), [])
        self.assertEqual(fake.subs, {})

    def test_sweep_drops_malformed_records_and_keeps_going(self):
        subs = Path(self.state.name) / 'hcom-spawn/subs'
        subs.mkdir(parents=True)
        (subs / 'sub-1.json').write_text('{}')
        (subs / 'sub-2.json').write_text('[1]')
        (subs / 'sub-3.json').write_text('not json')
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        self.run_watch(fake)
        self.assertEqual(list(subs.iterdir()), [])
        self.assertEqual(fake.sent, [])

    def test_sweep_removes_subs_whose_agent_stopped(self):
        subs = Path(self.state.name) / 'hcom-spawn/subs'
        subs.mkdir(parents=True)
        (subs / 'sub-0000000a.json').write_text(json.dumps(
            {'sub': 'sub-0000000a', 'agent': 'kilo', 'spawner': 'vare', 'launch_id': 5}))
        fake = FakeHcom(stop_after=0)
        fake.batch['data']['tool'] = 'codex'
        self.run_watch(fake)
        self.assertIn(('events', 'unsub', 'sub-0000000a'), fake.calls)
        self.assertEqual(list(subs.iterdir()), [])

    def test_no_message_is_ever_sent_without_a_recipient(self):
        fake = FakeHcom(screens=[CLAUDE_AUTO], stop_after=50)
        fake.blocked_early = True
        self.run_watch(fake)
        self.assertTrue(fake.sent)
        for send in fake.sent:
            self.assertTrue(send[1].startswith('@'), send)

    def test_model_names_compare_across_id_and_display_forms(self):
        matches = self.watch.matches
        self.assertTrue(matches('claude', 'model', 'claude-opus-5-5', 'Opus 5.5'))
        self.assertTrue(matches('claude', 'model', 'claude-opus-5-5[1m]', 'claude-opus-5-5'))
        self.assertTrue(matches('codex', 'model', 'gpt-6.1-sol', 'GPT-6.1-Sol'))
        self.assertFalse(matches('claude', 'model', 'claude-opus-5-5', 'Sonnet 5.5'))
        self.assertFalse(matches('codex', 'model', 'gpt-6.1-sol', 'gpt-6-astra'))
        self.assertFalse(matches('codex', 'model', 'gpt-6.1-sol', 'gpt-6.1-sol-mini'))

    def test_codex_status_line_model_may_contain_spaces(self):
        for line, model, effort in (
                ('  GPT-6.1 Terra medium · ~/work', 'GPT-6.1 Terra', 'medium'),
                ('  GPT-6.1-Sol medium · ~/work', 'GPT-6.1-Sol', 'medium')):
            seen = {}
            self.watch.read_screen('codex', ['› Ask Codex to do anything', line], seen)
            self.assertEqual(seen, {'model': (model, 'screen'), 'effort': (effort, 'screen')})
        self.assertTrue(self.watch.matches('codex', 'model', 'gpt-6.1-terra', 'GPT-6.1 Terra'))
        self.assertFalse(self.watch.matches('codex', 'model', 'gpt-6.1-sol', 'GPT-6.1 Terra'))

    def test_codex_status_pattern_ignores_conversation_and_banner_lines(self):
        for line in ('Effort set to high · saved', '• Ran tests, all low · 3 files',
                     '│ model: gpt-6.1-sol medium · x', 'one two three medium · x'):
            self.assertFalse(self.watch.CODEX_STATUS.search(line), line)

    def test_label_is_last_segment_of_spawner_and_agent_base_name(self):
        self.assertEqual(self.watch.tab_label('bivu-i182-guzu', 'fizo'), 'guzu-fizo')
        self.assertEqual(self.watch.tab_label('bivu', 'feho'), 'bivu-feho')

    def test_each_agent_of_the_batch_gets_its_tab_renamed(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        fake.batch['data']['instances'] = ['kilo', 'mona']
        fake.agents = [agent_row('kilo', 'w1:p1'), agent_row('mona', 'w1:p2')]
        self.watch.herdr = FakeHerdr(panes={'w1:p1': 'w1:t1', 'w1:p2': 'w1:t2'})
        self.assertEqual(self.run_watch(fake), 0)
        renames = [call for call in self.watch.herdr.calls if call[0] == 'tab']
        self.assertEqual(renames, [('tab', 'rename', 'w1:t1', 'vare-kilo'),
                                   ('tab', 'rename', 'w1:t2', 'vare-mona')])
        self.assertEqual(fake.sent, [])

    def test_spawner_with_a_tag_uses_only_its_last_segment(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        fake.batch['data']['by'] = 'bivu-i182-guzu'
        fake.agents = [agent_row('kilo', 'w1:p1')]
        self.watch.herdr = FakeHerdr(panes={'w1:p1': 'w1:t1'})
        self.run_watch(fake)
        self.assertIn(('tab', 'rename', 'w1:t1', 'guzu-kilo'), self.watch.herdr.calls)

    def test_agent_with_the_same_base_name_under_another_tag_keeps_its_tab(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        fake.agents = [agent_row('kilo', 'w1:p1'), agent_row('kilo', 'w1:p9', tag='mefa-docs')]
        self.watch.herdr = FakeHerdr(panes={'w1:p1': 'w1:t1', 'w1:p9': 'w1:t9'})
        self.run_watch(fake)
        self.assertEqual(self.watch.herdr.calls, [('pane', 'get', 'w1:p1'),
                                                  ('tab', 'rename', 'w1:t1', 'vare-kilo')])

    def test_agent_without_a_pane_is_skipped_and_still_checked(self):
        fake = FakeHcom(screens=[CLAUDE_AUTO], stop_after=50)
        fake.agents = [agent_row('kilo')]
        with mock.patch('sys.stderr', new=io.StringIO()) as log:
            self.assertEqual(self.run_watch(fake), 0)
        self.assertEqual(self.watch.herdr.calls, [])
        self.assertIn('no herdr pane in hcom list for vare-review-kilo', log.getvalue())
        self.assertEqual(len(fake.sent), 1)
        self.assertIn('permission: expected bypass permissions on', fake.sent[0][-1])

    def test_agent_missing_from_hcom_list_is_skipped_at_the_end_of_the_check(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=500)
        fake.agents = []
        with mock.patch('sys.stderr', new=io.StringIO()) as log:
            self.assertEqual(self.run_watch(fake), 0)
        self.assertEqual(self.watch.herdr.calls, [])
        self.assertIn('no herdr pane in hcom list for vare-review-kilo', log.getvalue())
        self.assertEqual(fake.sent, [])

    def test_pane_recorded_after_the_check_still_gets_its_tab_renamed(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        fake.agents = [agent_row('kilo')]
        real = fake.__call__
        lookups = []

        def call(*args, timeout=30):
            if args == ('list', '--json'):
                lookups.append(args)
                if len(lookups) == 3:  # hcom records the pane a little later
                    fake.agents = [agent_row('kilo', 'w1:p1')]
            return real(*args, timeout=timeout)
        self.watch.herdr = FakeHerdr(panes={'w1:p1': 'w1:t1'})
        self.watch.LABEL_WAIT = 5
        self.watch.process_ids = lambda: {'kilo': 'kilo'}
        self.watch.launched_with = lambda tool, process_id: ('claude-sonnet-5-5', 'low')
        self.watch.hcom, self.watch.clock, self.watch.sleep = call, fake.clock, fake.sleep
        self.watch.main(['--spawner', 'vare', '--tool', 'claude', '--model', 'claude-sonnet-5-5',
                         '--effort', 'low', '--after-id', '99'])
        self.assertIn(('tab', 'rename', 'w1:t1', 'vare-kilo'), self.watch.herdr.calls)
        self.assertEqual(fake.sent, [])

    def test_slow_herdr_does_not_hold_up_the_check(self):
        fake = FakeHcom(screens=[CLAUDE_AUTO], stop_after=50)
        fake.agents = [agent_row('kilo', 'w1:p1')]
        real = fake.__call__
        reported, herdr_saw_report = threading.Event(), []

        def call(*args, timeout=30):
            if args[0] == 'send':
                reported.set()
            return real(*args, timeout=timeout)

        def herdr(*args):  # hangs until the check has reported, or gives up after 5s
            herdr_saw_report.append(reported.wait(5))
            return 1, 'timed out'
        self.watch.herdr = herdr
        self.watch.process_ids = lambda: {'kilo': 'kilo'}
        self.watch.launched_with = lambda tool, process_id: ('claude-sonnet-5-5', 'low')
        self.watch.hcom, self.watch.clock, self.watch.sleep = call, fake.clock, fake.sleep
        with mock.patch('sys.stderr', new=io.StringIO()):
            self.watch.main(['--spawner', 'vare', '--tool', 'claude',
                             '--model', 'claude-sonnet-5-5', '--effort', 'low',
                             '--after-id', '99'])
        self.assertEqual(herdr_saw_report, [True])
        self.assertIn('permission: expected bypass permissions on', fake.sent[0][-1])

    def test_agent_launched_in_another_terminal_is_skipped(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        fake.agents = [agent_row('kilo', '%14', preset='tmux')]
        with mock.patch('sys.stderr', new=io.StringIO()) as log:
            self.assertEqual(self.run_watch(fake), 0)
        self.assertEqual(self.watch.herdr.calls, [])
        self.assertIn('launched in tmux, not herdr', log.getvalue())
        self.assertEqual(fake.sent, [])

    def assert_herdr_failure_only_logged(self, herdr):
        fake = FakeHcom(screens=[CLAUDE_AUTO], stop_after=50)
        fake.agents = [agent_row('kilo', 'w1:p1')]
        self.watch.herdr = herdr
        with mock.patch('sys.stderr', new=io.StringIO()) as log:
            self.assertEqual(self.run_watch(fake), 0)
        self.assertIn('tab vare-kilo not set', log.getvalue())
        self.assertEqual(len(fake.sent), 1)
        self.assertIn('permission: expected bypass permissions on', fake.sent[0][-1])

    def test_failed_pane_lookup_is_logged_and_does_not_affect_the_check(self):
        self.assert_herdr_failure_only_logged(FakeHerdr(get_fails=True))

    def test_failed_tab_rename_is_logged_and_does_not_affect_the_check(self):
        self.assert_herdr_failure_only_logged(FakeHerdr(panes={'w1:p1': 'w1:t1'},
                                                        rename_fails=True))

    def test_missing_herdr_command_is_logged_and_does_not_affect_the_check(self):
        self.assert_herdr_failure_only_logged(FakeHerdr(missing=True))

    def test_unparsable_pane_info_is_a_failure(self):
        fake = FakeHcom(screens=[CLAUDE_START], stop_after=50)
        fake.agents = [agent_row('kilo', 'w1:p1')]
        self.watch.herdr = lambda *args: (0, 'not json')
        with mock.patch('sys.stderr', new=io.StringIO()) as log:
            self.assertEqual(self.run_watch(fake), 0)
        self.assertIn('vare-kilo', log.getvalue())
        self.assertEqual(fake.sent, [])


FAILED = {'action': 'launch_failed', 'batch_id': 'b1', 'reason': 'exited_before_ready',
          'detail': 'exited 0s after spawn before ready (exit code 1)\nPTY output:\n'
                    "error: unknown model 'claude-nope'"}


class FailedLaunchTests(unittest.TestCase):
    """A launch hcom recorded as failed, or one that never shows up in `hcom list`, gets its
    Herdr pane closed when nothing runs in it; working launches are never touched."""

    def setUp(self):
        self.state = tempfile.TemporaryDirectory()
        self.addCleanup(self.state.cleanup)
        patcher = mock.patch.dict(os.environ, {'XDG_STATE_HOME': self.state.name})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.watch = load()
        self.watch.LABEL_WAIT, self.watch.LABEL_POLL = 0.05, 0.01
        self.proc = Path(self.state.name) / 'proc'
        self.proc.mkdir()
        self.watch.PROC = self.proc
        self.line_modes = {}
        self.watch.line_mode = lambda pid: self.line_modes.get(int(pid), False)
        self.hcom_dir = Path(self.state.name) / 'hcom'
        for folder in ('launch', 'terminal_ids'):
            (self.hcom_dir / '.tmp' / folder).mkdir(parents=True)
        patcher = mock.patch.dict(os.environ, {'HCOM_DIR': str(self.hcom_dir)})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.herdr = self.watch.herdr = FakeHerdr(panes={'w1:p1': 'w1:t1', 'w1:p2': 'w1:t2'})

    def shell(self, pid, **options):
        fake_process(self.proc, self.herdr, pid, **options)

    def leftover(self, pid=501, pane='w1:p1', name='kilo', **extra):
        self.shell(pid, HERDR_PANE_ID=pane, HCOM_INSTANCE_NAME=name, HCOM_TOOL='claude', **extra)

    def record(self, name='kilo', pane='w1:p1', batch='b1', tool='claude', terminal=True):
        """hcom's launch records: the runner script it keeps and the pane of its process id."""
        process = f'proc-{name}-{batch}-{tool}'
        (self.hcom_dir / '.tmp/launch' / f'{tool}_{name}_4242_{len(batch)}{tool}.sh').write_text(
            f"#!/bin/bash\nexport HCOM_INSTANCE_NAME={name}; export HCOM_LAUNCH_BATCH_ID={batch}; "
            f"export HCOM_PANE_TITLE='x y'; export HCOM_PROCESS_ID={process}; "
            f"export HCOM_TOOL={tool};\nexec hcom pty {tool}\n")
        if terminal:
            (self.hcom_dir / '.tmp/terminal_ids' / process).write_text(pane)

    def run_failed(self, fake):
        fake.batch['ts'] = '1970-01-01T00:16:40'  # Unix time 1000
        self.watch.hcom, self.watch.clock, self.watch.sleep = fake, fake.clock, fake.sleep
        self.watch.process_ids = lambda: {}
        self.watch.launched_with = lambda tool, process_id: None
        with mock.patch('sys.stderr', new=io.StringIO()):
            self.watch.main(['--spawner', 'vare', '--tool', 'claude', '--model', 'claude-nope',
                             '--effort', 'low', '--after-id', '99'])
        return [send[-1] for send in fake.sent]

    def closes(self):
        return [call for call in self.herdr.calls if call[:2] == ('pane', 'close')]

    def test_pane_hcom_listed_for_an_agent_that_failed_at_once_is_closed(self):
        fake = FakeHcom(screens=[], stop_after=0)
        fake.launch_failed, fake.agents = FAILED, [agent_row('kilo', 'w1:p1')]
        self.leftover()
        sent = self.run_failed(fake)
        self.assertEqual(self.closes(), [('pane', 'close', 'w1:p1')])
        self.assertEqual(len(sent), 1)
        self.assertIn('vare-review-kilo (claude) failed to start: exited 0s after spawn before '
                      "ready (exit code 1) / PTY output: / error: unknown model 'claude-nope'",
                      sent[0])
        self.assertIn('Its Herdr pane w1:p1 was closed.', sent[0])

    def test_agent_gone_from_hcom_list_is_found_by_hcoms_launch_records(self):
        fake = FakeHcom(screens=[], stop_after=0)
        fake.launch_failed, fake.agents = FAILED, [agent_row('mona', 'w1:p2')]
        self.record()
        self.record('mona', 'w1:p2', batch='b9')
        self.leftover()
        self.leftover(502, pane='w1:p2', name='mona')
        sent = self.run_failed(fake)
        self.assertEqual(self.closes(), [('pane', 'close', 'w1:p1')])
        self.assertIn('Its Herdr pane w1:p1 was closed.', sent[0])

    def test_launch_records_of_another_batch_or_tool_or_without_a_pane_are_not_used(self):
        fake = FakeHcom(screens=[], stop_after=0)
        fake.launch_failed, fake.agents = FAILED, []
        self.record(batch='b0')                     # same name, launched by another batch
        self.record(pane='w1:p2', tool='codex')     # same name and batch id, other tool
        self.record(pane='w1:p2', batch='b1', terminal=False)  # hcom kept no pane for it
        self.leftover()
        self.leftover(502, pane='w1:p2')
        sent = self.run_failed(fake)
        self.assertEqual(self.closes(), [])
        self.assertIn('No Herdr pane was found for it', sent[0])

    def test_agent_never_listed_within_3_minutes_gets_its_pane_closed(self):
        fake = FakeHcom(screens=[], stop_after=500)
        fake.agents = []
        self.record()
        self.leftover()
        sent = self.run_failed(fake)
        self.assertGreaterEqual(fake.now, self.watch.DEADLINE)
        self.assertEqual(self.closes(), [('pane', 'close', 'w1:p1')])
        self.assertIn('failed to start: it did not show up in hcom list within 180s', sent[0])
        self.assertIn('Its Herdr pane w1:p1 was closed.', sent[0])

    def test_launch_still_running_in_its_pane_is_left_open(self):
        fake = FakeHcom(screens=[], stop_after=500)
        fake.agents = []
        self.record()
        self.leftover(argv=('bash', '/home/u/.hcom/.tmp/launch/hcom_1_2.sh'),
                      HCOM_PROCESS_ID='x', HCOM_LAUNCH_BATCH_ID='b1')
        sent = self.run_failed(fake)
        self.assertEqual(self.closes(), [])
        self.assertIn('Its Herdr pane w1:p1 was not closed: process 501 is not the shell hcom '
                      'left for this agent.', sent[0])

    def test_leftover_shell_with_anything_running_in_it_is_left_open(self):
        for case, extra, why in (
                ('script', {'argv': ('bash', '/tmp/user-work.sh')},
                 '`bash /tmp/user-work.sh` runs in it'),
                ('-c', {'argv': ('bash', '-c', 'make test')}, '`bash -c make test` runs in it'),
                ('busy', {'state': 'R'}, 'its shell (process 501) is busy'),
                ('job', {'children': '777 '}, 'its shell (process 501) is busy'),
                ('read', {'wchan': 'n_tty_read'}, 'its shell (process 501) is busy'),
                ('read -t', {}, 'its shell (process 501) is not waiting at its prompt')):
            with self.subTest(case=case):
                self.setUp()
                if case == 'read -t':  # waits in select like the prompt, in line mode
                    self.line_modes[501] = True
                fake = FakeHcom(screens=[], stop_after=0)
                fake.launch_failed, fake.agents = FAILED, [agent_row('kilo', 'w1:p1')]
                self.leftover(**extra)
                sent = self.run_failed(fake)
                self.assertEqual(self.closes(), [])
                self.assertIn(f'Its Herdr pane w1:p1 was not closed: {why}.', sent[0])

    def test_second_foreground_process_or_user_shell_keeps_the_pane(self):
        for case, add, why in (
                ('two', lambda: self.shell(502, HERDR_PANE_ID='w1:p1'),
                 '2 foreground processes instead of one idle shell'),
                ('user', None, 'process 502 is not the shell hcom left for this agent')):
            with self.subTest(case=case):
                self.setUp()
                fake = FakeHcom(screens=[], stop_after=0)
                fake.launch_failed, fake.agents = FAILED, [agent_row('kilo', 'w1:p1')]
                if add:
                    self.leftover()
                    add()
                else:
                    self.shell(502, HERDR_PANE_ID='w1:p1')
                sent = self.run_failed(fake)
                self.assertEqual(self.closes(), [])
                self.assertIn(f'Its Herdr pane w1:p1 was not closed: {why}.', sent[0])

    def test_pane_also_recorded_for_another_listed_agent_is_left_open(self):
        fake = FakeHcom(screens=[], stop_after=0)
        fake.launch_failed = FAILED
        fake.agents = [agent_row('kilo', 'w1:p1'), agent_row('mona', 'w1:p1')]
        sent = self.run_failed(fake)
        self.assertEqual(self.closes(), [])
        self.assertIn('also recorded for vare-review-mona', sent[0])

    def test_agent_taking_the_pane_while_herdr_answers_keeps_it_open(self):
        fake = FakeHcom(screens=[], stop_after=0)
        fake.launch_failed, fake.agents = FAILED, [agent_row('kilo', 'w1:p1')]
        self.leftover()
        real = self.herdr.__call__

        def herdr(*args):
            if args[:2] == ('pane', 'process-info'):  # someone joins hcom in that pane meanwhile
                fake.agents = [agent_row('kilo', 'w1:p1'), agent_row('mona', 'w1:p1')]
            return real(*args)
        self.watch.herdr = herdr
        sent = self.run_failed(fake)
        self.assertEqual(self.closes(), [])
        self.assertIn('also recorded for vare-review-mona', sent[0])

    def test_agent_launched_in_another_terminal_keeps_its_pane(self):
        fake = FakeHcom(screens=[], stop_after=0)
        fake.launch_failed, fake.agents = FAILED, [agent_row('kilo', '%3', preset='tmux')]
        sent = self.run_failed(fake)
        self.assertEqual(self.closes(), [])
        self.assertIn('launched in tmux, not herdr, so no pane was closed', sent[0])

    def test_working_agent_and_one_that_stops_without_a_failed_launch_keep_their_panes(self):
        for stop_after in (50, 5):
            with self.subTest(stop_after=stop_after):
                self.herdr.calls.clear()
                fake = FakeHcom(screens=[CLAUDE_START], stop_after=stop_after)
                fake.agents = [agent_row('kilo', 'w1:p1')]
                self.leftover(600 + stop_after)
                self.run_failed(fake)
                self.assertEqual([call for call in self.herdr.calls if call[1] != 'get'
                                  and call[0] != 'tab'], [])
                self.assertIn('w1:p1', self.herdr.panes)


@unittest.skipUnless(shutil.which('bash') and Path('/proc/self/wchan').exists(),
                     'needs bash and Linux /proc')
class RealShellTests(unittest.TestCase):
    """idle_leftover on a real interactive bash in a pseudo-terminal."""

    def setUp(self):
        self.watch = load()
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)

    def bash(self):
        pid, fd = pty.fork()
        if pid == 0:
            os.execve(shutil.which('bash'), ['bash', '-i'], {
                'HOME': self.home.name, 'PATH': '/usr/bin:/bin', 'PS1': '$ ',
                'HCOM_INSTANCE_NAME': 'kilo', 'HCOM_TOOL': 'claude', 'HERDR_PANE_ID': 'w1:p1'})

        def stop():
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
            os.close(fd)
        self.addCleanup(stop)
        return pid, fd

    def verdict(self, pid, wanted):
        """idle_leftover's answer once it settles on wanted, or the last one after 5 s."""
        end = time.monotonic() + 5
        while (answer := self.watch.idle_leftover(pid, 'kilo', 'claude')) != wanted:
            if time.monotonic() > end:
                return answer
            time.sleep(0.05)
        return answer

    def test_shell_at_its_prompt_is_idle(self):
        pid, _ = self.bash()
        self.assertIsNone(self.verdict(pid, None))

    def test_shell_waiting_in_read_keeps_its_pane(self):
        # `read -t` waits in select on most kernels (line mode decides); on older ones such as
        # 5.13 its wait channel is not a prompt wait, so it reads as busy. Either keeps the pane.
        for command, whys in ((b'read -r -t 20 answer\n', ('is not waiting at its prompt', 'is busy')),
                              (b'read -r answer\n', ('is busy',))):
            with self.subTest(command=command):
                pid, fd = self.bash()
                self.verdict(pid, None)
                os.write(fd, command)
                wanted = f'its shell (process {pid}) {whys[0]}'
                self.assertIn(self.verdict(pid, wanted), [f'its shell (process {pid}) {why}' for why in whys])


if __name__ == '__main__':
    unittest.main()


class CapacityHcom:
    """One Codex agent's `hcom list` row and screen; records Continue and notices."""

    def __init__(self, transcript, screen=CAPACITY_SCREEN, status='listening'):
        self.transcript, self.screen, self.status = transcript, screen, status
        self.input_text, self.now, self.injected, self.sent = '', 0.0, [], []
        self.inject_fails = self.send_fails = False

    def clock(self):
        return self.now

    def __call__(self, *args, timeout=30):
        if args[0] == 'list':
            return 0, json.dumps({'status': self.status, 'transcript_path': self.transcript})
        if args[:2] == ('term', 'inject'):
            if self.inject_fails:
                return 1, 'inject failed'
            self.injected.append(args)
            return 0, ''
        if args[0] == 'term':
            return 0, json.dumps({'lines': self.screen, 'ready': True,
                                  'prompt_empty': not self.input_text,
                                  'input_text': self.input_text})
        if args[0] == 'send':
            if self.send_fails:
                return 1, 'send failed'
            self.sent.append(args[-1])
            return 0, ''
        raise AssertionError(f'unexpected hcom call {args}')


class CapacityTests(unittest.TestCase):
    def setUp(self):
        self.state = tempfile.TemporaryDirectory()
        self.addCleanup(self.state.cleanup)
        patcher = mock.patch.dict(os.environ, {'XDG_STATE_HOME': self.state.name})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.watch = load()
        self.transcript = Path(self.state.name) / 'codex.jsonl'
        self.transcript.write_text('{"type": "session_meta", "payload": {}}\n')
        self.fake = CapacityHcom(str(self.transcript))
        self.watch.hcom, self.watch.clock = self.fake, self.fake.clock

    def write(self, *records):
        with self.transcript.open('a') as stream:
            stream.write(''.join(json.dumps(record) + '\n' for record in records))

    def step_at(self, seconds):
        self.fake.now = seconds
        self.watch.capacity_step('kilo', 'vare-review-kilo', 'vare')

    def test_one_continue_per_episode_and_one_notice_after_5_minutes(self):
        self.step_at(0)
        self.assertEqual(self.fake.injected,
                         [('term', 'inject', 'vare-review-kilo', 'Continue', '--enter')])
        # The echoed Continue and another capacity error are not agent output.
        self.write(ECHO)
        for seconds in (5, 60, 299):
            self.step_at(seconds)
        self.assertEqual((len(self.fake.injected), self.fake.sent), (1, []))
        self.step_at(300)
        self.assertEqual(len(self.fake.sent), 1)
        self.assertIn('vare-review-kilo (codex) stopped on "Selected model is at capacity"',
                      self.fake.sent[0])
        self.assertIn('Continue was sent 5 minutes ago with no reaction', self.fake.sent[0])
        for seconds in (305, 1500):
            self.step_at(seconds)
        self.assertEqual((len(self.fake.injected), len(self.fake.sent)), (1, 1))

    def test_new_output_ends_the_episode_and_a_new_one_may_send_again(self):
        self.step_at(0)
        self.write(ECHO, REPLY)
        self.fake.screen = RECOVERED_SCREEN
        self.step_at(60)
        self.fake.screen = CAPACITY_SCREEN
        self.step_at(400)
        self.assertEqual(len(self.fake.injected), 2)
        self.assertEqual(self.fake.sent, [])  # the first episode recovered in time

    def test_only_complete_agent_output_ends_the_episode(self):
        tool_call = {'type': 'response_item', 'payload': {
            'type': 'function_call', 'name': 'shell', 'arguments': '{"command": "pwd"}'}}
        error = {'type': 'event_msg', 'payload': {'type': 'error', 'message': CAPACITY}}
        turn = {'type': 'turn_context', 'payload': {'model': 'gpt-6.1-sol'}}
        cases = {'tool call': ([tool_call], '', True),
                 'reply': ([REPLY], '', True),
                 'unfinished last record': ([], '{"type": "response_item", "payload": {"ty', False),
                 'Continue echo': ([ECHO], '', False),
                 'error and turn records': ([error, turn], '', False)}
        for case, (records, tail, ends) in cases.items():
            with self.subTest(case=case):
                self.transcript.write_text('{"type": "session_meta", "payload": {}}\n')
                self.watch.episodes.clear()
                self.fake.injected.clear()
                self.step_at(0)
                self.write(*records)
                with self.transcript.open('a') as stream:
                    stream.write(tail)
                self.step_at(60)
                self.assertEqual(len(self.fake.injected), 2 if ends else 1)

    def test_working_without_output_is_still_the_same_episode(self):
        self.step_at(0)
        self.fake.screen = RECOVERED_SCREEN[:2] + RECOVERED_SCREEN[3:]
        self.step_at(60)
        self.fake.screen = CAPACITY_SCREEN
        self.step_at(120)
        self.assertEqual(len(self.fake.injected), 1)

    def test_text_in_the_input_box_only_notifies(self):
        self.fake.input_text = 'half typed reply'
        self.step_at(0)
        self.assertEqual(self.fake.injected, [])
        self.assertEqual(len(self.fake.sent), 1)
        self.assertIn('Continue was not typed because its input box has text',
                      self.fake.sent[0])
        self.fake.input_text = ''
        for seconds in (60, 400):
            self.step_at(seconds)
        self.assertEqual((self.fake.injected, len(self.fake.sent)), ([], 1))

    def test_text_shown_in_the_prompt_row_still_counts_as_capacity_with_text(self):
        self.fake.input_text = 'half typed reply'
        self.fake.screen = [CAPACITY, '', '› half typed reply', '', *CODEX_SCREEN[1:]]
        self.step_at(0)
        self.assertEqual(self.fake.injected, [])
        self.assertIn('input box has text', self.fake.sent[0])
        # A submitted prompt above the input box still replaces the error.
        self.fake.sent.clear()
        self.watch.episodes.clear()
        self.fake.screen = [CAPACITY, '› older prompt', '', '› half typed reply',
                            *CODEX_SCREEN[1:]]
        self.step_at(10)
        self.assertEqual((self.fake.injected, self.fake.sent), ([], []))

    def hand_over(self, ago, transcript=None):
        """Write the record lat-watch leaves after typing Continue `ago` seconds earlier."""
        handed = Path(self.state.name) / 'hcom-spawn/capacity/vare-review-kilo.continued.json'
        handed.parent.mkdir(parents=True, exist_ok=True)
        handed.write_text(json.dumps({'at': time.time() - ago,
                                      'transcript': transcript or str(self.transcript),
                                      'size': self.transcript.stat().st_size}))
        return handed

    def test_continue_lat_watch_typed_before_coverage_is_not_typed_again(self):
        handed = self.hand_over(120)
        self.write(ECHO)
        self.step_at(0)
        self.assertEqual(self.fake.injected, [])
        self.assertFalse(handed.exists())
        self.step_at(170)
        self.assertEqual(self.fake.sent, [])
        self.step_at(185)  # 5 minutes after lat-watch's Continue
        self.assertEqual(len(self.fake.sent), 1)
        self.assertIn('Continue was sent', self.fake.sent[0])
        # After a reply, the next capacity episode gets its own Continue.
        self.write(REPLY)
        self.step_at(190)
        self.assertEqual(len(self.fake.injected), 1)

    def test_output_after_lat_watchs_continue_ends_that_episode_before_takeover(self):
        self.hand_over(120)
        self.write(ECHO, REPLY)  # recovered, then on capacity again
        self.step_at(0)
        self.assertEqual(len(self.fake.injected), 1)
        self.step_at(299)
        self.assertEqual(self.fake.sent, [])
        self.step_at(300)
        self.assertEqual(len(self.fake.sent), 1)

    def test_record_for_another_transcript_is_ignored(self):
        self.hand_over(120, transcript='/elsewhere/old.jsonl')
        self.step_at(0)
        self.assertEqual(len(self.fake.injected), 1)

    def test_inactive_agent_gets_nothing(self):
        self.fake.status = 'inactive'
        for seconds in (0, 400):
            self.step_at(seconds)
        self.assertEqual((self.fake.injected, self.fake.sent), ([], []))

    def test_agent_going_inactive_after_continue_gets_no_notice(self):
        self.step_at(0)
        self.fake.status = 'inactive'
        for seconds in (120, 300, 600):
            self.step_at(seconds)
        self.assertEqual((len(self.fake.injected), self.fake.sent), (1, []))

    def test_capacity_after_the_launch_prompt_gets_continue(self):
        self.fake.screen = [f'› {PROMPT}', '', CAPACITY, '', *CODEX_SCREEN]
        self.step_at(0)
        self.assertEqual(self.fake.injected,
                         [('term', 'inject', 'vare-review-kilo', 'Continue', '--enter')])

    def test_screen_without_a_current_capacity_error_gets_nothing(self):
        for screen in (CODEX_SCREEN, RECOVERED_SCREEN,
                       [CAPACITY, '■ Quota exceeded. Check your plan.', *CODEX_SCREEN]):
            with self.subTest(screen=screen):
                self.fake.screen = screen
                self.step_at(0)
                self.assertEqual(self.fake.injected, [])

    def test_api_error_is_told_once_per_error_with_nothing_typed(self):
        self.fake.screen = API_ERROR_SCREEN
        for seconds in (0, 5, 400):
            self.step_at(seconds)
        self.assertEqual(self.fake.injected, [])
        self.assertEqual(len(self.fake.sent), 1)
        self.assertIn(f'vare-review-kilo (codex) stopped on an API error: {API_ERROR}',
                      self.fake.sent[0])
        self.assertIn('It was not retried', self.fake.sent[0])
        other = '■ {"type":"error","status":401,"error":{"type":"auth_error"}}'
        self.fake.screen = [API_ERROR, '› Continue', other, '', *CODEX_SCREEN]
        self.step_at(410)
        self.assertEqual(len(self.fake.sent), 2)
        self.assertIn(other, self.fake.sent[1])

    def test_api_error_wrapped_over_rows_is_quoted_whole_and_once_across_widths(self):
        def wrapped(*cuts):  # Codex wraps at spaces and indents the following rows
            words, rows = API_ERROR.split(' '), []
            for start, end in zip((0, *cuts), (*cuts, None)):
                rows.append(('  ' if start else '') + ' '.join(words[start:end]))
            return [*rows, '', *CODEX_SCREEN]
        self.fake.screen = wrapped(4, 9)
        self.step_at(0)
        self.assertIn(API_ERROR, self.fake.sent[0])
        self.fake.screen = wrapped(6)  # the pane was resized
        self.step_at(5)
        self.assertEqual(len(self.fake.sent), 1)

    def test_capacity_and_replaced_api_errors_get_no_api_error_notice(self):
        self.fake.screen = [API_ERROR, CAPACITY, '', *CODEX_SCREEN]
        self.step_at(0)
        self.assertEqual(len(self.fake.injected), 1)  # the capacity error's own Continue
        self.fake.screen = [API_ERROR, '› Continue', '• Picking up the task again.',
                            *CODEX_SCREEN]
        self.step_at(5)
        self.assertEqual(self.fake.sent, [])

    def test_unsupported_model_screen_as_codex_draws_it_is_told_once(self):
        self.fake.screen = UNSUPPORTED_MODEL_SCREEN
        for seconds in (0, 5, 400):
            self.step_at(seconds)
        self.assertEqual(self.fake.injected, [])
        self.assertEqual(len(self.fake.sent), 1)
        self.assertIn('''"message":"The 'gpt-6-fake' model is not supported when using Codex '''
                      '''with a ChatGPT account."''', self.fake.sent[0])

    def test_usage_limit_is_told_once_with_the_reset_time_and_nothing_typed(self):
        self.fake.screen = USAGE_LIMIT_SCREEN
        for seconds in (0, 5, 400):
            self.step_at(seconds)
        self.assertEqual(self.fake.injected, [])
        self.assertEqual(len(self.fake.sent), 1)
        self.assertIn(f'vare-review-kilo (codex) stopped on its usage limit: {USAGE_LIMIT}',
                      self.fake.sent[0])
        self.assertIn('Codex 額度與 CPA 恢復', self.fake.sent[0])
        self.assertIn('troubleshooting.md', self.fake.sent[0])

    def test_usage_limit_with_a_typographic_apostrophe_is_told_once(self):
        self.fake.screen = [USAGE_LIMIT.replace("You've", 'You’ve'), '', *CODEX_SCREEN]
        self.step_at(0)
        self.step_at(5)
        self.assertEqual(len(self.fake.sent), 1)

    def test_usage_limit_wrapped_over_rows_is_quoted_whole_and_once_across_widths(self):
        def wrapped(*cuts):
            words, rows = USAGE_LIMIT.split(' '), []
            for start, end in zip((0, *cuts), (*cuts, None)):
                rows.append(' '.join(words[start:end]))
            return [*rows, '', *CODEX_SCREEN]
        self.fake.screen = wrapped(7, 15)
        self.step_at(0)
        self.assertIn(USAGE_LIMIT, self.fake.sent[0])
        self.fake.screen = wrapped(10)  # the pane was resized
        self.step_at(5)
        self.assertEqual(len(self.fake.sent), 1)

    def test_a_later_usage_limit_with_another_reset_time_is_told_again(self):
        self.fake.screen = USAGE_LIMIT_SCREEN
        self.step_at(0)
        self.fake.screen = [USAGE_LIMIT, '› Continue', USAGE_LIMIT.replace('12:03', '3:45'),
                            '', *CODEX_SCREEN]
        self.step_at(5)
        self.assertEqual(len(self.fake.sent), 2)
        self.assertIn('3:45 AM', self.fake.sent[1])

    def test_replaced_usage_limit_and_capacity_after_it_get_no_usage_notice(self):
        for screen in ([USAGE_LIMIT, '› Continue', '• Picking up the task again.',
                        *CODEX_SCREEN],
                       [USAGE_LIMIT, CAPACITY, '', *CODEX_SCREEN]):
            with self.subTest(screen=screen):
                self.fake.sent.clear()
                self.fake.screen = screen
                self.step_at(0)
                self.assertFalse([text for text in self.fake.sent if 'usage limit' in text])

    def test_failed_api_error_notice_is_retried_on_the_next_check(self):
        self.fake.screen = API_ERROR_SCREEN
        self.fake.send_fails = True
        self.step_at(0)
        self.fake.send_fails = False
        self.step_at(5)
        self.step_at(10)
        self.assertEqual(len(self.fake.sent), 1)

    def test_failed_continue_is_retried_on_the_next_check(self):
        self.fake.inject_fails = True
        self.step_at(0)
        self.fake.inject_fails = False
        self.step_at(5)
        self.assertEqual(len(self.fake.injected), 1)
        self.step_at(300)
        self.assertEqual(self.fake.sent, [])  # counted from the Continue that went through
        self.step_at(305)
        self.assertEqual(len(self.fake.sent), 1)


class CapacityWatchTests(unittest.TestCase):
    """The whole watch: covers its Codex agents until they stop."""

    def setUp(self):
        self.state = tempfile.TemporaryDirectory()
        self.addCleanup(self.state.cleanup)
        patcher = mock.patch.dict(os.environ, {'XDG_STATE_HOME': self.state.name})
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_codex(self, fake):
        watch = load()
        watch.herdr = FakeHerdr()
        watch.LABEL_WAIT, watch.LABEL_POLL = 0.05, 0.01
        watch.hcom, watch.clock, watch.sleep = fake, fake.clock, fake.sleep
        watch.process_ids = lambda: {'kilo': 'kilo'}
        watch.launched_with = lambda tool, process_id: ('gpt-6.1-sol', 'low')
        watch.main(['--spawner', 'vare', '--tool', 'codex', '--model', 'gpt-6.1-sol',
                    '--effort', 'low', '--after-id', '99'])

    def test_codex_agent_on_capacity_gets_one_continue_and_is_covered_until_it_stops(self):
        log = Path(self.state.name) / 'session.jsonl'
        log.write_text(json.dumps({'type': 'turn_context', 'payload': {
            'model': 'gpt-6.1-sol', 'effort': 'low', 'approval_policy': 'never',
            'sandbox_policy': {'type': 'danger-full-access'}}}) + '\n')
        fake = FakeHcom(tool='codex', screens=[CAPACITY_SCREEN], log=str(log), stop_after=400)
        marker = Path(self.state.name) / 'hcom-spawn/capacity/vare-review-kilo.json'
        covered = []
        fake.on_inject = lambda: covered.append(json.loads(marker.read_text()))
        self.run_codex(fake)
        self.assertEqual(fake.injected,
                         [('term', 'inject', 'vare-review-kilo', 'Continue', '--enter')])
        self.assertEqual([record['pid'] for record in covered], [os.getpid()])
        notices = [send[-1] for send in fake.sent if 'Continue was sent' in send[-1]]
        self.assertEqual(len(notices), 1)
        self.assertEqual(fake.sent[0][1], '@vare')
        self.assertFalse(marker.exists())

    def test_agent_ending_before_5_minutes_after_continue_gets_no_notice(self):
        fake = FakeHcom(tool='codex', screens=[CAPACITY_SCREEN], stop_after=200)
        self.run_codex(fake)
        self.assertEqual(len(fake.injected), 1)
        # The stopped agent is released at once; the watch ends with its last agent.
        self.assertEqual([send for send in fake.sent if 'Continue was sent' in send[-1]], [])
        self.assertLess(fake.now, 300)

    def test_codex_agent_stopped_on_an_api_error_is_told_to_the_spawner_once(self):
        fake = FakeHcom(tool='codex', screens=[API_ERROR_SCREEN], stop_after=400)
        self.run_codex(fake)
        notices = [send for send in fake.sent if 'API error' in send[-1]]
        self.assertEqual([send[1] for send in notices], ['@vare'])
        self.assertIn(API_ERROR, notices[0][-1])
        self.assertEqual(fake.injected, [])

    def test_codex_agent_stopped_on_its_usage_limit_is_told_to_the_spawner_once(self):
        fake = FakeHcom(tool='codex', screens=[USAGE_LIMIT_SCREEN], stop_after=400)
        self.run_codex(fake)
        notices = [send for send in fake.sent if 'usage limit' in send[-1]]
        self.assertEqual([send[1] for send in notices], ['@vare'])
        self.assertIn(USAGE_LIMIT, notices[0][-1])
        self.assertEqual(fake.injected, [])

    def test_agent_that_already_ended_gets_nothing(self):
        fake = FakeHcom(tool='codex', screens=[CAPACITY_SCREEN], stop_after=0)
        self.run_codex(fake)
        self.assertEqual(fake.injected, [])
        self.assertEqual([send for send in fake.sent if 'capacity' in send[-1]], [])
        self.assertEqual(list((Path(self.state.name) / 'hcom-spawn/capacity').iterdir()), [])

    def test_claude_agents_are_not_marked_or_checked_for_capacity(self):
        watch = load()
        watch.herdr = FakeHerdr()
        watch.LABEL_WAIT, watch.LABEL_POLL = 0.05, 0.01
        fake = FakeHcom(screens=[CLAUDE_START, CAPACITY_SCREEN], stop_after=400)
        watch.hcom, watch.clock, watch.sleep = fake, fake.clock, fake.sleep
        watch.process_ids = lambda: {'kilo': 'kilo'}
        watch.launched_with = lambda tool, process_id: ('claude-sonnet-5-5', 'low')
        watch.main(['--spawner', 'vare', '--tool', 'claude', '--model', 'claude-sonnet-5-5',
                    '--effort', 'low', '--after-id', '99'])
        self.assertEqual(fake.injected, [])
        self.assertEqual(list((Path(self.state.name) / 'hcom-spawn/capacity').iterdir()), [])
