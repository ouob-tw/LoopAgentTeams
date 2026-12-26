"""agy-hook.py: agy payloads reach the Claude-format hooks and their answers come back in agy's
format (ouob-tw/LoopAgentTeams-work#945). Payload shapes follow a recorded agy 1.6 session."""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
ADAPTER = HERE / 'scripts/agy-hook.py'
HOST_GUARD = HERE / 'scripts/host-guard.py'
SKILLS = HERE.parent
LAT = SKILLS / 'lat/scripts/lat.py'
BROADCAST = SKILLS / 'hcom-spawn/scripts/block-broadcast.py'

spec = importlib.util.spec_from_file_location('agy_hook', ADAPTER)
agy_hook = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agy_hook)


def agy_payload(event, cwd, **extra):
    return {'conversationId': 'conv-1', 'cwd': str(cwd), 'hookEventName': event,
            'workspacePaths': [str(cwd)], 'modelName': 'gemini-4-neon-low',
            'transcriptPath': str(Path(cwd) / 'transcript_full.jsonl'), **extra}


def tool_call(name, **args):
    return {'toolCall': {'id': 't1', 'name': name, 'args': args}, 'stepIdx': 2}


class Case(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='agy-hook-test-')
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.env = dict(os.environ, HOME=str(self.tmp), XDG_STATE_HOME=str(self.tmp / 'state'),
                        HOST_GUARD_CONFIG=str(self.tmp / 'host-guard.json'))
        for name in ('HCOM_LAUNCHED_BY', 'ANTIGRAVITY_CONVERSATION_ID'):
            self.env.pop(name, None)

    def run_hook(self, payload, script, *args):
        """Run the adapter as agy does; return the JSON it printed."""
        done = subprocess.run([sys.executable, ADAPTER, 'run', str(script), *args],
                              input=json.dumps(payload), text=True, capture_output=True,
                              env=self.env, cwd=self.tmp)
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout)

    def fake(self, body):
        """A Claude-format hook that records its payload and runs body."""
        script = self.tmp / 'fake_hook.py'
        script.write_text('import json, sys\npayload = json.load(sys.stdin)\n'
                          f'open({str(self.tmp / "seen.json")!r}, "w").write(json.dumps(payload))\n'
                          + body)
        return script

    def seen(self):
        return json.loads((self.tmp / 'seen.json').read_text())


