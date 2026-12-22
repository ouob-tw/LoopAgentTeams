import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/spawn-watch.py'

CLAUDE_START = ['▝▜██████▀  Sonnet 5.5 with low effort · Claude Pro', '❯',
                '  ⏵⏵ bypass permissions on (shift+tab to cycle)      ○ low · /effort']
CODEX_SCREEN = ['› Ask Codex to do anything',
                '  GPT-6.1-Sol low · /tmp/probe  ⚠ 1 warning · f2 to view']
CAPACITY = '■ Selected model is at capacity. Please try a different model.'
CAPACITY_SCREEN = [CAPACITY, '', *CODEX_SCREEN]
API_ERROR = ('■ {"type":"error","status":400,"error":{"type":"invalid_request_error",'
             '"message":"The \'gpt-6.1-sol\' model is not supported when using Codex with a '
             'ChatGPT account.","code":"model_not_found"}}')
API_ERROR_SCREEN = [API_ERROR, '', *CODEX_SCREEN]
USAGE_LIMIT = ("■ You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), "
               'visit https://chatgpt.com/settings/usage to purchase more credits or try again '
               'at Oct 30th, 2026 12:03 AM.')
USAGE_LIMIT_SCREEN = [USAGE_LIMIT, '', *CODEX_SCREEN]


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

    def test_hook_review_notifies_once_without_trusting(self):
        fake = FakeHcom(tool='codex', screens=[['  Hooks need review (9 new or changed)',
                                               '› 1. Trust all']], stop_after=400)
        self.run_codex(fake)
        self.assertEqual([s[1] for s in fake.sent if 'Hooks need review' in s[-1]], ['@vare'])
        self.assertEqual(fake.injected, [])

    def test_hook_review_retries_failed_notice_without_typing(self):
        class FailFirstNotice(FakeHcom):
            def __call__(self, *args, timeout=30):
                if args[0] == 'send' and (args[:-1] != (
                        'send', '@vare', '--intent', 'inform', '--from', 'hcom-spawn', '--') or not args[-1]):
                    raise AssertionError(f'invalid notice: {args}')
                result = super().__call__(*args, timeout=timeout)
                if args[0] == 'send' and 'Hooks need review' in args[-1] and not self.failed:
                    self.failed = True
                    return 1, 'send failed'
                return result

        fake = FailFirstNotice(tool='codex', screens=[['Hooks need review']], stop_after=400)
        fake.failed = False
        self.run_codex(fake)
        notices = [s for s in fake.sent if 'Hooks need review' in s[-1]]
        self.assertTrue(fake.failed)
        self.assertEqual([s[1] for s in notices], ['@vare', '@vare'])
        self.assertEqual(notices[0], notices[1])
        self.assertEqual(fake.injected, [])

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

    def test_codex_login_menu_does_not_send_a_spawn_watch_notice(self):
        login = ['  Choose how you want to use Codex.', '> 1. Sign in with ChatGPT',
                 '  Press enter to continue']
        fake = FakeHcom(tool='codex', screens=[login], stop_after=400)
        self.run_codex(fake)
        self.assertFalse(any('Choose how you want to use Codex.' in send[-1] for send in fake.sent))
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
