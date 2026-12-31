"""Stall watch timelines through the CLI."""
import contextlib
from contextlib import redirect_stdout, redirect_stderr
from datetime import datetime, timezone
import io
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
sys.path.insert(0, str(SCRIPTS))
import lat
import lat_watch

sys.path.insert(0, str(SCRIPTS.parent / 'herdr-panel'))
import bindings
import board
import questions

RESTORE = lat_watch.restore


class Watch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.watch = self.root / '.lat/v2/watch'
        self.enterContext(patch.dict(os.environ, dict(HOME=tmp.name, XDG_STATE_HOME=tmp.name,
            PATH=tmp.name, CODEX_THREAD_ID='sid', HCOM_INSTANCE_NAME='owner',
            HERDR_PLUGIN_CONFIG_DIR=str(self.root / 'panel')), clear=True))
        self.panes, self.moved, self.herdr_reads = [], {}, []
        self.agents = [dict(name='owner', session_id='sid', tool='codex', status='listening')]
        self.term = dict(ready=True, prompt_empty=True, input_text='', lines=[])
        self.events, self.calls = [], []
        self.reject = False
        self.enterContext(patch('subprocess.run', self.fake))
        # Restoring a watcher starts a real process: WatchRestore covers it with processes of its own.
        self.enterContext(patch('lat_watch.restore'))
        self.record = Path(self.cli('session', 'activate', '--workspace', self.root).strip())
        self.now = datetime.fromisoformat(json.loads(self.record.read_text())['started_at_utc']).timestamp()
        self.enterContext(patch('time.time', lambda: self.now))

    def fake(self, args, **kwargs):
        def called(agents):
            return {a[key] for a in agents for key in ('name', 'base_name') if a.get(key)}
        names = called(self.agents)
        # HCOM acts for the controller only under a name its session holds now.
        mine = called(a for a in self.agents if a['session_id'] == 'sid' or '/brain/sid/' in (a.get('transcript_path') or ''))
        for asked in ([args[-1]] if args[-2:-1] == ['--name'] else []) + (
                [args[args.index('--name') + 1], args[2][1:]] if args[:2] == ['hcom', 'send'] and '--name' in args else []):
            if asked not in names:
                raise subprocess.CalledProcessError(1, args, '', f"Error: Instance '{asked}' not found.")
            if args[1] in ('term', 'send'):
                self.assertIn(asked, mine)
        if args[0] == 'gh':
            self.assertEqual(args, ['gh', 'issue', 'view', '1', '--json', 'body,state,labels,title'])
            out = '{"body":"- [ ] test"}'
        elif args[:3] == ['hcom', 'list', '--json'] and (args[3:4], len(args)) in (([], 3), (['--name'], 5)):
            out = json.dumps(self.agents)
        elif args[:2] == ['hcom', 'events']:
            self.assertEqual(args[-3:-1], ['--full', '--name'])
            self.assertIn(args[-1], names)
            self.assertIn(args[2:4], (['--type', 'message'], ['--sql', args[3]]))
            if args[2] == '--sql':
                self.assertEqual(args[4:-3], ['--last', '1'])
                self.assertIn(args[3], {
                    f"json_extract(data, '$.session') = '{a['session_id'] or 'sid'}' AND "
                    "COALESCE(json_extract(data, '$.context'),'') NOT LIKE 'deliver:%'" for a in self.agents})
            else:
                if args[4] == '--sql':
                    self.assertEqual(len(args[4:-3]), 2)
                    self.assertRegex(args[5], '^id > [0-9]+$')
                else:
                    self.assertEqual(args[4:-3], ['--last', '1'])
            out = '\n'.join(map(json.dumps, self.events))
        elif args[:2] == ['hcom', 'send'] and args[4] == 'lat-panel':
            self.assertEqual(args[3:-1], ['--from', 'lat-panel', '--intent', 'inform', '--json', '--'])
            target = next((a for a in self.agents if args[2] in ('@' + a['name'], f"@{a.get('base_name')}")), None)
            if not target:
                return subprocess.CompletedProcess(args, 1, '', f'Error: No active agent for {args[2]}')
            target['unread_count'] = target.get('unread_count', 0) + 1
            out = json.dumps(dict(delivered_to=[target['name']]))
        elif args[:2] == ['herdr', 'pane']:
            return self.fake_pane(args)
        elif args[:2] == ['hcom', 'term'] and args[2] != 'inject':
            self.assertIn(args[2], names)
            self.assertEqual(args[3:-1], ['--json', '--name'])
            if getattr(self, 'change_prompt', False):
                self.change_prompt = False
                out = json.dumps(self.term)
                self.term['input_text'] = 'draft'
                return subprocess.CompletedProcess(args, 0, out)
            out = json.dumps(self.term)
        elif args == ['git', '-C', str(self.root), 'rev-parse', '--show-toplevel']:
            return subprocess.CompletedProcess(args, 128, '', 'not a git repository')
        else:
            if args[:3] == ['hcom', 'term', 'inject']:
                self.assertIn(args[3], names)
                self.assertTrue(args[4])
                self.assertEqual(args[5:-1], ['--enter', '--name'])
            elif args[:2] == ['hcom', 'send']:
                self.assertIn(args[4], ('inform', 'request'))
                self.assertIn(args[6], ('lat-watch', 'lat-ask'))
                self.assertEqual(args[2:-1], [args[2], '--intent', args[4], '--from', args[6],
                                             '--name', args[2][1:], '--'])
                self.assertTrue(args[-1])
            else:
                self.assertEqual(args[:3], ['herdr', 'notification', 'show'])
                self.assertEqual(args[4:], ['--sound', 'request'])
            self.calls.append(args)
            if self.reject:
                raise subprocess.CalledProcessError(1, args)
            out = ''
        return subprocess.CompletedProcess(args, 0, out)

    def fake_pane(self, args):
        """Herdr 0.9.5: a move gives the pane a new ID, `list` shows only that one and `get`
        still finds the pane by its old ID."""
        self.herdr_reads.append(args[1:])
        if self.panes is None:
            return subprocess.CompletedProcess(args, 1, '', 'cannot connect to herdr')
        if args[2:] == ['list']:
            result = dict(panes=self.panes, type='pane_list')
        else:
            self.assertEqual((args[2], len(args)), ('get', 4))
            pane = next((p for p in self.panes if p['pane_id'] == self.moved.get(args[3], args[3])), None)
            if not pane:
                error = dict(code='pane_not_found', message=f'pane {args[3]} not found')
                return subprocess.CompletedProcess(args, 1, json.dumps(dict(error=error, id='cli:pane:get')), '')
            result = dict(pane=pane, type='pane_info')
        return subprocess.CompletedProcess(args, 0, json.dumps(dict(id='cli:pane:' + args[2], result=result)), '')

    def cli(self, *args, fail=False):
        out, err = io.StringIO(), io.StringIO()
        if args[0] == 'ledger' and self.record.name.startswith('agy-'):
            args += ('--client', 'agy')
        with patch.object(sys, 'argv', ['lat.py', *map(str, args)]), redirect_stdout(out), redirect_stderr(err):
            if fail:
                with self.assertRaises(SystemExit):
                    lat.main()
            else:
                lat.main()
        return err.getvalue() if fail else out.getvalue()

    def tick(self, seconds=0):
        self.now += seconds
        self.calls = []
        self.cli('watch', 'run', '--workspace', self.root, '--orchestrator', 'owner', '--once')
        return [a[1:] for a in self.calls]

    def client(self, client):
        """Run the controller's session in this client."""
        record = json.loads(self.record.read_text())
        self.record.unlink()
        self.record = self.record.with_name(f'{client}-sid.json')
        self.record.write_text(json.dumps(dict(record, client=client)))
        self.agents[0]['tool'] = client

    def dispatched(self):
        """Give the round one closed row."""
        self.cli('ledger', 'add', '--ticket', '1', '--stage', 'other')
        self.cli('ledger', 'cancel', '1', '--reason', 'finished')

    def test_controller_without_a_dispatch_is_not_nudged_while_the_user_thinks(self):
        for _ in range(4):
            self.assertEqual(self.tick(1200), [])
        self.declare('alarm', '--after', '2')
        self.assertEqual(self.tick(60), [])
        self.assertIn('Alarm: resume work', self.tick(60)[0][3])

    def test_idle_nudged_once_after_ten_minutes_then_user_notified(self):
        self.dispatched()
        self.assertEqual(self.tick(), [])
        self.assertEqual(self.tick(599), [])
        self.assertEqual(self.tick(1)[0][:3], ['term', 'inject', 'owner'])
        self.assertEqual(self.tick(599), [])
        self.assertEqual([a[0] for a in self.tick(1)], ['send', 'notification'])
        self.assertEqual(self.tick(600), [])
        event = json.loads((self.watch / 'owner/nudges.jsonl').read_text())
        self.assertAlmostEqual(event['at'], self.now - 1200)
        self.assertEqual(event['nudges'], ['nudge'])


    def declare(self, kind, *args, **kwargs):
        return self.cli('watch', kind, '--agent', 'owner', '--reason', 'resume work',
                        '--workspace', self.root, *args, **kwargs)

    def status(self):
        return json.loads(self.cli('watch', 'status', '--workspace', self.root, '--orchestrator', 'owner'))

    def worker(self, *args):
        self.agents.append(dict(name='tag-worker', base_name='worker', session_id='worker-id',
                                tool='codex', status='listening', tag='tag'))
        self.cli('ledger', 'add', '--ticket', '1', '--stage', 'other', *args)

    def test_wait_until_all_answered_and_no_self_wait(self):
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        self.tick()
        decision = self.root / '.lat/decisions/D1.md'
        decision.parent.mkdir()
        decision.write_text('- status: pending\n- session: sid\n')
        self.declare('wait', '--for', 'owner', fail=True)
        self.declare('wait', '--for-pending', '--for-my-agents', '--json')
        self.assertEqual(self.status()['waits'][0]['target'], 'tag-worker')
        self.assertFalse(any(a[2] == 'owner' for a in self.tick(600)))
        self.events = [dict(type='message', id=2, data={'from': 'tag-worker', 'delivered_to': ['owner']})]
        self.tick(1)
        self.assertEqual(self.status()['waits'][0]['target'], 'D1')
        decision.write_text('- status: answered\n- session: sid\n')
        self.tick(1)
        self.assertEqual(self.status()['waits'], [])

    def test_alarm_busy_retry_and_drop_protection(self):
        self.tick()
        self.declare('alarm', '--after', '2')
        self.declare('wait', '--for', 'worker', fail=True)
        self.assertEqual(self.tick(119), [])
        self.term['input_text'] = 'draft'
        self.assertEqual(self.tick(1), [])
        self.term['input_text'] = ''
        self.reject = True
        self.assertEqual(self.tick(1)[0][1], 'inject')
        self.reject = False
        self.assertIn('resume work', self.tick(1)[0][3])
        self.assertEqual(self.status()['waits'], [])
        self.assertEqual(self.tick(1), [])
        self.declare('alarm', '--file', self.root / 'ready', '--timeout', '5')
        self.declare('wait', '--drop-alarm', '--for', 'worker', '--minutes', '1')
        self.assertEqual(self.tick(60)[0][1], 'inject')

    def test_worker_event_restart_then_escalate_to_owner_then_user(self):
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        self.declare('wait', '--for', 'worker')
        self.tick()
        self.events = [dict(id=5, data=dict(session='worker-id'))]
        self.assertEqual(self.tick(590), [])
        self.events.append(dict(id=6, data=dict(session='other')))
        self.assertEqual(self.tick(599), [])
        self.assertEqual(self.tick(1)[0][:3], ['term', 'inject', 'tag-worker'])
        self.assertEqual(self.tick(600)[0][:4], ['send', '@owner', '--intent', 'request'])
        self.assertEqual([a[0] for a in self.tick(600)], ['send', 'notification'])
        self.assertEqual(self.tick(60), [])

    def agy_owner(self):
        """An idle agy controller as hcom shows it: its empty input box holds a greyed hint."""
        self.record.unlink()
        self.enterContext(patch.dict(os.environ, ANTIGRAVITY_CONVERSATION_ID='sid'))
        with patch('lat_watch.ensure_running') as started:
            self.record = Path(self.cli('session', 'activate', '--client', 'agy', '--workspace', self.root).strip())
        self.assertEqual(started.call_args.args[0]['agent'], 'owner')  # Nothing else wakes an idle agy.
        self.agents[0].update(tool='antigravity', session_id=None, unread_count=0,
                              transcript_path=str(self.root / 'brain/sid/.system_generated/logs/transcript_full.jsonl'))
        hint = 'Auto mode: edits & safe commands auto-approved ...'
        self.term = dict(ready=False, prompt_empty=False, input_text=hint, cursor=[1, 2],
                         lines=['────', f'> {hint}', '────'])

    def test_agy_wait_satisfies_the_stop_check(self):
        self.agy_owner()
        self.tick()
        self.declare('alarm', '--after', '2')
        stop = json.dumps(dict(hook_event_name='Stop', session_id='sid', last_assistant_message='NO REPLY: 等鬧鐘'))
        with patch('sys.stdin', io.TextIOWrapper(io.BytesIO(stop.encode()))):
            self.assertEqual(self.cli('session', 'hook', '--client', 'agy'), '')

    def test_idle_agy_is_woken_for_unread_messages_and_never_over_a_draft(self):
        self.agy_owner()
        self.assertEqual(self.tick(), [])
        self.agents[0]['unread_count'] = 1
        self.assertEqual(self.tick(60), [['term', 'inject', 'owner', '<hcom>', '--enter', '--name', 'owner']])
        self.assertNotIn('failure', self.status())
        self.assertEqual(self.tick(60), [])  # Once; again only when five minutes did not help.
        self.agents[0].update(status='blocked', status_context='launch_blocked')  # Left over from its start.
        self.assertEqual(self.tick(240)[0][3], '<hcom>')
        self.agents[0].update(status='blocked', status_context='tool:run_command')
        self.assertEqual(self.tick(300), [])
        self.agents[0].update(status='listening', status_context='')
        for change in (dict(cursor=[1, 7], input_text='draft'), dict(cursor=[0, 2]), dict(cursor=None)):
            with self.subTest(change), patch.dict(self.term, change):
                self.assertEqual(self.tick(300), [])
        self.agents[0]['status'] = 'active'
        self.assertEqual(self.tick(300), [])
        self.agents[0].update(status='listening', unread_count=0)
        self.assertEqual(self.tick(300), [])
        self.declare('alarm', '--after', '1')
        self.assertIn('Alarm', self.tick(60)[0][3])

    def test_captured_agy_quota_panel_blocks_wakes_even_with_a_false_empty_hint(self):
        self.agy_owner()
        self.tick()
        self.agents[0]['unread_count'] = 1
        self.term = dict(cursor=[4, 2], ready=True, prompt_empty=True, input_text='', lines=[
            '─' * 60, 'Antigravity CLI  quota limit reached', 'Quota limit reached  (Google AI Pro)', '',
            '> Upgrade to AI Ultra', '  You can upgrade to a Google AI Ultra plan to receive',
            '  higher rate limits.', '  Add AI credits', '  Purchase top-up credits in your browser',
            '  Switch model', '  Continue with another available model (/model)', '  Not now',
            '  Wait until quota resets tomorrow at 8:20 PM', '',
            'Keyboard: ↑/↓ Navigate  enter Select  esc Close', '',
            'Gemini Neon H · ~/work(bypass) · Ctx 34W · 5h 57%',
        ])
        self.assertEqual(self.tick(60), [])
        self.assertEqual(self.tick(600), [])
        self.term.update(lines=self.term['lines'][2:], cursor=[2, 2])
        self.assertEqual(self.tick(600), [])

    def test_agy_wake_shares_live_board_claim_but_ignores_dead_owner(self):
        self.agy_owner()
        self.tick()
        self.agents[0]['unread_count'] = 1
        claims = self.root / 'lat/hcom-paused/agy-input'
        claims.mkdir(parents=True)
        path = claims / 'sid-123-456-message-terminal'
        owner = dict(pid=os.getpid(), ticks=lat_watch.process_start(os.getpid()))
        path.write_text(json.dumps(dict(id='board', owner=owner, stage='reserved', unknownAt=None)))
        self.assertEqual(self.tick(60), [])
        self.assertNotIn('failure', self.status())
        owner['ticks'] += 1
        path.write_text(json.dumps(dict(id='board', owner=owner, stage='sending', unknownAt=None)))
        self.assertEqual(self.tick(60), [['term', 'inject', 'owner', '<hcom>', '--enter', '--name', 'owner']])
        receipts = [json.loads(p.read_text()) for p in claims.glob('sid-*-message-terminal') if p != path]
        self.assertEqual(len(receipts), 1)
        self.assertIn('settledAt', receipts[0])

    def renamed(self, taken=False):
        """Stop the agy controller and resume its session as `renamed`; a stranger may hold its old name."""
        self.agy_owner()
        self.tick()
        controller = self.agents.pop()
        self.tick(60)
        # hcom keeps a stopped entry of the same conversation for a while.
        self.agents = [dict(controller, name='between', status='inactive'), dict(controller, name='renamed')]
        if taken:
            self.agents.insert(0, dict(name='owner', session_id='stranger', tool='antigravity', status='listening',
                                       unread_count=3, transcript_path=str(self.root / 'brain/stranger/t.jsonl')))
        return self.agents[-1]

    def test_agy_resumed_under_another_name_is_woken_for_an_answer(self):
        for taken in (False, True):
            with self.subTest(taken=taken):
                self.setUp()
                controller = self.renamed(taken)
                self.assertEqual(self.tick(60), [])
                self.assertNotIn('failure', self.status())
                self.assertEqual(self.status()['checked'], self.now)
                controller['unread_count'] = 1
                self.assertEqual(self.tick(60), [['term', 'inject', 'renamed', '<hcom>', '--enter', '--name', 'renamed']])
                self.assertTrue((self.watch / 'owner/state.json').exists())
                self.assertFalse((self.watch / 'renamed/state.json').exists())

    def test_answer_lands_with_the_resumed_agy_and_its_unread_message_wakes_it(self):
        for taken in (False, True):
            with self.subTest(taken=taken):
                self.setUp()
                controller = self.renamed(taken)
                bindings.bind_controller('owner', 'agy', 'sid', self.root, 'w', 't', 'p')
                file = self.root / '.lat/questions/owner.md'
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text('## Why?\nQ1 · r1 · 待答\n\nSay.\n\n答覆：\n\n- [ ] 送出\n')
                (self.root / '.lat/decisions').mkdir(exist_ok=True)
                (self.root / '.lat/decisions/Q1.md').write_text('- status: pending\n- version: r1\n- session: sid\n')
                section, = questions.parse_questions(file.read_text())
                away = [a for a in self.agents if a['name'] == 'owner']
                here, self.agents = self.agents, away
                before = [a['unread_count'] for a in away]
                result = board.answer_and_notify(
                    file, 'Q1', 1, questions.question_section_sha256(section), text='Because')
                self.assertEqual((result['status'], result['notified']), ('submitted', False))
                self.assertIn('No active agent for @owner', result['reason'])
                self.agents = here
                self.assertEqual(self.tick(60), [])  # Nothing unread yet, so nothing to wake it for.
                self.assertEqual(board.notify_controller(file), dict(status='delivered'))
                self.assertEqual(controller['unread_count'], 1)
                self.assertEqual([a['unread_count'] for a in away], before)
                self.assertEqual(self.tick(60), [['term', 'inject', 'renamed', '<hcom>', '--enter', '--name', 'renamed']])

    def test_pause_of_the_same_session_id_in_another_client_does_not_silence_a_wake(self):
        self.agy_owner()
        self.tick()
        self.agents[0]['unread_count'] = 1
        folder = self.root / 'lat/hcom-paused'
        folder.mkdir(parents=True)
        pause = dict(session_id='sid', hcom_name='foreign', client='claude', pane=None, paused_at='2026-12-13T00:00:00Z')
        (folder / 'sid.json').write_text(json.dumps(pause))
        self.assertEqual(self.tick(60)[0][3], '<hcom>')
        (folder / 'sid.json').write_text(json.dumps(dict(pause, client='agy')))
        self.assertEqual(self.tick(600), [])

    def test_agy_away_for_hours_is_still_woken_once_it_is_back(self):
        # agy reports no resume, so nothing would start another watcher before its first prompt.
        controller = self.renamed()
        back, self.agents = self.agents, []
        self.tick(60)
        self.tick(7200)
        self.assertTrue(self.status()['running'])
        self.agents, controller['unread_count'] = back, 1
        self.assertEqual(self.tick(60)[0][2:4], ['renamed', '<hcom>'])

    def test_renamed_controller_keeps_its_waits_alarms_and_stall_notices(self):
        for taken in (False, True):
            with self.subTest(taken=taken):
                self.setUp()
                self.renamed(taken)
                self.worker('--agent', 'tag-worker')
                self.cli('ledger', 'start', '1', '--by', 'tag-worker', '--eta', '+9h')
                self.tick(60)
                self.cli('watch', 'wait', '--workspace', self.root, '--agent', 'renamed', '--for', 'worker',
                         '--reason', 'resume work')
                self.assertEqual(self.mine()[0]['target'], 'tag-worker')
                if taken:  # A reply to the stranger is not a reply to the controller.
                    self.msg(2, 'tag-worker', 'request', 'owner')
                    self.tick(1)
                    self.assertEqual(len(self.mine()), 1)
                self.msg(3, 'tag-worker', 'request', 'renamed')
                self.tick(1)
                self.assertEqual(self.mine(), [])
                self.cli('watch', 'alarm', '--workspace', self.root, '--agent', 'renamed', '--after', '1',
                         '--reason', 'resume work')
                self.assertEqual(self.tick(60)[0][:4],
                                 ['term', 'inject', 'renamed', '[lat-watch] Alarm: resume work'])
                self.agents = [a for a in self.agents if a['name'] != 'tag-worker']
                self.tick(60)
                self.assertIn(['send', '@renamed', '--intent', 'request'], [c[:4] for c in self.tick(60)])

    def test_settled_card_reaches_the_renamed_controller(self):
        self.renamed(taken=True)
        card = self.root / '.lat/decisions/D1.md'
        card.parent.mkdir(exist_ok=True)
        card.write_text('# D1 Pick\n\n- status: advisor-resolved\n- session: sid\n- version: r1\n- question: Pick\n'
                        '- label-card: x\n- settled-by: advisors\n- choice: A\n- delivery: r1\n')
        self.assertEqual([c[:2] + c[4:6] for c in self.tick(60)], [['send', '@renamed', '--from', 'lat-ask']])
        self.assertNotIn('- delivery:', card.read_text())

    def test_stranger_under_the_old_name_is_never_the_controller(self):
        self.renamed(taken=True)
        self.declare('alarm', '--after', '1', fail=True)  # Declared by the stranger, as `owner`.
        self.agents = self.agents[:1]
        self.agents[0]['session_id'] = 'stranger'
        self.assertEqual(self.tick(600), [])
        self.assertEqual(self.status()['failure'], 'Controller HCOM session mismatch')
        self.agents.append(dict(name='same-id', session_id='sid', tool='claude', status='listening', unread_count=1))
        self.assertEqual(self.tick(600), [])  # The same session ID in another client is another conversation.

    def test_pause_of_the_stranger_does_not_silence_the_renamed_controller(self):
        self.renamed(taken=True)['unread_count'] = 1
        folder = self.root / 'lat/hcom-paused'
        folder.mkdir(parents=True)
        (folder / 'stranger.json').write_text(json.dumps(dict(session_id='stranger', hcom_name='owner',
            client='agy', pane=None, paused_at='2026-12-13T00:00:00Z')))
        self.assertEqual(self.tick(60)[0][2:4], ['renamed', '<hcom>'])

    def test_agy_watcher_requires_matching_session_identity(self):
        self.agy_owner()
        self.agents[0]['unread_count'] = 1
        for change, failure in (
            (dict(transcript_path=str(self.root / 'brain/old-sid/transcript_full.jsonl')),
             'Controller HCOM session mismatch'),
            (dict(session_id='old-sid'), 'Controller HCOM session mismatch'),
            (dict(transcript_path=None), 'Controller agy session ID unavailable'),
        ):
            with self.subTest(change), patch.dict(self.agents[0], change):
                self.assertEqual(self.tick(), [])
                self.assertEqual(self.status()['failure'], failure)
        self.assertEqual(self.tick()[0][3], '<hcom>')
        self.assertNotIn('failure', self.status())

    def test_ledger_deadline_even_while_active_and_busy(self):
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker', '--eta', '+1m')
        self.agents[1]['status'] = 'active'
        self.term['ready'] = False
        self.tick()
        self.assertEqual(self.tick(61), [])
        self.assertFalse(any('deadline' in a[-1] for a in self.tick(3598)))
        calls = self.tick(2)
        self.assertTrue(any('deadline' in a[-1] and 'tag-worker' in a[-1] for a in calls))
        self.assertEqual(self.tick(599), [])
        self.assertEqual([a[0] for a in self.tick(1)], ['send', 'notification'])
        self.assertEqual(self.tick(600), [])

    def test_unstarted_tag_and_estimate_reminders_retry_without_duplicate(self):
        self.worker('--tag', 'tag')
        self.declare('wait', '--for', 'worker')
        self.tick()
        self.reject = True
        self.assertIn('start', self.tick(601)[0][3])
        self.reject = False
        self.assertIn('start', self.tick(1)[0][3])
        self.assertEqual(self.tick(1), [])
        self.cli('ledger', 'start', '1', '--by', 'tag-worker', '--eta', '+1m')
        self.assertIn('estimate', self.tick(1)[0][3])
        self.assertEqual(self.tick(1), [])

    def test_blocked_busy_and_stale_active(self):
        self.dispatched()
        self.agents[0]['status'] = 'blocked'
        self.tick()
        self.assertIn('approval', self.tick(600)[0][-1])
        self.assertEqual(self.tick(1), [])
        self.agents[0]['status'] = 'active'
        self.term['ready'] = False
        self.tick()
        self.assertIn('running', self.tick(1200)[0][-1])
        self.term['ready'] = True
        self.tick()
        self.assertEqual(self.tick(1199), [])
        self.assertEqual(self.tick(1)[0][1], 'inject')

    def test_unrecognized_screen_is_shown_to_the_controller_and_a_draft_is_not(self):
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        self.declare('wait', '--for', 'tag-worker')
        self.term = dict(ready=False, prompt_empty=None, input_text=None,
                         lines=['old output', '', 'Autocompact at 400k?', '> 1. Yes', '  2. No'])
        self.tick()
        self.assertEqual(self.tick(599), [])
        notice, = self.tick(1)
        self.assertEqual(notice[:4], ['send', '@owner', '--intent', 'request'])
        self.assertIn('tag-worker: Not ready on an unrecognized screen: old output | Autocompact at 400k? | > 1. Yes | 2. No',
                      notice[-1])
        self.assertEqual(self.tick(1200), [])
        self.term = dict(ready=True, prompt_empty=False, input_text='half a sentence', lines=['> half a sentence'])
        self.tick()
        self.assertEqual(self.tick(1200), [])

    def test_idle_prompts_that_only_read_as_not_ready_are_not_reported_as_stuck_screens(self):
        menu = dict(ready=False, prompt_empty=None, input_text=None, lines=['Pick one', '> 1. Yes'])
        for tool, term in (('claude', dict(ready=False, prompt_empty=True, input_text='', lines=['> ', '1 shell'])),
                           ('claude', {}), ('opencode', menu)):
            with self.subTest(tool=tool, term=term):
                self.setUp()
                self.worker('--agent', 'tag-worker')
                self.agents[-1]['tool'] = tool
                self.cli('ledger', 'start', '1', '--by', 'tag-worker')
                self.declare('wait', '--for', 'tag-worker')
                self.term = term
                self.tick()
                self.assertFalse([a for a in self.tick(1200) if 'unrecognized screen' in a[-1]])

    def test_unread_message_on_an_idle_prompt_is_nudged_after_ten_minutes_even_when_active(self):
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        self.declare('wait', '--for', 'tag-worker')
        self.agents[-1].update(status='active', unread_count=1)
        self.tick()
        self.assertEqual(self.tick(599), [])
        self.assertEqual(self.tick(1)[0][:3], ['term', 'inject', 'tag-worker'])

    def test_login_quota_capacity_and_crash(self):
        self.dispatched()
        self.client('claude')
        self.agents[0]['transcript_path'] = str(self.root / 'missing-claude.jsonl')
        self.term['lines'] = ['Login expired · Please run /login']
        self.assertIn('login', self.tick()[0][-1])
        self.assertEqual(self.tick(1200), [])
        self.term['lines'] = ['Login expired · Please run /login', '● New reply']
        self.assertEqual(self.tick(), [])
        self.assertEqual(self.tick(600)[0][1], 'inject')
        self.client('codex')
        self.term['lines'] = ['■ Quota exceeded']
        self.assertIn('usage-limit', self.tick()[0][-1])
        self.term['lines'] = ['■ Selected model is at capacity']
        self.assertEqual(self.tick()[0][3], 'Continue')
        self.assertEqual(self.tick(299), [])
        self.assertIn('Continue', self.tick(1)[0][-1])
        self.term['lines'] = ['The application panicked (crashed).']
        self.events = [dict(id=2, data=dict(session='sid'))]
        self.assertEqual(self.tick(), [])
        self.assertEqual(self.tick(1199), [])
        self.assertIn('crash', self.tick(1)[0][-1])

    def test_worker_login_from_transcript_is_reported_once_and_recovers(self):
        log = self.root / 'claude.jsonl'
        self.worker('--agent', 'tag-worker')
        self.agents[1].update(tool='claude', transcript_path=str(log))
        self.cli('ledger', 'start', '1', '--by', 'tag-worker', '--eta', '+2h')
        # The API-error marker and content shape come from the #982 transcript.
        error = dict(type='assistant', isApiErrorMessage=True, message=dict(content=[
            dict(type='text', text='Login reached its time limit · Please run /login'),
        ]))
        metadata = dict(type='queue-operation', operation='dequeue')
        log.write_text(json.dumps(error) + '\n' + json.dumps(metadata) + '\n')

        calls = self.tick()
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][:4], ['send', '@owner', '--intent', 'request'])
        self.assertIn('tag-worker: login', calls[0][-1])
        for _ in range(3):
            self.assertFalse(any('tag-worker' in call or 'tag-worker:' in call[-1]
                                 for call in self.tick(1300)))
        self.assertFalse((self.watch / 'tag-worker/nudges.jsonl').exists())

        quoted_error = 'Login reached its time limit · Please run /login'
        reply = f'The fixture reads: `{quoted_error}`'
        with log.open('a') as stream:
            print(json.dumps(dict(type='assistant', message=dict(content=[
                dict(type='text', text=reply),
            ]))), file=stream)
            print(json.dumps(metadata), file=stream)
        self.term['lines'] = [f'● The fixture reads: {quoted_error}', '───', '❯']
        self.assertFalse(any('tag-worker' in call or 'tag-worker:' in call[-1]
                             for call in self.tick()))
        self.assertIn(['term', 'inject', 'tag-worker'],
                      [call[:3] for call in self.tick(600)])

    def test_controller_gone_one_hour_short_absence_resets(self):
        self.tick()
        owner = self.agents.pop()
        self.tick()
        self.tick(3599)
        self.assertTrue(self.status()['running'])
        self.agents.append(owner)
        self.tick(1)
        self.agents.clear()
        self.tick(1)
        self.tick(3600)
        self.assertFalse(self.status()['running'])

    def test_separate_warmer_once_per_expiry_then_alarm_without_warmer(self):
        import runpy
        self.client('claude')
        self.now = 1800000000  # 16:00 in Taipei
        self.tick()
        self.declare('alarm', '--after', '5')
        usage = self.root / 'lat/usage/sid.json'
        usage.parent.mkdir(parents=True)
        usage.write_text(json.dumps(dict(prompt_cache=dict(warm=True, expires_at=self.now + 500))))
        self.assertEqual(self.tick(1), [])
        with patch.object(sys, 'argv', ['keepalive.py', '--workspace', str(self.root),
                                        '--orchestrator', 'owner', '--once']):
            for _ in range(2):
                runpy.run_path(str(SCRIPTS / 'keepalive.py'), run_name='__main__')
        self.assertEqual(len(self.calls), 1)
        self.assertIn('keep-alive', self.calls[0][4])
        self.assertIn('Alarm', self.tick(299)[0][3])

    def test_answer_notice_names_only_commands_that_exist(self):
        import lat_panel
        item = dict(id='D1', revision=1, answer='A', note='', hash='h', recorded=True)
        notice = bindings._notification_message('questions.md', [item], set())
        self.assertIn('Read the answer in .lat/decisions/<ID>.md and act on it', notice)
        source = Path(lat_panel.__file__).read_text()
        for name in re.findall(r'\bquestion ([a-z][a-z-]+)', notice):
            self.assertIn(f'add_parser("{name}"', source)

    def test_pause_and_old_cards_and_rules_are_ignored(self):
        self.dispatched()
        self.tick()
        folder = self.root / 'lat/hcom-paused'
        folder.mkdir(parents=True)
        pause = folder / 'sid.json'
        pause.write_text(json.dumps(dict(session_id='sid', hcom_name='owner', client='codex',
                                         pane=None, paused_at='2026-12-13T00:00:00Z')))
        tasks = self.root / '.lat/tasks'
        tasks.mkdir()
        (tasks / 'example.md').write_text('- orchestrator：owner\n- agent：unknown\n- status：active')
        (self.root / 'SKILL.md').write_text('changed')
        self.assertEqual(self.tick(600), [])
        self.assertEqual(self.tick(3600), [])
        pause.rename(folder / 'resumed')
        self.tick()
        self.assertEqual(self.tick(600)[0][1], 'inject')

    def test_file_pid_timeout_and_expired_undelivered(self):
        self.tick()
        self.declare('alarm', '--pid', '2147483647')
        self.assertIn('Alarm', self.tick(1)[0][3])
        self.declare('alarm', '--file', self.root / 'first', '--timeout', '1')
        (self.root / 'first').touch()
        self.assertIn('Alarm', self.tick(1)[0][3])
        self.declare('alarm', '--file', self.root / 'never', '--timeout', '1')
        self.term['ready'] = False
        self.assertEqual(self.tick(659), [])
        self.assertIn('expired', self.tick(1)[0][-1])
        self.assertEqual(self.status()['waits'], [])

    def test_inactive_authentication_failure_blocks_due_alarm(self):
        self.tick()
        self.declare('alarm', '--after', '1')
        self.agents[0].update(status='inactive', status_context='failure:authentication_failed')
        self.assertIn('login', self.tick(60)[0][-1])
        self.assertEqual(self.tick(1), [])
        self.agents[0].update(status='listening', status_context='')
        self.assertIn('Alarm', self.tick(1)[0][3])

    def test_live_turn_defers_alarm_and_real_work_resets_nudge(self):
        self.dispatched()
        log = self.root / 'turn.jsonl'
        self.agents[0]['transcript_path'] = str(log)
        def append(kind, **data):
            with log.open('a') as stream:
                print(json.dumps(dict(type='event_msg', payload=dict(type=kind, **data))), file=stream)
        append('task_started')
        self.tick()
        self.declare('alarm', '--after', '1')
        self.assertEqual(self.tick(60), [])
        append('task_complete')
        text = self.tick(1)[0][3]
        append('user_message', message=text)
        append('agent_message', message='OK')
        append('task_complete')
        self.assertIn('No progress', self.tick(600)[0][-1])
        append('task_started')
        self.assertEqual(self.tick(1), [])
        append('task_complete')
        self.assertEqual(self.tick(1), [])
        self.assertEqual(self.tick(600)[0][1], 'inject')

    def test_wait_deadline_extends_only_for_recent_target_work(self):
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        self.tick()
        self.declare('wait', '--for', 'worker', '--minutes', '1')
        self.agents[1]['status'] = 'active'
        self.events = [dict(id=4, data=dict(session='worker-id'))]
        self.assertEqual(self.tick(60), [])
        self.assertTrue(any(a[2] == 'owner' and 'expired' in a[3] for a in self.tick(1800)))

    def test_stop_agrees_with_watcher_when_work_runs_past_deadline_or_has_replied(self):
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        self.cli('session', 'duty', '--workspace', self.root, '--text', '測試', '--expected', '已完成')
        self.tick()
        self.declare('wait', '--for', 'worker', '--minutes', '1')
        self.agents[1]['status'] = 'active'
        self.events = [dict(id=4, data=dict(session='worker-id'))]
        self.assertEqual(self.tick(60), [])

        def stop(message, **fields):
            payload = dict(hook_event_name='Stop', session_id='sid', last_assistant_message=message, **fields)
            with patch('sys.stdin', io.TextIOWrapper(io.BytesIO(json.dumps(payload).encode()))):
                return self.cli('session', 'hook', '--client', 'codex')

        for fields in ({}, {'stop_hook_active': True}):
            self.assertEqual(stop('NO REPLY: 等待實作者', **fields), '')
            self.assertIn('An active wait', stop('DONE: 已完成', **fields))
        self.cli('ledger', 'cancel', '1', '--reason', '已完成本次驗證')
        self.msg(5, 'tag-worker', 'inform')
        self.agents[1]['status'] = 'listening'
        for fields in ({}, {'stop_hook_active': True}):
            self.assertEqual(stop('DONE: 已完成', **fields), '')
        self.assertEqual(self.mine()[0]['target'], 'tag-worker')
        self.tick(1)
        self.assertEqual(self.mine(), [])

    def test_missing_worker_notifies_after_two_cycles_and_recovers(self):
        self.worker('--agent', 'tag-worker')
        worker = self.agents.pop()
        self.assertEqual(self.tick(), [])
        self.assertIn('Missing', self.tick(60)[0][-1])
        self.assertEqual(self.tick(60), [])
        self.agents.append(worker)
        self.assertEqual(self.tick(60), [])
        self.agents.pop()
        self.assertEqual(self.tick(60), [])
        self.assertIn('Missing', self.tick(60)[0][-1])

    def test_working_screen_defers_alarm_despite_ready_empty_prompt(self):
        for client, line in [('codex', 'Working (56s • esc to interrupt) · 1 background terminal running'),
                             ('claude', '✻ Working… (56s · esc to interrupt)')]:
            self.client(client)
            self.tick()
            self.declare('alarm', '--after', '1')
            self.term['lines'] = [line]
            self.assertEqual(self.tick(60), [])
            self.term['lines'] = []
            self.assertIn('Alarm', self.tick(1)[0][3])

    def test_typing_after_observation_prevents_submission(self):
        self.dispatched()
        self.tick()
        self.change_prompt = True
        self.assertEqual(self.tick(600), [])
        self.term['input_text'] = ''
        self.assertEqual(self.tick(1)[0][1], 'inject')

    def test_worker_wait_released_by_active_controller_request(self):
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        self.agents[0]['status'] = 'active'
        self.tick()
        self.cli('watch', 'wait', '--workspace', self.root, '--agent', 'worker',
                 '--for', 'owner', '--reason', 'instruction')
        self.events = [dict(id=7, data={'from': 'owner', 'intent': 'inform', 'delivered_to': ['worker']})]
        self.tick()
        self.assertEqual(len(self.status()['waits']), 1)
        self.events.append(dict(id=8, data={'from': 'owner', 'intent': 'request', 'delivered_to': ['worker']}))
        self.tick(1)
        self.assertEqual(self.status()['waits'], [])

    def test_multi_wait_keeps_deadline_and_tagged_controller(self):
        self.agents[0].update(name='group-owner', base_name='owner')
        self.agents.append(dict(name='one', session_id='one', status='listening', tool='codex'))
        self.tick()
        self.declare('wait', '--for', 'one,two', '--minutes', '10')
        self.events = [dict(id=3, data={'from': 'one', 'delivered_to': ['group-owner']})]
        self.tick(540)
        self.assertEqual(self.status()['waits'][0]['target'], 'two')
        self.assertEqual(self.tick(60)[0][:3], ['term', 'inject', 'group-owner'])

    def test_polling_process_follows_fast_reactivation_then_stops(self):
        seen = []
        def between_rounds(seconds):
            self.assertEqual(seconds, 60)
            seen.append(self.status()['ledger'])
            self.assertLessEqual(len(seen), 2)
            current = json.loads(self.record.read_text())
            self.record.write_text(json.dumps(dict(current, status='inactive')))
            if len(seen) == 1:
                self.cli('session', 'activate', '--workspace', self.root)
        with patch('time.sleep', between_rounds):
            self.cli('watch', 'run', '--workspace', self.root, '--orchestrator', 'owner')
        self.assertEqual([Path(p).name for p in seen], ['sid-r1.json', 'sid-r2.json'])
        self.assertFalse(self.status()['running'])


    def break_rounds(self):
        """Every round fails as it did when the installed ledger format moved on (#1087)."""
        self.tick()
        self.enterContext(patch('lat_ledger.read', side_effect=ValueError('No ledger history at x')))

    def notices(self, rounds):
        return [a for _ in range(rounds) for a in self.tick(60) if a[0] == 'send']

    def test_failing_rounds_restart_the_watcher_then_tell_the_controller_once(self):
        self.break_rounds()
        with patch('lat_watch.probe', return_value=None), patch('os.execv') as execv:
            self.assertEqual(self.notices(3), [])
            execv.assert_not_called()
            self.tick(60)
            self.assertEqual(execv.call_args.args[1][1:], [str(SCRIPTS / 'lat.py'), 'watch', 'run', '--workspace',
                                                        str(self.root), '--orchestrator', 'owner', '--once'])
            self.assertEqual(self.notices(3), [])
            sent = self.notices(5)
        execv.assert_called_once()
        self.assertEqual(len(sent), 1)
        self.assertIn('No ledger history at x', sent[0][-1])
        self.assertIn('watch restart', sent[0][-1])

    def test_a_version_that_cannot_start_is_not_switched_to(self):
        self.break_rounds()
        with patch('lat_watch.probe', return_value='SyntaxError: bad'), patch('os.execv') as execv:
            sent = self.notices(10)
        execv.assert_not_called()
        self.assertEqual(len(sent), 1)
        self.assertIn('SyntaxError: bad', sent[0][-1])

    def test_a_good_round_resets_the_failure_count(self):
        self.tick()
        with patch('os.execv') as execv:
            for _ in range(3):
                with patch('lat_ledger.read', side_effect=ImportError('half installed')):
                    self.assertEqual(self.notices(3), [])
                self.tick(60)
        execv.assert_not_called()

    def test_one_agent_failing_neither_restarts_nor_stops_the_others(self):
        self.worker('--agent', 'tag-worker')
        self.tick()
        self.declare('alarm', '--after', '10')
        import lat_watch
        real = lat_watch.observe
        def observe(root, owner, agent, *args, **kwargs):
            if agent == 'tag-worker':
                raise AttributeError('broken worker')
            return real(root, owner, agent, *args, **kwargs)
        with patch('lat_watch.observe', observe), patch('os.execv') as execv:
            self.assertEqual(self.notices(9), [])
            self.assertIn('Alarm: resume work', self.tick(60)[0][3])
        execv.assert_not_called()

    def test_a_round_in_which_every_check_failed_is_a_failed_round(self):
        self.tick()
        checked = self.status()['checked']
        with patch('lat_watch.progress', side_effect=ValueError('hcom events failed')), \
                patch('lat_watch.probe', return_value=None), patch('os.execv') as execv:
            self.assertEqual(self.notices(4), [])
        execv.assert_called_once()
        self.assertEqual(self.status()['checked'], checked)
        self.assertIn('hcom events failed', self.status()['failure'])

    def test_a_process_that_is_no_longer_the_watcher_is_not_signalled(self):
        for found, started in (([4321, None], [7, 7]), ([4321, 4321], [7, 8])):
            with self.subTest(found=found, started=started), \
                    patch('lat_watch.running_watcher', side_effect=found), \
                    patch('lat_watch.process_start', side_effect=started), \
                    patch('lat_watch.probe', return_value=None), patch('lat_watch.ensure_running'), \
                    patch('lat_watch.await_round', return_value=None), \
                    patch('os.kill') as kill:
                RESTORE(json.loads(self.record.read_text()), self.watch, force=True)
                kill.assert_not_called()

    def test_updated_code_is_switched_to_once_it_has_settled_and_starts(self):
        versions = iter(['old', 'old', 'half', 'new', 'new', 'new'])
        import lat_watch
        with patch('lat_watch.fingerprint', lambda: next(versions)), patch('time.sleep'), \
                patch('lat_watch.probe', return_value=None) as probe, \
                patch('os.execv', side_effect=SystemExit) as execv:
            with self.assertRaises(SystemExit):
                self.cli('watch', 'run', '--workspace', self.root, '--orchestrator', 'owner')
        self.assertEqual((execv.call_count, probe.call_count), (1, 1))
        self.assertEqual(next(versions), 'new')  # not while the install was still changing files

    def test_alarm_that_fell_due_while_the_watcher_was_down_is_still_delivered(self):
        self.tick()
        self.declare('alarm', '--after', '1')
        self.assertIn('Alarm: resume work', self.tick(300)[0][3])
        self.declare('alarm', '--after', '1')
        self.assertIn('expired undelivered', self.tick(3600)[0][-1])

    def test_full_controller_alias_and_answered_request_not_replayed(self):
        self.agents[0].update(name='group-owner', base_name='owner', status='active')
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        self.tick()
        self.declare('wait', '--for', 'group-owner', fail=True)
        self.cli('watch', 'wait', '--workspace', self.root, '--agent', 'worker',
                 '--for', 'group-owner,other', '--reason', 'instructions')
        self.assertNotIn('deadline', self.status()['waits'][0])
        self.events = [dict(id=8, data={'from': 'group-owner', 'intent': 'inform', 'delivered_to': ['worker']})]
        self.tick(1)
        self.assertEqual(self.status()['waits'][0]['target'], 'owner')
        self.events.append(dict(id=9, data={'from': 'group-owner', 'intent': 'request', 'delivered_to': ['worker']}))
        self.tick(1)
        self.tick(1)
        self.assertEqual(self.status()['waits'][0]['target'], 'other')

    def msg(self, id, sender, intent, to='owner'):
        self.events.append(dict(id=id, data={'from': sender, 'intent': intent, 'delivered_to': [to]}))

    def mine(self):
        return [w for w in self.status()['waits'] if w['agent'] == 'owner']

    def own_wait(self, kind, *targets):
        args = ('wait', '--for', ','.join(targets)) if kind == 'wait' else ('alarm', '--after', '30')
        self.cli('watch', *args, '--workspace', self.root, '--agent', 'worker', '--reason', 'review')

    def two_targets(self):
        self.agents.append(dict(name='qa', session_id='qa-id', tool='codex', status='active'))
        self.agents.append(dict(name='reviewer', session_id='rev-id', tool='codex', status='listening'))
        self.worker('--agent', 'tag-worker')
        self.agents[-1]['status'] = 'active'
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        self.tick()
        self.declare('wait', '--for', 'qa,tag-worker')

    def test_progress_inform_with_own_wait_is_not_an_answer(self):
        for kind in ('wait', 'alarm'):
            with self.subTest(kind=kind):
                self.setUp()
                self.two_targets()
                self.msg(2, 'qa', 'inform')
                self.agents[1]['status'] = 'listening'
                self.tick(1)
                self.msg(3, 'tag-worker', 'inform')
                self.agents[-1]['status'] = 'listening'
                self.own_wait(kind, 'reviewer')
                for _ in range(2):
                    self.tick(1)
                    wait = self.mine()[0]
                    self.assertEqual(wait['target'], 'tag-worker')
                    self.assertEqual(wait['answered'], ['qa'])
                own = self.watch / 'waits/codex-worker-id.json'
                own.write_text(json.dumps(dict(json.loads(own.read_text()), active=False)))
                self.tick(1)
                self.assertEqual(self.mine()[0]['target'], 'tag-worker')
                self.msg(5, 'tag-worker', 'inform')
                self.tick(1)
                self.assertEqual(self.mine(), [])

    def test_single_target_progress_inform_with_own_wait_holds(self):
        self.agents.append(dict(name='reviewer', session_id='rev-id', tool='codex', status='listening'))
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        self.tick()
        self.declare('wait', '--for', 'tag-worker')
        self.msg(3, 'tag-worker', 'inform')
        self.own_wait('wait', 'reviewer')
        self.tick(1)
        self.assertEqual(len(self.mine()), 1)
        self.msg(4, 'tag-worker', 'request')
        self.tick(1)
        self.assertEqual(self.mine(), [])

    def test_inform_without_own_wait_or_with_wait_on_controller_still_answers(self):
        for targets in ((), ('reviewer', 'owner')):
            with self.subTest(targets=targets):
                self.setUp()
                self.agents.append(dict(name='reviewer', session_id='rev-id', tool='codex', status='listening'))
                self.worker('--agent', 'tag-worker')
                self.cli('ledger', 'start', '1', '--by', 'tag-worker')
                self.tick()
                self.declare('wait', '--for', 'tag-worker')
                self.msg(3, 'tag-worker', 'inform')
                if targets:
                    self.own_wait('wait', *targets)
                self.tick(1)
                self.assertEqual(self.mine(), [])

    def test_tick_between_inform_and_own_wait_still_holds(self):
        for count in (1, 2):
            with self.subTest(count=count):
                self.setUp()
                self.agents.append(dict(name='reviewer', session_id='rev-id', tool='codex', status='listening'))
                self.worker('--agent', 'tag-worker')
                self.agents[-1]['status'] = 'active'
                self.cli('ledger', 'start', '1', '--by', 'tag-worker')
                self.tick()
                self.declare('wait', '--for', 'tag-worker')
                self.msg(3, 'tag-worker', 'inform')
                self.tick(1)
                self.assertEqual(len(self.mine()), 1)
                self.own_wait('wait', 'reviewer')
                self.agents[-1]['status'] = 'listening'
                for _ in range(count):
                    self.tick(1)
                    self.assertEqual(len(self.mine()), 1)
                self.msg(5, 'tag-worker', 'request')
                self.tick(1)
                self.assertEqual(self.mine(), [])

    def test_final_release_records_every_target_as_answered(self):
        self.two_targets()
        self.msg(2, 'qa', 'inform')
        self.agents[1]['status'] = 'listening'
        self.tick(1)
        self.msg(3, 'tag-worker', 'inform')
        self.agents[-1]['status'] = 'listening'
        self.tick(1)
        path = next(p for p in (self.watch / 'waits').glob('*.json') if json.loads(p.read_text())['agent'] == 'owner')
        self.assertEqual(json.loads(path.read_text()).get('answered'), ['qa', 'tag-worker', 'worker'])

    def test_own_wait_on_a_decision_only_does_not_hold(self):
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        self.tick()
        decision = self.root / '.lat/decisions/D1.md'
        decision.parent.mkdir()
        decision.write_text('- status: pending\n- session: sid\n')
        self.declare('wait', '--for', 'tag-worker')
        self.msg(3, 'tag-worker', 'inform')
        self.cli('watch', 'wait', '--workspace', self.root, '--agent', 'worker', '--for', 'D1', '--reason', 'question')
        self.tick(1)
        self.assertEqual(self.mine(), [])

    def test_unreadable_own_wait_file_counts_as_no_wait(self):
        import lat_watch
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        self.tick()
        agents = {a['name']: a for a in self.agents}
        path = self.watch / 'waits/codex-worker-id.json'
        for text in ('', '{broken'):
            with self.subTest(text=text):
                path.write_text(text)
                self.assertFalse(lat_watch.still_working(self.watch, agents, 'tag-worker', 'owner', 3))

    def test_own_wait_registered_before_message_does_not_hold(self):
        self.agents.append(dict(name='reviewer', session_id='rev-id', tool='codex', status='listening'))
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        self.tick()
        self.declare('wait', '--for', 'tag-worker')
        self.own_wait('wait', 'reviewer')
        self.msg(3, 'tag-worker', 'inform')
        self.tick(1)
        self.assertEqual(self.mine(), [])

    def test_pause_by_session_survives_absent_tagged_controller(self):
        self.agents[0].update(name='group-owner', base_name='owner')
        self.tick()
        folder = self.root / 'lat/hcom-paused'
        folder.mkdir(parents=True)
        (folder / 'sid.json').write_text(json.dumps(dict(session_id='sid', hcom_name='group-owner',
            client='codex', pane=None, paused_at='2026-12-13T00:00:00Z')))
        self.agents.clear()
        self.tick(1)
        self.tick(3600)
        self.assertTrue(self.status()['running'])

    def pane(self, workspace, number, sid='sid', agent='codex'):
        pane = dict(pane_id=f'{workspace}:p{number}', tab_id=f'{workspace}:t{number}', workspace_id=workspace,
                    terminal_id='term_1', focused=False, agent_status='idle', revision=1)
        if agent:
            pane['agent'] = agent
        if sid:
            pane['agent_session'] = dict(agent=agent, kind='id', source=f'herdr:{agent}', value=sid)
        return pane

    def bind(self, client='codex', **changes):
        path = self.root / 'panel/bindings.json'
        path.parent.mkdir(exist_ok=True)
        entry = dict(hcom_name='owner', client=client, session_id='sid', workspace=str(self.root),
                     questions_path='q.md', herdr_workspace='w1', herdr_tab='w1:t1', herdr_pane='w1:p1')
        other = dict(entry, hcom_name='other', session_id='other-sid', herdr_pane='w1:p7')
        path.write_text(json.dumps(dict(version=2, bindings={'sid': entry | changes, 'other-sid': other})))
        return entry, other

    def bound(self):
        return json.loads((self.root / 'panel/bindings.json').read_text())['bindings']

    def test_binding_follows_controller_pane_moved_to_another_workspace(self):
        entry, other = self.bind()
        self.panes = [self.pane('w1', 1), self.pane('w1', 7, 'other-sid')]
        def confirmed():
            return datetime.fromtimestamp(self.now, timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')
        self.tick()
        # The entry comes from a version without launch_pane, which always stored the launch IDs.
        entry['launch_pane'] = 'w1:p1'
        self.assertEqual(self.bound(), {'sid': dict(entry, pane_confirmed_at=confirmed()), 'other-sid': other})
        self.panes[0] = self.pane('w2', 5)
        self.tick(60)
        moved = dict(entry, herdr_workspace='w2', herdr_tab='w2:t5', herdr_pane='w2:p5', pane_confirmed_at=confirmed())
        self.assertEqual(self.bound(), {'sid': moved, 'other-sid': other})

    def test_binding_keeps_last_pane_once_the_controller_stopped(self):
        entry, _ = self.bind()
        for agents in ([], [dict(self.agents[0], status='inactive')]):
            with self.subTest(agents=agents):
                self.agents, self.panes = agents, [self.pane('w3', 9)]
                self.tick(1)
                self.assertEqual(self.bound()['sid'], entry)

    def test_binding_unchanged_without_one_certain_pane(self):
        entry, _ = self.bind()
        nested = self.pane('w3', 9)
        for panes in ([], [self.pane('w2', 5), nested], [self.pane('w2', 5, agent=None)],
                      [self.pane('w2', 5, 'unrelated')]):
            with self.subTest(panes=panes):
                self.panes, self.moved = panes, {'w1:p1': 'w2:p5'}
                self.tick(1)
                self.assertEqual(self.bound()['sid'], entry)

    def test_binding_of_agy_follows_the_old_pane_id(self):
        # Herdr reports no agent_session for agy.
        self.agents[0].update(tool='antigravity')
        record = json.loads(self.record.read_text())
        self.record.unlink()
        self.record = self.record.with_name('agy-sid.json')
        self.record.write_text(json.dumps(dict(record, client='agy')))
        self.bind(client='agy')
        self.panes, self.moved = [self.pane('w2', 5, None, 'agy')], {'w1:p1': 'w2:p5'}
        self.tick()
        self.assertEqual(self.bound()['sid']['herdr_pane'], 'w2:p5')

    def test_binding_follows_the_session_after_a_resume_under_another_name(self):
        entry, _ = self.bind()
        transcript = str(self.root / 'brain/sid/.system_generated/logs/transcript_full.jsonl')
        stale = dict(name='between', session_id='', tool='antigravity', status='inactive', transcript_path=transcript)
        for client, agent in (('codex', dict(session_id='sid', tool='codex')),
                              ('claude', dict(session_id='sid', tool='claude')),
                              ('agy', dict(session_id='', tool='antigravity', transcript_path=transcript))):
            with self.subTest(client=client):
                record = json.loads(self.record.read_text())
                self.record.unlink()
                self.record = self.record.with_name(f'{client}-sid.json')
                self.record.write_text(json.dumps(dict(record, client=client)))
                self.bind(client=client)
                self.agents = [stale, dict(agent, name='renamed', status='listening')]
                self.panes = [self.pane('w2', 5, None if client == 'agy' else 'sid', client)]
                self.moved = {'w1:p1': 'w2:p5'}
                self.assertEqual(self.tick(60), [])  # Nothing is typed or sent on the strength of a session.
                self.assertEqual(self.bound()['sid']['herdr_pane'], 'w2:p5')
                self.panes, self.moved = [self.pane('w3', 6, None if client == 'agy' else 'sid', client)], {'w2:p5': 'w3:p6'}
                self.tick(60)
                self.assertEqual(self.bound()['sid']['herdr_pane'], 'w3:p6')
                self.tick(3700)  # A controller that still runs is not given up as missing.
                self.assertTrue(self.status()['running'])
        self.agents[1].update(transcript_path=transcript.replace('/sid/', '/unrelated/'))
        self.panes, self.moved = [self.pane('w4', 7, None, 'agy')], {'w3:p6': 'w4:p7'}
        self.tick(60)
        self.assertEqual(self.bound()['sid']['herdr_pane'], 'w3:p6')

    def test_another_session_under_the_controller_name_does_not_move_the_binding(self):
        entry, _ = self.bind()
        self.agents[0].update(session_id='different')
        self.panes = [self.pane('w2', 5)]
        self.tick()
        self.assertEqual(self.bound()['sid'], entry)

    def test_binding_failure_is_reported_without_stopping_the_watch(self):
        self.dispatched()
        entry, _ = self.bind()
        self.panes = None
        self.tick()
        self.assertIn('cannot connect to herdr', self.status()['binding_failure'])
        self.assertEqual(self.tick(600)[0][:3], ['term', 'inject', 'owner'])
        self.assertEqual(self.bound()['sid'], entry)
        self.panes = [self.pane('w1', 1)]
        self.tick(1)
        self.assertNotIn('binding_failure', self.status())

    def test_controller_without_binding_never_asks_herdr_for_panes(self):
        self.tick()
        self.assertEqual(self.herdr_reads, [])

    def asks(self):
        self.dispatched()
        decision = self.root / '.lat/decisions/D1.md'
        decision.parent.mkdir()
        decision.write_text('- status: pending\n- session: sid\n')
        self.tick()
        return decision

    def test_controller_with_an_open_question_waits_for_the_user_without_a_declared_wait(self):
        decision = self.asks()
        decision.write_text(decision.read_text() + '- version: r1\n')
        self.cli('session', 'duty', '--client', 'codex', '--workspace', self.root,
                 '--text', '測試', '--expected', '測試通過')
        for message in ('DECIDE: D1 r1', 'NO REPLY: 等待 D1'):
            stop = json.dumps(dict(hook_event_name='Stop', session_id='sid', last_assistant_message=message))
            with patch('sys.stdin', io.TextIOWrapper(io.BytesIO(stop.encode()))):
                self.assertEqual(self.cli('session', 'hook', '--client', 'codex'), '')
        for _ in range(3):
            self.assertEqual(self.tick(600), [])
        decision.write_text('- status: answered\n- session: sid\n')
        self.assertEqual(self.tick(600)[0][:3], ['term', 'inject', 'owner'])

    def test_question_left_unanswered_for_half_a_day_no_longer_holds_the_nudge(self):
        decision = self.asks()
        self.assertEqual(self.tick(600), [])
        os.utime(decision, (self.now - 43200, self.now - 43200))
        self.tick()
        self.assertEqual(self.tick(600)[0][:3], ['term', 'inject', 'owner'])

    def test_worker_that_delivered_its_only_row_is_not_watched(self):
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        (self.root / 'report').write_text('result')
        self.cli('ledger', 'done', '1', '--by', 'tag-worker', '--file', 'report')
        self.tick()
        for _ in range(3):  # the controller is chased as before; nothing is about the worker
            self.assertFalse([a for a in self.tick(1200) if 'tag-worker' in ' '.join(a)])

    def test_controller_with_an_open_question_is_still_nudged_for_unread_messages(self):
        self.asks()
        self.agents[0]['unread_count'] = 1
        self.assertEqual(self.tick(600)[0][:3], ['term', 'inject', 'owner'])

    def test_launcher_notice_does_not_cancel_a_wait(self):
        self.worker('--agent', 'tag-worker')
        self.agents[-1]['status'] = 'active'
        self.cli('ledger', 'start', '1', '--by', 'tag-worker')
        self.tick()
        self.declare('wait', '--for', 'tag-worker')
        self.events = [dict(id=2, data={'from': '[hcom-launcher]', 'delivered_to': ['owner']})]
        self.tick(1)
        self.assertEqual(self.mine()[0]['target'], 'tag-worker')
        self.events.append(dict(id=3, data={'from': 'someone', 'delivered_to': ['owner']}))
        self.tick(1)
        self.assertEqual(self.mine(), [])

    def test_deadline_notice_waits_while_the_agent_waits_on_someone_else(self):
        self.worker('--agent', 'tag-worker')
        self.cli('ledger', 'start', '1', '--by', 'tag-worker', '--eta', '+1m')
        self.tick()
        self.own_wait('wait', 'owner')
        self.assertFalse(any('deadline' in a[-1] for a in self.tick(3700)))
        own = self.watch / 'waits/codex-worker-id.json'
        own.write_text(json.dumps(dict(json.loads(own.read_text()), active=False)))
        self.assertTrue(any('deadline' in a[-1] for a in self.tick(1)))



class WatchRestore(unittest.TestCase):
    """Real watcher processes, on a copy of the installed skills in a workspace of their own (#1087)."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        skills = self.root / 'skills'
        ignore = shutil.ignore_patterns('__pycache__', 'tests', 'node_modules')
        for skill in ('lat', 'hcom-spawn'):
            shutil.copytree(SCRIPTS.parents[1] / skill, skills / skill, ignore=ignore)
        self.scripts = skills / 'lat/scripts'
        agents = [dict(name='owner', session_id='sid', tool='codex', status='listening')]
        for tool, body in (('hcom', f"[ \"$1\" = list ] && echo '{json.dumps(agents)}'\nexit 0"),
                           ('herdr', 'exit 1'), ('gh', 'exit 1'), ('git', 'exit 128')):
            (self.root / tool).write_text(f'#!/bin/sh\n{body}\n')
            (self.root / tool).chmod(0o755)
        self.env = dict(HOME=tmp.name, XDG_STATE_HOME=tmp.name, PATH=f'{tmp.name}:/usr/bin:/bin',
                        CODEX_THREAD_ID='sid', HCOM_INSTANCE_NAME='owner',
                        HERDR_PLUGIN_CONFIG_DIR=str(self.root / 'panel'))
        self.folder = self.root / '.lat/v2/watch/owner'
        self.addCleanup(self.stop)
        self.run_cli('session', 'activate', '--workspace', self.root)

    def run_cli(self, *args, check=True):
        result = subprocess.run([sys.executable, self.scripts / 'lat.py', *map(str, args)], env=self.env,
                                capture_output=True, text=True, timeout=150)
        if check:
            self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def watchers(self):
        """This test's own watch processes: their command line names its workspace."""
        found = []
        for entry in Path('/proc').glob('[0-9]*/cmdline'):
            try:
                argv = entry.read_bytes().decode().split('\0')
            except (OSError, UnicodeDecodeError):
                continue
            if str(self.root) in argv and 'run' in argv:
                found.append(int(entry.parent.name))
        return found

    def stop(self):
        for pid in self.watchers():
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)

    def state(self):
        return json.loads((self.folder / 'state.json').read_text())

    def declare(self, check=True):
        return self.run_cli('watch', 'alarm', '--workspace', self.root, '--agent', 'owner',
                            '--after', '30', '--reason', 'later', check=check)

    def age(self, **changes):
        """As a watcher that has failed every round since: its last good one is old."""
        write = dict(self.state(), checked=self.state()['checked'] - 3600, **changes)
        (self.folder / 'state.json').write_text(json.dumps(write))

    def test_a_stale_watcher_is_replaced_before_registering_and_only_one_runs(self):
        self.declare()  # none yet: starts one
        first = self.watchers()
        self.assertEqual(len(first), 1)
        self.assertEqual(os.getsid(first[0]), first[0])  # outlives the client's session
        self.declare()
        self.assertEqual(self.watchers(), first)
        self.age(failure='No ledger history')
        both = [subprocess.Popen([sys.executable, self.scripts / 'lat.py', 'watch', 'wait', '--workspace',
                                  self.root, '--agent', 'owner', '--for', 'other', '--drop-alarm', '--reason', 'r'],
                                 env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
                for _ in range(2)]
        for process in both:
            self.assertEqual(process.wait(150), 0, process.stderr.read())
            process.stderr.close()
        second = self.watchers()
        self.assertEqual(len(second), 1)
        self.assertNotEqual(second, first)
        self.run_cli('watch', 'restart', '--workspace', self.root, '--orchestrator', 'owner')
        self.assertEqual(len(self.watchers()), 1)
        self.assertNotEqual(self.watchers(), second)

    def test_registering_is_refused_with_the_reason_when_the_watcher_cannot_be_restored(self):
        self.declare()
        running = self.watchers()
        self.age()
        (self.scripts / 'lat_stop_card.py').write_text('def broken(:\n')
        result = self.declare(check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('SyntaxError', result.stderr)
        self.assertEqual(self.watchers(), running)  # the old one is not given up for nothing

    def test_a_watcher_started_from_a_venv_switches_after_that_venv_is_gone(self):
        watcher = self.scripts / 'lat_watch.py'
        watcher.write_text(watcher.read_text().replace('time.sleep(60)', 'time.sleep(0.2)'))
        venv = self.root / 'venv'
        subprocess.run([os.path.realpath(sys.executable), '-m', 'venv', '--without-pip', venv], check=True)
        subprocess.Popen([venv / 'bin/python3', self.scripts / 'lat.py', 'watch', 'run', '--workspace', self.root,
                          '--orchestrator', 'owner'], env=self.env, start_new_session=True,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.wait_for(lambda: self.state().get('checked'))
        shutil.rmtree(venv)
        watcher.write_text(watcher.read_text().replace('state.update(running=True,',
                                                       "state.update(version='new', running=True,"))
        self.wait_for(lambda: self.state().get('version') == 'new')

    def wait_for(self, met):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            with contextlib.suppress(FileNotFoundError):
                if met():
                    return
            time.sleep(0.2)
        self.fail('not within 30 seconds')

    def test_an_exec_keeps_the_process_its_arguments_and_its_lock(self):
        watcher = self.scripts / 'lat_watch.py'
        watcher.write_text(watcher.read_text().replace('time.sleep(60)', 'time.sleep(0.2)'))
        self.declare()
        pid = self.watchers()[0]
        argv = Path(f'/proc/{pid}/cmdline').read_bytes()
        watcher.write_text(watcher.read_text().replace('state.update(running=True,',
                                                       "state.update(version='new', running=True,"))
        deadline = time.monotonic() + 60
        while self.state().get('version') != 'new' and time.monotonic() < deadline:
            time.sleep(0.2)
        self.assertEqual(self.state().get('version'), 'new')
        self.assertEqual((self.watchers(), self.state()['pid']), ([pid], pid))
        self.assertEqual(Path(f'/proc/{pid}/cmdline').read_bytes(), argv)
        waits = list((self.root / '.lat/v2/watch/waits').glob('*.json'))
        self.assertTrue(json.loads(waits[0].read_text())['active'])


if __name__ == '__main__':
    unittest.main()