class PayloadTests(Case):
    def test_tools_map_to_claude_names_and_inputs(self):
        cases = [
            (tool_call('run_command', CommandLine='ls -la', Cwd='/srv'),
             'Bash', {'command': 'ls -la'}, '/srv'),
            (tool_call('write_file', Path='/w/a.txt', Content='hi', Overwrite=True),
             'Write', {'file_path': '/w/a.txt', 'content': 'hi'}, None),
            (tool_call('write_to_file', TargetFile='/w/b.txt', CodeContent='x'),
             'Write', {'file_path': '/w/b.txt', 'content': 'x'}, None),
            (tool_call('edit_file', Path='/w/a.txt', Target='hi', Replacement='yo'),
             'Edit', {'file_path': '/w/a.txt', 'old_string': 'hi', 'new_string': 'yo'}, None),
            (tool_call('read_file', Path='rel.txt'), 'Read', {'file_path': None}, None),
            (tool_call('view_file', AbsolutePath='/w/.env'), 'Read', {'file_path': '/w/.env'}, None),
            (tool_call('grep_search', SearchPath='/w', Query='key'),
             'Grep', {'path': '/w', 'pattern': 'key', 'output_mode': 'content'}, None),
            (tool_call('list_dir', DirectoryPath='/w'), 'Glob', {'path': '/w', 'pattern': '*'}, None),
            (tool_call('invoke_subagent', Prompt='go'), 'Agent', {'Prompt': 'go'}, None),
            (tool_call('browser_click', Selector='#a'), 'browser_click', {'Selector': '#a'}, None),
        ]
        for agy, name, tool_input, cwd in cases:
            with self.subTest(name=agy['toolCall']['name']):
                payload = agy_hook.claude_payload(agy_payload('PreToolUse', self.tmp, **agy))
                if tool_input.get('file_path', '') is None:
                    tool_input = {'file_path': str(self.tmp / 'rel.txt')}
                self.assertEqual(payload['tool_name'], name)
                self.assertEqual(payload['tool_input'], tool_input)
                self.assertEqual(payload['cwd'], cwd or str(self.tmp))
                self.assertEqual(payload['session_id'], 'conv-1')
                self.assertEqual(payload['hook_event_name'], 'PreToolUse')

    def test_events(self):
        transcript = self.tmp / 'transcript_full.jsonl'
        transcript.write_text('\n'.join(json.dumps(step) for step in [
            {'type': 'USER_INPUT', 'content': 'hi'},
            {'type': 'PLANNER_RESPONSE', 'content': 'first'},
            {'type': 'PLANNER_RESPONSE', 'content': 'DONE: ok', 'tool_calls': []},
            {'type': 'SYSTEM_MESSAGE', 'content': 'later'}]) + '\n')
        stop = agy_hook.claude_payload(agy_payload('Stop', self.tmp, continuationActive=True,
                                                   terminationReason='NO_TOOL_CALL'))
        self.assertEqual((stop['hook_event_name'], stop['stop_hook_active'],
                          stop['last_assistant_message']), ('Stop', True, 'DONE: ok'))
        prompt = agy_hook.claude_payload(agy_payload('PreInvocation', self.tmp, invocationNum=0,
                                                     lastUserInput='/lat go'))
        self.assertEqual((prompt['hook_event_name'], prompt['prompt']), ('UserPromptSubmit', '/lat go'))
        self.assertIsNone(agy_hook.claude_payload(agy_payload('PreInvocation', self.tmp,
                                                              invocationNum=2)))
        self.assertIsNone(agy_hook.claude_payload(agy_payload('PostInvocation', self.tmp)))
        start = agy_hook.claude_payload(agy_payload('SessionStart', self.tmp))
        self.assertEqual((start['hook_event_name'], start['source']), ('SessionStart', 'startup'))
        post = agy_hook.claude_payload(agy_payload('PostToolUse', self.tmp, result='done',
                                                   **tool_call('run_command', CommandLine='ls')))
        self.assertEqual(post['tool_response'], {'output': 'done', 'error': ''})


