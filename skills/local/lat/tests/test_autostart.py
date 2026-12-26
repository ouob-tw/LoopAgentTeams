"""LAT start from the user's prompt (#933) and the size guard (#950): hook payloads through the router."""
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest

SKILL = Path(__file__).resolve().parents[1]
CLI = SKILL / 'scripts/lat.py'
sys.path.insert(0, str(SKILL / 'scripts'))
import lat_autostart  # noqa: E402


class Autostart(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='lat933-')
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.env = dict(HOME=tmp.name, XDG_STATE_HOME=tmp.name, PATH=os.environ['PATH'])
        self.workspace = self.home / 'project'
        self.workspace.mkdir()
        self.git('init', '-q')
        for name in 'abcdef':
            (self.workspace / name).write_text('one\ntwo\n')
        self.git('add', '-A')
        self.git('commit', '-qm', 'start')
        (self.workspace / '.lat').mkdir()
        self.sub = self.workspace / 'src'
        self.sub.mkdir()

    def git(self, *args, cwd=None):
        subprocess.run(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', *args],
                       cwd=cwd or self.workspace, env=self.env, check=True, capture_output=True)

    def lines(self, name, count, folder=None):
        ((folder or self.workspace) / name).write_text(''.join(f'line {n}\n' for n in range(count)))

    def bash(self, client, command, **kwargs):
        return self.tool(client, 'Bash', command=command, **kwargs)

    def hook(self, client, event, sid='s1', env=None, **fields):
        data = json.dumps(dict(hook_event_name=event, session_id=sid, cwd=str(self.sub), **fields))
        return subprocess.run([sys.executable, CLI, 'session', 'hook', '--client', client],
                              env=dict(self.env, **(env or {})), input=data, text=True, capture_output=True)

    def say(self, client, prompt, **kwargs):
        result = self.hook(client, 'UserPromptSubmit', prompt=prompt, **kwargs)
        self.assertEqual(result.returncode, 0, result.stderr)
        if not result.stdout:
            return ''
        output = json.loads(result.stdout)['hookSpecificOutput']
        self.assertEqual(output['hookEventName'], 'UserPromptSubmit')
        return output['additionalContext']

    def record(self, client, sid='s1'):
        path = self.home / f'lat2/sessions/{client}-{sid}.json'
        return json.loads(path.read_text()) if path.exists() else {}

    def tool(self, client, name, sid='s1', env=None, **given):
        return self.hook(client, 'PreToolUse', sid=sid, env=env, tool_name=name, tool_input=given)

    def test_lat_command_delivers_the_model_note_before_any_reply(self):
        for skill in (SKILL, SKILL.parent / 'hcom-spawn'):
            shutil.copytree(skill, self.home / 'skills' / skill.name, ignore=shutil.ignore_patterns('tests'))
        (self.home / 'skills/hcom-spawn/scripts/model-notes.json').write_text('{"claude-opus-5-6": "note for opus"}')
        fake = self.home / 'claude'
        shutil.copy(shutil.which('bash'), fake)
        data = json.dumps(dict(hook_event_name='UserPromptSubmit', session_id='s1', cwd=str(self.sub), prompt='/lat'))
        script = shlex.join([sys.executable, str(self.home / 'skills/lat/scripts/lat.py'), 'session', 'hook',
                             '--client', 'claude']) + '; true'
        result = subprocess.run([fake, '-c', script, 'claude', '--model', 'claude-opus-5-6'],
                                env=dict(PATH=os.environ['PATH'], HOME=str(self.home),
                                         XDG_STATE_HOME=str(self.home)),
                                input=data, text=True, capture_output=True, check=True)
        self.assertIn('note for opus',
                      json.loads(result.stdout)['hookSpecificOutput']['additionalContext'])

    def test_lat_command_activates_in_the_hook(self):
        for client, sid, prompt in [
                ('claude', 'c1', '/lat 把額度設定移到最下面'),
                ('claude', 'c2', '<command-message>lat</command-message>\n<command-name>/lat</command-name>\n'
                                 '<command-args>修 bug</command-args>'),
                ('codex', 'x1', '/lat fix the board'), ('codex', 'x2', '$lat')]:
            text = self.say(client, prompt, sid=sid)
            self.assertIn('started the LAT 2 controller', text)
            self.assertIn(f'--client {client}', text)
            record = self.record(client, sid)
            self.assertEqual((record['status'], record['workspace']), ('active', str(self.workspace)))
            self.assertEqual(self.say(client, '/lat again', sid=sid), '')  # Active: never activates twice.
            self.assertEqual(self.say(client, '修好這個 bug', sid=sid), '')
        for prompt in ('/lat-handover', '/latte', 'run /lat later'):
            self.assertFalse(lat_autostart.command(prompt))

    def test_failed_activation_tells_the_fix(self):
        ledgers = self.workspace / '.lat/v2/ledgers'
        ledgers.parent.mkdir(parents=True)
        ledgers.write_text('not a folder')
        for client in ('claude', 'codex'):
            text = self.say(client, '/lat 加一個開關')
            self.assertIn('did NOT start', text)
            self.assertIn(f'session activate --client {client} --workspace {self.workspace}', text)
            self.assertEqual(self.record(client), {})

    def test_a_change_request_gets_one_sentence_and_small_changes_run(self):
        for client in ('claude', 'codex'):
            for prompt in ('為啥沒註冊成主控？', '謝謝', 'What does the hook do?', '這個 bug 為什麼會出現？',
                           '<hcom>@roguzo fix the bug</hcom>', '1@ouob 已恢復'):
                self.assertEqual(self.say(client, prompt), '', prompt)
            text = self.say(client, '順便修 LAT BOARD UIＢＵＧ　有時候可以捲動整個畫面')
            self.assertIn('`/lat`', text)
            self.assertEqual(text.count('\n'), 0)
            self.assertEqual(self.say(client, '再修一個 bug'), '')
            self.assertEqual(self.say(client, '進度如何？'), '')
            edit = 'apply_patch' if client == 'codex' else 'Edit'
            for name, given in [(edit, dict(file_path='a')), ('Bash', dict(command='git commit -m x')),
                                ('Bash', dict(command='hcom 1 claude --hcom-prompt x')), ('Agent', dict(prompt='x')),
                                ('Bash', dict(command='echo hi > notes.md')), ('Read', dict(file_path='a'))]:
                result = self.tool(client, name, **given)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''), given)

    def test_recorded_false_blocks_now_run(self):
        """The five cases of #950, with the prompts and commands from their transcripts."""
        outside = self.home / 'elsewhere'
        outside.mkdir()
        for sid, prompts, tools in [
                ('morari', ['所以你要在 Morari 新增一個 Morari 託管的密鑰，但我覺得不需要，直接用 bitwarden的就行了。',
                            '然後團隊成員也要支援技能，現在開始，如果是 Morali 就在那邊開個主控讓他來實作。'],
                 [('Bash', dict(command="cd /tmp && uv run --no-project python - <<'EOF'\np='/tmp/spec581.md'; "
                                        "s=open(p).read()\nopen(p,'w').write(s.replace('git push','x'))\nEOF")),
                  ('Bash', dict(command='cd /h/skills/lat; cat SKILL.md; uv run --no-project python scripts/lat.py --help 2>&1 | head -40')),
                  ('Write', dict(file_path=str(outside / 'handoff.md'), content='install, deploy\n' * 300)),
                  ('Edit', dict(file_path=str(outside / 'MEMORY.md'), old_string='a', new_string='b'))]),
                ('demo', ['確認卡改成只在開 Agent 的裝置顯示 看不懂 給範例', 'DO DEMO'],
                 [('Bash', dict(command="mkdir -p /tmp/demo941 && cat > /tmp/demo941/index.html <<'EOF'\n<style>\n"
                                        ".demo{color:red}\n</style>\nEOF\nuv run --no-project python /h/ui-choice-demo/scripts/demo.py publish /tmp/demo941 --name trust-card-941"))]),
                ('agy', ['另外，明顯跟 AGY 無關的 skill 要移除，比如說 Claude API  之類的。', '好 移除'],
                 [('Bash', dict(command="ls ~/.gemini/config/skills | tr '\\n' ' '; ~/.bun/bin/bunx skills remove --help 2>&1 | head -20")),
                  ('Bash', dict(command='~/.bun/bin/bunx skills remove claude-api -g -y'))]),
                ('zoho', ['好，那你在家目錄建立一個 zoho-mail-cli 資料夾，然後在裡面開啟主控，專門用來製作這個 CLI 工具。'],
                 [('Bash', dict(command='mkdir -p ~/zoho-mail-cli && ls -la ~/zoho-mail-cli; hcom claude --help 2>&1 | head -60')),
                  ('Bash', dict(command='L="uv run --no-project python /h/lat/scripts/lat.py"; $L session activate --client claude --workspace /w 2>&1 | tail -30'))])]:
            for prompt in prompts:
                self.say('claude', prompt, sid=sid)
            for name, given in tools:
                result = self.tool('claude', name, sid=sid, **given)
                self.assertEqual((result.returncode, result.stderr), (0, ''), given)
        prompt = ('讀取並照做 /s/mxtcs89z-dfc9713f28.md：你是只讀的檢查 Agent，不得修改檔案、不得寄送或開票。'
                  '照說明檔的格式逐條判定，最後一行只回覆 PASS 或 FAIL')
        reads = ["uv run python - <<'PY'\nprint(open('x').read())\nPY",
                 "for n in 887 888 889; do\n  printf '#%s\\n' \"$n\"\n  gh api \"repos/o/r/issues/$n/timeline\"; done",
                 "GH_PROMPT_DISABLED=1 gh api --method GET repos/o/r/issues/comments/1 --jq '{id}'",
                 'TZ=Asia/Taipei git reflog show --date=iso -6 origin/main', 'git ls-remote origin refs/heads/main']
        for sid, env in [('check', dict(HCOM_LAUNCHED_BY='user', HCOM_TAG='autochk-bf579a568c-dfc971-2')), ('plain', {})]:
            self.say('codex', prompt, sid=sid, env=env)
            for command in reads:
                self.assertEqual(self.bash('codex', command, sid=sid, env=env).returncode, 0, command)

    def test_board_automation_is_exempt_but_can_start_lat(self):
        for number, tag in enumerate(('auto-bf579a568c-dfc971', 'autochk-bf579a568c-dfc971')):
            env = dict(HCOM_LAUNCHED_BY='user', HCOM_TAG=tag)
            self.assertEqual(self.say('claude', '修好這個 bug', sid=f'b{number}', env=env), '')
            self.lines('a', 500)
            self.assertEqual(self.bash('claude', 'git push', sid=f'b{number}', env=env).returncode, 0)
            self.assertIn('started the LAT 2', self.say('claude', '/lat 做完', sid=f'b{number}', env=env))
        self.say('claude', '進度如何？', env=dict(HCOM_TAG='automation'))  # A user's own tag is not the board's.
        for name in 'bcde':
            self.lines(name, 1)
        self.assertEqual(self.bash('claude', 'mv x y', env=dict(HCOM_TAG='automation')).returncode, 2)

    def test_a_fourth_file_is_refused(self):
        for client, sid in [('claude', 'n1'), ('codex', 'n2')]:
            self.say(client, '修 bug', sid=sid)
            self.lines('a', 1)
            self.assertEqual(self.bash(client, 'touch x', sid=sid).stdout, '')
            self.lines('new', 3)
            self.lines('b', 3)
            warning = self.bash(client, 'uv run x.py', sid=sid)
            self.assertEqual(warning.returncode, 0)
            self.assertIn('3 files', json.loads(warning.stdout)['hookSpecificOutput']['additionalContext'])
            self.assertEqual(self.bash(client, 'uv run x.py', sid=sid).stdout, '')  # Said once.
            for path, code in [('b', 0), ('c', 2), (str(self.home / 'other.txt'), 0), ('.lat/note.md', 0)]:
                path = str(self.workspace / path)
                given = (dict(command=f'*** Begin Patch\n*** Add File: {path}\n+x\n*** End Patch') if client == 'codex'
                         else dict(file_path=path, content='x\n'))
                result = self.tool(client, 'apply_patch' if client == 'codex' else 'Write', sid=sid, **given)
                self.assertEqual(result.returncode, code, (path, result.stderr))
                self.assertEqual('4 files' in result.stderr, code == 2)
            self.lines('c', 1)
            result = self.bash(client, 'uv run x.py', sid=sid)
            self.assertEqual(result.returncode, 2)
            self.assertIn('不用 LAT', result.stderr)
            self.assertIn('session activate', result.stderr)
            self.assertEqual(self.bash(client, 'git diff', sid=sid).returncode, 0)
            self.assertIn('turned off', self.say(client, '不用 LAT', sid=sid))
            self.assertEqual(self.bash(client, 'uv run x.py', sid=sid).returncode, 0)
            self.git('checkout', '-q', '.')
            (self.workspace / 'new').unlink()

    def test_line_limit_counts_the_result_of_an_edit(self):
        self.say('claude', '修 bug')
        path = str(self.workspace / 'a')
        self.assertEqual(self.tool('claude', 'Write', file_path=path, content='x\n' * 99).returncode, 2)  # 99 + 2 deleted.
        self.assertEqual(self.tool('claude', 'Write', file_path=path, content='x\n' * 98).returncode, 0)
        self.lines('a', 98)
        # Rewriting its own lines does not add up; the result still differs from the start by 100 lines.
        self.assertEqual(self.tool('claude', 'Edit', file_path=path, old_string='line 5\n', new_string='other\n').returncode, 0)
        self.assertEqual(self.tool('claude', 'Edit', file_path=path, old_string='line 5\n', new_string='a\nb\n').returncode, 2)
        patch = f'*** Begin Patch\n*** Update File: {path}\n@@\n-line 5\n+a\n%s*** End Patch'
        self.say('codex', '修 bug', sid='p')
        self.assertEqual(self.tool('codex', 'apply_patch', sid='p', command=patch % '').returncode, 0)
        self.assertEqual(self.tool('codex', 'apply_patch', sid='p', command=patch % ('+x\n' * 99)).returncode, 2)
        self.assertEqual(self.tool('codex', 'apply_patch', sid='p',
                                   command=f'*** Begin Patch\n*** Delete File: {path}\n*** End Patch').returncode, 0)

    def test_card_choice_unblocks_the_same_session(self):
        question = '要為這次修改啟動 LAT 嗎？'
        start, skip = '啟動 LAT', '不用 LAT，直接改'
        for client, tool_name in [('claude', 'AskUserQuestion'), ('codex', 'request_user_input'),
                                  ('agy', 'ask_question')]:
            with self.subTest(client=client):
                self.say(client, 'Fix the files')
                path = str(self.workspace / 'new')
                warning = self.tool(client, 'Write', file_path=path, content='x\n' * 80)
                self.assertEqual(warning.returncode, 0)
                self.assertIn(tool_name, warning.stdout)
                block = self.tool(client, 'Write', file_path=path, content='x\n' * 101)
                self.assertEqual(block.returncode, 2)
                self.assertIn(tool_name, block.stderr)
                for choice in (start, skip):
                    if client == 'claude':
                        response = {'answers': {question: choice}}
                    elif client == 'codex':
                        response = json.dumps({'answers': {'lat': {'answers': [choice]}}})
                    else:
                        response = {'output': f'A1: {choice}', 'error': ''}
                    fields = dict(tool_name=tool_name, tool_input={'questions': [
                        {'question': question, 'id': 'lat', 'options': [start, skip]}]}, tool_response=response)
                    self.assertEqual(self.hook(client, 'PostToolUse', agent_id='child', **fields).stdout, '')
                    self.assertEqual(self.tool(client, 'Write', file_path=path, content='x\n' * 101).returncode, 2)
                    result = self.hook(client, 'PostToolUse', **fields)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual('turned off' in result.stdout, choice == skip)
                self.assertEqual(self.tool(client, 'Write', file_path=path, content='x\n' * 101).returncode, 0)
                self.assertEqual(self.tool(client, 'Write', sid='other', file_path=path, content='x\n' * 101).returncode, 2)

    def test_codex_async_card_answer_is_a_user_message(self):
        reply = dict(answer='不用 LAT，直接改', question='要為這次修改啟動 LAT 嗎？', questionItemId='fixture')
        for sid, payload, prefix in [
                ('array', [reply], ''),
                ('object', reply, '# Context from my IDE setup:\nexample\n## My request for Codex:\n')]:
            self.say('codex', 'Fix the files', sid=sid)
            given = dict(sid=sid, file_path='one', content='x\n' * 101)
            self.assertEqual(self.tool('codex', 'Write', **given).returncode, 2)
            body = json.dumps(payload, ensure_ascii=False)
            self.assertIn('turned off', self.say(
                'codex', f'{prefix}<send_user_message_question_reply>\n{body}\n</send_user_message_question_reply>', sid=sid))
            self.assertEqual(self.tool('codex', 'Write', **given).returncode, 0)

    def test_codex_async_card_metadata_cannot_opt_out(self):
        question = '要為這次修改啟動 LAT 嗎？'
        start, skip = '啟動 LAT', '不用 LAT，直接改'
        cases = [
            ('review repro', [dict(question='要啟動 LAT 還是不用 LAT，直接改？', answer=start, questionItemId='fixture')]),
            ('start', [dict(question=question, answer=start, questionItemId='fixture', options=[start, skip])]),
            ('unrelated', [dict(question='How should I edit the file?', answer=skip, questionItemId='fixture')]),
            ('malformed', 'broken JSON with 不用 LAT'),
            ('missing answer', [dict(question=question, options=[start, skip], questionItemId='fixture')]),
        ]
        for index, (name, reply) in enumerate(cases):
            with self.subTest(name=name):
                sid = f'async{index}'
                self.say('codex', 'Fix the files', sid=sid)
                given = dict(sid=sid, file_path='one', content='x\n' * 101)
                self.assertEqual(self.tool('codex', 'Write', **given).returncode, 2)
                payload = json.dumps(reply, ensure_ascii=False) if isinstance(reply, list) else reply
                result = self.say('codex', f'<send_user_message_question_reply>\n{payload}\n'
                                  '</send_user_message_question_reply>', sid=sid)
                self.assertEqual(self.tool('codex', 'Write', **given).returncode, 2, result)
                self.assertNotIn('turned off', result)

    def test_board_late_replies_only_opt_out_from_the_lat_start_answer(self):
        header = '這是你先前用選單問的問題的回答：那時等看板作答等太久已逾時，使用者後來在看板上作答了。'
        question = '問題：要為這次修改啟動 LAT 嗎？'
        start, skip = '回答：啟動 LAT', '回答：不用 LAT，直接改'
        cases = [
            ('start', f'{question}\n{start}', False),
            ('skip', f'{question}\n{skip}', True),
            ('quoted-choice', '問題：要啟動 LAT 還是不用 LAT，直接改？\n回答：啟動 LAT', False),
            ('unrelated', '問題：如何顯示「不用 LAT，直接改」？\n回答：使用粗體', False),
            ('unrelated-answer', f'問題：畫面要顯示什麼？\n{skip}', False),
            ('multi-start', f'問題：如何顯示不用 LAT？\n回答：使用粗體\n{question}\n{start}', False),
            ('multi-skip', f'問題：如何顯示設定？\n回答：使用粗體\n{question}\n{skip}', True),
            ('quoted-continuation', f'問題：顯示這兩行\n  {question}\n  {skip}\n回答：使用粗體', False),
            ('multiline-answer', f'{question}\n{skip}\n  這只是介面文案', False),
        ]
        for client in ('agy', 'claude', 'codex'):
            for name, body, opted_out in cases:
                with self.subTest(client=client, name=name):
                    sid = f'late-{name}'
                    result = self.say(client, f'{header}\n{body}', sid=sid)
                    self.assertEqual('turned off' in result, opted_out, result)
                    # A resend uses the same wire format and must make the same decision.
                    if name in ('start', 'skip', 'quoted-choice'):
                        result = self.say(client, f'{header}\n{body}', sid=sid)
                        self.assertEqual('turned off' in result, opted_out, result)
            self.assertIn('turned off', self.say(client, '不用 LAT', sid='typed'))
        ide_prefix = '# Context from my IDE setup:\n不用 LAT\n## My request for Codex:\n'
        result = self.say('codex', f'{ide_prefix}{header}\n{question}\n{start}', sid='late-ide')
        self.assertNotIn('turned off', result)

    def test_install_adds_card_matcher_without_widening_other_hooks(self):
        old = 'Write|Edit|MultiEdit|apply_patch'
        shared = dict(type='command', command='echo other')
        for client, tool in [('claude', 'AskUserQuestion'), ('codex', 'request_user_input')]:
            settings = self.home / f'{client}.json'
            if client == 'codex':
                settings = self.home / 'hooks.json'
            handler = dict(type='command', command=f'uv run --no-project python {CLI} session hook --client {client}')
            settings.write_text(json.dumps({'hooks': {'PostToolUse': [
                {'matcher': old, 'hooks': [handler, shared]}]}}))
            args = ('--claude-settings', settings) if client == 'claude' else ('--codex-home', self.home)
            for _ in range(2):
                subprocess.run([sys.executable, CLI, 'session', 'install', '--client', client, *args],
                               env=self.env, check=True, capture_output=True)
            original, widened = json.loads(settings.read_text())['hooks']['PostToolUse']
            self.assertEqual(original, {'matcher': old, 'hooks': [shared]})
            self.assertIsNotNone(re.fullmatch(widened['matcher'], tool))
            self.assertEqual(widened['hooks'], [handler])

    def test_files_dirty_before_the_conversation_do_not_count(self):
        for name in 'abcd':
            self.lines(name, 200)
        self.lines('untracked', 500)
        (self.workspace / 'image').write_bytes(b'\0' * 50)
        (self.workspace / 'f').unlink()
        self.say('claude', '修 bug')
        self.assertEqual(self.bash('claude', 'uv run x.py').stdout, '')
        state = (self.home / 'lat2/autostart/claude-s1.json').read_text()
        self.assertNotIn('line 1', state)  # The baseline keeps no file text.
        with (self.workspace / 'untracked').open('a') as file:
            file.write('mine\n' * 60)
        self.git('add', '-A')
        self.assertEqual(self.bash('claude', 'git commit -m x').returncode, 0)
        self.git('commit', '-qm', 'the user files and mine')
        self.assertEqual(self.bash('claude', 'uv run x.py').stdout, '')
        with (self.workspace / 'a').open('a') as file:
            file.write('mine\n' * 41)
        result = self.bash('claude', 'uv run x.py')
        self.assertEqual(result.returncode, 2)
        self.assertIn('2 files and 101 lines', result.stderr)

    def test_own_commits_count_and_commits_from_elsewhere_do_not(self):
        self.say('claude', '修 bug')
        self.lines('a', 60)
        self.assertEqual(self.bash('claude', 'git add -A && git commit -m mine').returncode, 0)
        self.git('commit', '-qam', 'mine')
        self.assertEqual(self.bash('claude', 'uv run x.py').stdout, '')
        for name in 'bcdef':
            self.lines(name, 300)
        self.git('commit', '-qam', 'another session')
        self.assertEqual(self.bash('claude', 'uv run x.py').stdout, '')
        self.lines('a', 97)
        self.assertIn('99 lines', self.bash('claude', 'uv run x.py').stdout)
        self.lines('a', 99)
        self.assertIn('1 files and 101 lines', self.bash('claude', 'uv run x.py').stderr)
        self.git('checkout', '-q', 'HEAD~2', '--', 'a')  # Reverting brings the total down again.
        self.assertEqual(self.bash('claude', 'uv run x.py').returncode, 0)

    def test_ignored_files_and_worktrees_of_the_same_repository(self):
        (self.workspace / '.gitignore').write_text('.worktrees/\nout/\n')
        self.git('add', '-A')
        self.git('commit', '-qm', 'ignore')
        self.git('worktree', 'add', '-q', '.worktrees/w')
        self.say('claude', '修 bug')
        big = dict(content='x\n' * 300)
        self.assertEqual(self.tool('claude', 'Write', file_path=str(self.workspace / 'out/x'), **big).returncode, 0)
        self.assertEqual(self.tool('claude', 'Write', file_path=str(self.workspace / '.worktrees/w/new'), **big).returncode, 2)
        other = self.home / 'other'
        other.mkdir()
        self.git('init', '-q', cwd=other)
        self.assertEqual(self.tool('claude', 'Write', file_path=str(other / 'x'), **big).returncode, 0)

    def test_merge_push_deploy_and_install_still_wait_after_a_change_request(self):
        gated = ('git push', 'git -C /x merge --no-ff y', 'bash -lc "git push origin dev"', 'bash board/scripts/deploy.sh',
                 'bunx skills add . -g', 'npm install', 'npm publish', 'uv sync', 'npm run deploy', 'cd x && gh pr merge 3',
                 'sudo apt-get install -y x', 'echo "$(git push)"', 'FOO=1 timeout 5 git pull', "bash <<'E'\ngit push\nE")
        for command in gated:
            self.assertEqual(self.bash('claude', command).returncode, 0, command)
        self.say('claude', '修 bug')
        for command in gated:
            result = self.bash('claude', command)
            self.assertEqual(result.returncode, 2, command)
            self.assertIn('session activate', result.stderr)
        for command in ('git commit -m "push and merge"', "cat > /tmp/x <<'E'\ngit push\nE", 'mkdir deploy',
                        'uv run python tests/install.py', 'git merge-base a b', 'rg "git push" .', 'npm test'):
            self.assertEqual(self.bash('claude', command).returncode, 0, command)

    def test_a_folder_that_is_not_a_repository_is_not_measured(self):
        subprocess.run(['rm', '-rf', str(self.workspace / '.git')], check=True)
        (self.workspace / '.git').mkdir()
        self.say('claude', '修 bug')
        for name in 'abcdef':
            self.lines(name, 300)
        self.assertEqual(self.bash('claude', 'uv run x.py').returncode, 0)

    def test_guard_reads_the_program_not_the_text(self):
        for shell in ('git diff --patch HEAD', 'rg install README.md', 'git log --oneline | grep "git commit"',
                      'ls 2>/dev/null', 'echo x 2>&1 | tee /dev/null', 'hcom list', 'git diff 2>&1 | head', "sed -n '/foo/,/bar/p' f", "sed -e '1,3d' -e '$p' f", "sed -n '5q' f", 'for f in *.md; do wc -l $f; done', 'set -e; git status', 'git -C /x --no-pager log', 'hcom events --last 5', 'git remote -v', "sed -n '1,5p' README.md", 'sort -u f | uniq -c', 'bash -c "ls"', 'sed -n 1p f',
                      'rg "lat.py dispatch" README.md', 'rg ">" README.md', 'timeout 5 rg install README.md',
                      'ls &>/dev/null', 'gh issue view 933 -R a/b', 'git -C /x log --oneline', 'find . -name x', 'uv run --no-project python /h/lat.py session activate --client claude --workspace /w', 'sudo -u root ls', ['rg', '>', 'f'], 'ls &&\nls', 'nice -n 5 ls', 'git stash list', 'git branch', 'git tag -v v1.0', 'git branch -vl "feature/*"', 'git branch --color', 'git branch --contains HEAD', 'git branch --merged', 'git tag --sort=-creatordate', 'git tag -l "v*"', 'ls # rm x', 'echo "#x"; ls', 'if test -f a; then cat a; fi'):
            self.assertFalse(lat_autostart.changes(shell), shell)
        for shell in ('bash -lc "git commit -m fix"', ['bash', '-lc', 'git commit -m fix'], 'sudo -u x rm f',
                      'timeout 5 git push', 'git -C /x commit -m y', 'sed -i s/a/b/ f', 'echo "a" >> notes.md',
                      'uv run --no-project python spawn.py spawn review', "echo 'unclosed",
                      'git status\ngit commit -m fix', 'cd src\nmv a b', 'pwd\nhcom 1 codex --hcom-prompt x',
                      'bash -c "pwd\ngit push"', 'uv run python /x/lat.py dispatch --x', 'git status &&\ngit commit -m x',
                      'ls;\nmv a b', 'ls |\ntee x.md', 'sudo -n rm file', 'git diff >& changes.patch', 'git diff > 933', 'git status > "&1"', "git status > '&-'", 'git status 2>1', 'git status > -', "sed -n 's|old|new|w updated.txt' README.md", "sed 's#a#b#w x' f", "env -S 'rm x'", 'cat <> f', "sed --expression='1w x' f", 'rg --pre=./x foo', 'GIT_EXTERNAL_DIFF=./x git diff', 'export PAGER=x; git log', 'git -c alias.x=!rm x', 'for f in a; do rm $f; done', 'sort -uo names.txt names.txt', 'sort names.txt | uniq - unique.txt', 'echo "$(git commit -m docs)"', 'echo `git stash`', 'sed -n -f extract.sed README.md', 'bash board/scripts/deploy.sh', 'sort -u -o names.txt names.txt', 'uniq input.txt output.txt', "sed -n '1,5w excerpt.txt' README.md", 'git remote -v update', 'hcom send @x -- do it', 'hcom term inject x go', "uv run python -c 'open(\"a\", \"w\")'", 'bunx prettier --write README.md', 'chmod +x s.sh', 'git diff --output=changes.patch', 'git log -1 --output=h.txt', 'find . -delete', 'gh issue close 1', 'git branch --color feature', 'git tag -a v1.0 -m release', 'git branch -r -d origin/feature', 'git status # check\n> output.txt', 'git add README.md # stage\ngit commit -m docs', 'git add x # c', 'git stash', 'if ! git diff --cached --quiet; then git commit -m fix; fi', 'if test -f a; then mv a b; fi', 'git restore README.md', 'git checkout -- README.md', 'git branch -D x', 'sudo -E git commit -m x', 'git status &> status.log', 'git status &>> status.log', 'uv run python "$HOME/lat.py" dispatch x'):
            self.assertTrue(lat_autostart.changes(shell), shell)

    def test_activation_answers_the_instruction_and_failure_keeps_it(self):
        ids = dict(CODEX_THREAD_ID='s1', CLAUDE_CODE_SESSION_ID='s1')
        for client in ('claude', 'codex'):
            sid = f'{client}-f'
            self.say(client, '新增匯出按鈕', sid=sid)
            ledgers = self.workspace / '.lat/v2/ledgers'
            ledgers.parent.mkdir(parents=True, exist_ok=True)
            ledgers.write_text('blocked')
            self.assertIn('did NOT start', self.say(client, '/lat', sid=sid))
            self.assertEqual(self.bash(client, 'git push', sid=sid).returncode, 2)
            ledgers.unlink()
        # The printed CLI command answers the instruction too, and deactivation leaves no stale reminder.
        self.say('codex', '新增匯出按鈕')
        cli = [sys.executable, CLI, 'session', 'activate', '--client', 'codex', '--workspace', str(self.workspace)]
        subprocess.run(cli, env=dict(self.env, **ids), check=True, capture_output=True)
        subprocess.run([sys.executable, CLI, 'session', 'deactivate', '--client', 'codex', '--force-unfinished',
                        '--reason', 'test'], env=dict(self.env, **ids), check=True, capture_output=True)
        self.assertEqual(self.say('codex', '進度如何？'), '')
        self.assertEqual(self.bash('codex', 'git push').returncode, 0)

    def test_questions_with_an_order_still_count(self):
        for prompt in ('可以幫我修這個 bug 嗎？', 'Can you add a toggle?', '把它放到最下面', '部署到正式機',
                       '更新首頁文案', '請把按鈕改大', '幫我部署', '先檢查測試結果再部署到正式機',
                       'Check the build and deploy to staging', '請更新使用說明', '幫我實作查詢功能',
                       'Please update notes.md', 'Create reports.csv', 'Update status page', '請更新報告'):
            self.assertTrue(lat_autostart.change_request(prompt), prompt)
        for prompt in ('怎麼部署？', 'Is there an update?', '這個要怎麼改', '', '請問怎麼部署？', '幫我查一下部署紀錄',
                       '幫我查一下更新紀錄', '請解釋目前的實作', 'Show the build and deploy logs'):
            self.assertFalse(lat_autostart.change_request(prompt), prompt)

    def test_agents_other_workspaces_and_opt_out_never_trigger(self):
        request = '新增一個匯出按鈕'
        for client in ('claude', 'codex'):
            self.assertEqual(self.say(client, request, env=dict(HCOM_LAUNCHED_BY='nuneva')), '')
            self.assertEqual(self.say(client, request, agent_id='sub1'), '')
        self.assertEqual(self.say('codex', '/lat', env=dict(HCOM_LAUNCHED_BY='nuneva')), '')
        self.assertEqual(self.record('codex'), {})
        self.say('claude', request, sid='o4')
        (self.workspace / '.lat/autostart-off').touch()
        self.assertEqual(self.tool('claude', 'Edit', sid='o4').returncode, 0)
        (self.workspace / '.lat/autostart-off').unlink()
        self.assertIn('turned off', self.say('codex', '不用 LAT，直接改就好', sid='o1'))
        (self.workspace / '.lat/autostart-off').touch()
        self.assertEqual(self.say('codex', request, sid='o1'), '')
        (self.workspace / '.lat/autostart-off').unlink()
        self.assertEqual(self.say('codex', request, sid='o1'), '')  # The session opt-out outlives the switch.
        self.assertEqual(self.tool('codex', 'apply_patch', sid='o1').returncode, 0)
        (self.workspace / '.lat/autostart-off').touch()
        self.assertEqual(self.say('claude', request, sid='o2'), '')
        (self.workspace / '.lat/autostart-off').unlink()
        (self.workspace / '.lat').rmdir()
        self.assertEqual(self.say('claude', request, sid='o3'), '')

    def test_install_moves_the_bash_only_matcher(self):
        for client, config in [('claude', '.claude/settings.json'), ('codex', '.codex/hooks.json')]:
            path = self.home / config
            path.parent.mkdir()
            router = dict(type='command', command=f'uv run --no-project python {CLI} session hook --client {client}')
            other = dict(type='command', command='echo guard')
            path.write_text(json.dumps(dict(hooks=dict(PreToolUse=[dict(matcher='Bash', hooks=[other, router])]))))
            subprocess.run([sys.executable, CLI, 'session', 'install', '--client', client],
                           env=self.env, check=True, capture_output=True)
            kept, moved = json.loads(path.read_text())['hooks']['PreToolUse']
            self.assertEqual(kept, dict(matcher='Bash', hooks=[other]))
            self.assertEqual(moved['matcher'], 'Bash|Write|Edit|MultiEdit|NotebookEdit|apply_patch|Agent|Task')


if __name__ == '__main__':
    unittest.main()