class AnswerTests(Case):
    def pre(self, body, name='run_command'):
        payload = agy_payload('PreToolUse', self.tmp, **tool_call(name, CommandLine='ls'))
        return self.run_hook(payload, self.fake(body))

    def test_pre_tool_use(self):
        self.assertEqual(self.pre('print("no", file=sys.stderr); sys.exit(2)'),
                         {'decision': 'deny', 'reason': 'no'})
        self.assertEqual(self.seen()['tool_input'], {'command': 'ls'})
        self.assertEqual(self.pre('sys.exit(0)'), {})
        deny = {'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'deny',
                                       'permissionDecisionReason': 'json no'}}
        self.assertEqual(self.pre(f'print(json.dumps({deny!r}))'),
                         {'decision': 'deny', 'reason': 'json no'})
        ask = {'hookSpecificOutput': {'permissionDecision': 'ask', 'permissionDecisionReason': 'sure?'}}
        self.assertEqual(self.pre(f'print(json.dumps({ask!r}))'), {'decision': 'ask', 'reason': 'sure?'})
        allow = {'hookSpecificOutput': {'permissionDecision': 'allow'}}
        self.assertEqual(self.pre(f'print(json.dumps({allow!r}))'), {})  # never skips agy's prompt
        note = {'hookSpecificOutput': {'additionalContext': 'heads up'}}
        self.assertEqual(self.pre(f'print(json.dumps({note!r}))'), {'reason': 'heads up'})

    def test_failures_let_the_call_pass(self):
        self.assertEqual(self.pre('print("boom", file=sys.stderr); sys.exit(1)'), {})
        self.assertEqual(self.pre('raise SystemExit("crash")'), {})
        payload = agy_payload('PreToolUse', self.tmp, **tool_call('run_command', CommandLine='ls'))
        self.assertEqual(self.run_hook(payload, self.tmp / 'missing.py'), {})
        done = subprocess.run([sys.executable, ADAPTER, 'run', str(self.fake(''))], input='not json',
                              text=True, capture_output=True, env=self.env)
        self.assertEqual((done.returncode, json.loads(done.stdout)), (0, {}))
        self.assertEqual(self.run_hook(agy_payload('Stop', self.tmp), self.tmp / 'missing.py'),
                         {'decision': 'allow'})

    def test_post_tool_use_appends_feedback_to_the_result(self):
        payload = agy_payload('PostToolUse', self.tmp, result='Created file.', error='',
                              **tool_call('write_file', Path='/w/a', Content=''))
        note = {'hookSpecificOutput': {'hookEventName': 'PostToolUse', 'additionalContext': 'check .dockerignore'}}
        self.assertEqual(self.run_hook(payload, self.fake(f'print(json.dumps({note!r}))')),
                         {'overwriteResult': 'Created file.\n\ncheck .dockerignore'})
        self.assertEqual(self.run_hook(payload, self.fake('pass')), {})

    def test_stop(self):
        payload = agy_payload('Stop', self.tmp, continuationActive=False)
        self.assertEqual(self.run_hook(payload, self.fake(
            'print(json.dumps({"decision": "block", "reason": "label it"}))')),
            {'decision': 'continue', 'reason': 'label it'})
        self.assertEqual(self.run_hook(payload, self.fake('print("x", file=sys.stderr); sys.exit(2)')),
                         {'decision': 'continue', 'reason': 'x'})
        self.assertEqual(self.run_hook(payload, self.fake('pass')), {'decision': 'allow'})
        for reason in ('USER_CANCELED', 'ERROR', 'MAX_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED'):
            with self.subTest(reason=reason):
                (self.tmp / 'seen.json').unlink(missing_ok=True)
                cancelled = dict(payload, terminationReason=reason)
                self.assertEqual(self.run_hook(cancelled, self.fake(
                    'print(json.dumps({"decision": "block", "reason": "label it"}))')),
                    {'decision': 'allow'})
                self.assertFalse((self.tmp / 'seen.json').exists())

    def test_prompt_and_session_start_inject_context(self):
        prompt = agy_payload('PreInvocation', self.tmp, invocationNum=0, lastUserInput='hi')
        note = {'hookSpecificOutput': {'hookEventName': 'UserPromptSubmit', 'additionalContext': 'LAT hook: x'}}
        self.assertEqual(self.run_hook(prompt, self.fake(f'print(json.dumps({note!r}))')),
                         {'injectSteps': [{'systemMessage': {'systemMessage': 'LAT hook: x'}}]})
        self.assertEqual(self.run_hook(prompt, self.fake('print("no", file=sys.stderr); sys.exit(2)')),
                         {'injectSteps': [{'errorMessage': {'userMessage': 'no'}}],
                          'terminationBehavior': 'terminate'})
        later = agy_payload('PreInvocation', self.tmp, invocationNum=1, lastUserInput='hi')
        (self.tmp / 'seen.json').unlink()
        self.assertEqual(self.run_hook(later, self.fake('print("ran")')), {})
        self.assertFalse((self.tmp / 'seen.json').exists())
        start = agy_payload('SessionStart', self.tmp)
        self.assertEqual(self.run_hook(start, self.fake('print("plain context")')),
                         {'injectSteps': [{'systemMessage': {'systemMessage': 'plain context'}}]})


class RealHookTests(Case):
    """The repo's own hooks, unchanged, answering agy payloads through the adapter."""

    def test_host_guard_blocks_hcom_incident_through_agy(self):
        self.env['HERDR_SOCKET_PATH'] = '/tmp/live-herdr.sock'
        for command, reason in [
            ('HOME=/tmp/x HCOM_DIR=/tmp/y $B kill all', 'HERDR_'),
            ('cp ~/.hcom/hcom.db /tmp/copy.db', 'copy-hcom-db.py'),
            ('hcom stop', None),
        ]:
            with self.subTest(command):
                payload = agy_payload('PreToolUse', self.tmp,
                                      **tool_call('run_command', CommandLine=command))
                result = self.run_hook(payload, HOST_GUARD, 'hook')
                if reason:
                    self.assertEqual(result['decision'], 'deny')
                    self.assertIn(reason, result['reason'])
                else:
                    self.assertEqual(result, {})

    def test_host_guard_blocks_and_allows(self):
        def shell(command):
            payload = agy_payload('PreToolUse', self.tmp, **tool_call('run_command', CommandLine=command))
            return self.run_hook(payload, HOST_GUARD, 'hook')
        blocked = shell('find / -name suite-gate.py')
        self.assertEqual(blocked['decision'], 'deny')
        self.assertIn('whole filesystem', blocked['reason'])
        self.assertEqual(shell('ls -la'), {})
        secret = self.tmp / 'app/.env'
        secret.parent.mkdir()
        secret.write_text('TOKEN=x\n')
        read = agy_payload('PreToolUse', self.tmp, **tool_call('read_file', Path=str(secret)))
        self.assertEqual(self.run_hook(read, HOST_GUARD, 'hook')['decision'], 'deny')

    @unittest.skipUnless(BROADCAST.is_file(), 'hcom-spawn is not next to host-guard')
    def test_block_broadcast(self):
        def shell(command):
            payload = agy_payload('PreToolUse', self.tmp, **tool_call('run_command', CommandLine=command))
            return self.run_hook(payload, BROADCAST)
        self.assertEqual(shell("hcom send -- 'hi all'")['decision'], 'deny')
        self.assertEqual(shell("hcom send @luna -- 'hi'"), {})

    @unittest.skipUnless(LAT.is_file(), 'lat is not next to host-guard')
    def test_lat_stop_check_for_an_active_agy_controller(self):
        workspace = self.tmp / 'ws'
        workspace.mkdir()
        subprocess.run([sys.executable, LAT, 'session', 'activate', '--client', 'agy',
                        '--workspace', str(workspace), '--duty-text', '測試', '--duty-expected', '通過'],
                       env=dict(self.env, ANTIGRAVITY_CONVERSATION_ID='conv-1'), cwd=workspace,
                       check=True, capture_output=True)
        transcript = workspace / 'transcript_full.jsonl'

        def stop(reply):
            transcript.write_text(json.dumps({'type': 'PLANNER_RESPONSE', 'content': reply}) + '\n')
            return self.run_hook(agy_payload('Stop', workspace), LAT, 'session', 'hook', '--client', 'agy')
        transcript.write_text(''.join(json.dumps(step) + '\n' for step in (
            {'type': 'PLANNER_RESPONSE', 'content': 'DONE: earlier'}, {'type': 'USER_INPUT', 'content': 'next'},
            {'type': 'PLANNER_RESPONSE', 'content': '', 'tool_calls': []})))
        # The turn ended without text: the reply before the prompt does not count for it.
        self.assertEqual(self.run_hook(agy_payload('Stop', workspace), LAT, 'session', 'hook',
                                       '--client', 'agy')['decision'], 'continue')
        held = stop('all finished')
        self.assertEqual(held['decision'], 'continue')
        self.assertIn('labeled report', held['reason'])
        self.assertEqual(stop('DONE: ok'), {'decision': 'allow'})


class InstallTests(Case):
    def setUp(self):
        super().setUp()
        self.config = self.tmp / 'config'
        self.config.mkdir()
        self.path = self.config / 'hooks.json'
        self.hcom = {'hcom-lifecycle': {'Stop': [{'command': 'hcom gemini-sessionend', 'name': 'x'}]}}
        self.path.write_text(json.dumps(self.hcom, indent=2) + '\n')

    def cli(self, *args):
        return subprocess.run([sys.executable, ADAPTER, *args, '--config-dir', str(self.config)],
                              text=True, capture_output=True, env=self.env)

    def backups(self):
        return sorted(self.config.glob('hooks.json.agy-hook-backup-*'))

    def test_install_keeps_other_hooks_backs_up_and_is_idempotent(self):
        original = self.path.read_text()
        preview = self.cli('install', '--preview')
        self.assertEqual(preview.returncode, 0, preview.stderr)
        self.assertEqual(self.path.read_text(), original)
        done = self.cli('install')
        self.assertEqual(done.returncode, 0, done.stderr)
        config = json.loads(self.path.read_text())
        self.assertEqual(config['hcom-lifecycle'], self.hcom['hcom-lifecycle'])
        self.assertEqual(list(config)[0], 'hcom-lifecycle')
        self.assertEqual([b.read_text() for b in self.backups()], [original])
        for name in ('host-guard', 'suite-gate', 'lat-session', 'block-broadcast', 'spawn-guard',
                     'block-start-ack', 'captcha-handoff'):
            self.assertIn(name, config)
        self.assertTrue(config['captcha-handoff']['Stop'][0]['command'].endswith('/captcha-handoff.py'))
        guard, = config['host-guard']['PreToolUse']
        self.assertIn('read_file', guard['matcher'])
        self.assertIn(f'{ADAPTER} run', guard['hooks'][0]['command'])
        self.assertTrue(guard['hooks'][0]['command'].endswith(f'{HOST_GUARD} hook'))
        lat = config['lat-session']
        self.assertEqual(set(lat), {'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop'})
        self.assertTrue(lat['Stop'][0]['command'].endswith('session hook --client agy'))
        question, = [group for group in lat['PostToolUse'] if group['matcher'] == '^ask_question$']
        self.assertTrue(question['hooks'][0]['command'].endswith('session hook --client agy'))
        self.assertNotIn('dockerignore-env', config)  # absent from this HOME
        self.assertIn('No changes', self.cli('install').stdout)
        self.assertEqual(len(self.backups()), 1)

    def test_enabled_flag_survives_and_uninstall_removes_only_ours(self):
        self.cli('install')
        config = json.loads(self.path.read_text())
        config['suite-gate']['enabled'] = False
        config['captcha-handoff']['enabled'] = False
        self.path.write_text(json.dumps(config))
        (self.tmp / '.agents/hooks').mkdir(parents=True)
        (self.tmp / '.agents/hooks/dockerignore-env.py').write_text('')
        self.cli('install')
        config = json.loads(self.path.read_text())
        self.assertIs(config['suite-gate']['enabled'], False)
        self.assertIs(config['captcha-handoff']['enabled'], False)
        self.assertIn('write_file', config['dockerignore-env']['PostToolUse'][0]['matcher'])
        done = self.cli('uninstall')
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(json.loads(self.path.read_text()), self.hcom)

    def test_a_foreign_hook_with_our_name_is_refused(self):
        self.path.write_text(json.dumps(dict(self.hcom, **{'host-guard': {'Stop': [{'command': 'mine'}]}})))
        before = self.path.read_text()
        done = self.cli('install')
        self.assertEqual(done.returncode, 1)
        self.assertIn("'host-guard'", done.stderr)
        self.assertEqual(self.path.read_text(), before)
        self.assertEqual(self.backups(), [])


if __name__ == '__main__':
    unittest.main()
