"""Ticket numbers without a link in replies to the user (#948), through the Stop router."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SKILL = Path(__file__).resolve().parents[1]
CLI = SKILL / 'scripts/lat.py'
sys.path.insert(0, str(SKILL / 'scripts'))
import lat_links  # noqa: E402

QUERY = 'repos/o/work/issues?state=all&per_page=1&sort=created&direction=desc'
LINE = '票號連結：[#7](https://github.com/o/work/issues/7)、[#9](https://github.com/o/work/issues/9)'


class Bare(unittest.TestCase):
    def test_numbers(self):
        for text, found in [
                ('NO REPLY: #927 等重跑，#12後面接中文，#927', [927, 12]),
                ('#887/#888（#5）、**#6**', [887, 888, 5, 6]),
                ('[#9](https://github.com/o/r/issues/9) and #9', [9]),
                ('見 https://x.test/a#1，#2', [2]),
                ('```\n#1\n```\n#2\n~~~sh\n#3\n```\n#4\n~~~\n  ```\n  #5\n  ```\n```\n#6', [2]),
                ('`#1` ``a ` #2`` ` #3', [3]),
                ('> #1\n  > #2', []),
                ('[#1](https://x.test/1) [修 [#2] 好](https://x.test/2) [#3][ref] https://x.test/#4', []),
                ('C#8 C# PKCS#8 o/r#8 repo/#8 &#39; #000 #12ab #1234567 ##5', []),
                ('等 pd #5 與 #732；pd request (#6)、你核准的 #8 請求、第 #3 項；#5 過期', [732]),
                ('retro #111、#112；PR #45', [])]:
            with self.subTest(text):
                self.assertEqual(lat_links.bare(text), found)
        self.assertEqual(lat_links.bare('Morari #34、#41，spotify 的 #8；#50；#41 關了', ['Morari', 'spotify']), [50])


class Stop(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='lat948-')
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        fakes = self.home / 'bin'
        fakes.mkdir()
        self.calls, self.newest = self.home / 'gh-calls', self.home / 'newest'
        self.newest.write_text('100')
        gh = fakes / 'gh'
        gh.write_text(f'#!{sys.executable}\nimport json, sys\nfrom pathlib import Path\n'
                      f'open({str(self.calls)!r}, "a").write("call\\n")\n'
                      f'sys.argv[1:] == ["api", {QUERY!r}] or sys.exit("unexpected gh call")\n'
                      f'top = Path({str(self.newest)!r})\ntop.exists() or sys.exit("offline")\n'
                      'print(json.dumps([dict(number=int(top.read_text()))]))\n')
        gh.chmod(0o755)
        self.env = dict(HOME=tmp.name, XDG_CONFIG_HOME=tmp.name, XDG_STATE_HOME=tmp.name,
                        PATH=f"{fakes}:{os.environ['PATH']}",
                        CODEX_THREAD_ID='s1', CLAUDE_CODE_SESSION_ID='s1')
        self.workspace = self.home / 'project'
        (self.workspace / '.git').mkdir(parents=True)
        self.doc = self.workspace / 'docs/agents/issue-tracker.md'
        self.doc.parent.mkdir(parents=True)
        self.doc.write_text('# Issue tracker: GitHub\nUse `gh issue list -R o/work`; PRs: `gh pr list -R o/code`.\n')

    def stop(self, message, client='claude', env=None, **fields):
        data = json.dumps(dict(hook_event_name='Stop', session_id='s1', cwd=str(self.workspace),
                               last_assistant_message=message, **fields))
        result = subprocess.run([sys.executable, CLI, 'session', 'hook', '--client', client], input=data, text=True,
                                env=dict(self.env, **(env or {})), capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('link check skipped', result.stderr)
        return json.loads(result.stdout) if result.stdout else {}

    def held(self, answer):
        self.assertEqual(answer.get('decision'), 'block', answer)
        self.assertTrue(answer['reason'].endswith(':\n' + LINE), answer['reason'])
        return answer['reason']

    def test_holds_once_with_the_finished_line(self):
        for client in ('claude', 'codex'):
            self.assertIn('nothing else', self.held(self.stop('#7 done, #9 open, hcom #895901', client)))
            self.assertEqual(self.stop(LINE, client, stop_hook_active=True), {})
            self.assertEqual(self.stop('#7 again', client, stop_hook_active=True), {})
            self.assertEqual(self.stop('Nothing named', client), {})
            # One ticket link anywhere passes the whole reply, the other numbers included.
            linked = '[#7](https://github.com/o/w/issues/7) done, #9 open'
            self.assertEqual(self.stop(linked, client), {})
        self.assertEqual(self.calls.read_text(), 'call\n')  # One query a day, shared by the sessions.

    def test_only_replies_to_the_user(self):
        for env in (dict(HCOM_LAUNCHED_BY='nuneva'), dict(CLAUDE_CODE_ENTRYPOINT='sdk-cli'),
                    dict(HCOM_LAUNCHED_BY='user', HCOM_TAG='auto-ad49005ede-d96cda'),
                    dict(HCOM_LAUNCHED_BY='user', HCOM_TAG='autochk-ad49005ede-d96cda-2')):
            self.assertEqual(self.stop('#7 #9', env=env), {})
        self.assertEqual(self.stop('#7 #9', agent_id='a1'), {})
        rollout = self.home / 'rollout.jsonl'
        for source in ('exec', dict(subagent=dict(thread_spawn={}))):
            rollout.write_text(json.dumps(dict(type='session_meta', payload=dict(source=source))) + '\n')
            self.assertEqual(self.stop('#7 #9', 'codex', transcript_path=str(rollout)), {})
        self.assertFalse(self.calls.exists())
        rollout.write_text(json.dumps(dict(type='session_meta', payload=dict(source='cli'))) + '\n')
        self.held(self.stop('#7 #9', 'codex', transcript_path=str(rollout)))
        self.held(self.stop('#7 #9', env=dict(HCOM_LAUNCHED_BY='user', HCOM_TAG='plug2')))

    def test_tracker_repo(self):
        self.doc.write_text('# Issue tracker: Local Markdown\n')
        self.assertEqual(self.stop('#7 #9'), {})
        self.doc.write_text('# Issue tracker: GitHub\n\nInfer the repo from `git remote -v`.\n')
        self.assertEqual(self.stop('#7 #9'), {})
        (self.workspace / '.git').rmdir()
        for command in (['init', '-q'], ['remote', 'add', 'origin', 'git@github.com:o/work.git']):
            subprocess.run(['git', *command], cwd=self.workspace, check=True)
        self.held(self.stop('#7 #9'))
        self.doc.unlink()
        self.assertEqual(self.stop('#7 #9'), {})

    def test_highest_number_cache(self):
        cache = self.home / 'lat2/newest-ticket.json'
        self.newest.unlink()
        self.assertEqual(self.stop('#7 #9'), {})  # Never known: no check, and no new query for a while.
        self.assertEqual(self.stop('#7 #9'), {})
        self.assertEqual(self.calls.read_text(), 'call\n')
        cache.write_text(json.dumps({'o/work': dict(max=9, next=0)}))
        self.held(self.stop('#7 #9 #10'))  # The query fails: the last value still counts.
        self.newest.write_text('8')
        cache.write_text(json.dumps({'o/work': dict(max=9, next=0)}))
        self.assertNotIn('#9', self.stop('#7 #9')['reason'])

    def test_joins_the_lat2_checks(self):
        for client in ('claude', 'codex'):
            subprocess.run([sys.executable, CLI, 'session', 'activate', '--client', client, '--duty-text', 't',
                            '--duty-expected', 'r'], cwd=self.workspace, env=self.env, check=True, capture_output=True)
            reason = self.held(self.stop('#7 #9', client))
            self.assertIn('End the last nonblank line with a labeled report', reason)
            # The label was missing too, so the link line alone does not end the turn.
            self.assertIn('labeled report', self.stop(LINE, client, stop_hook_active=True)['reason'])
            self.held(self.stop('#7\nDONE: #9', client))
            self.assertEqual(self.stop(LINE, client, stop_hook_active=True), {})

    def test_agy_is_checked_only_for_an_active_controller(self):
        """Its hooks look the same for a print-mode run, such as an advisor's vote."""
        self.assertEqual(self.stop('#7 #9', 'agy'), {})
        self.assertFalse(self.calls.exists())
        subprocess.run([sys.executable, CLI, 'session', 'activate', '--client', 'agy', '--duty-text', 't',
                        '--duty-expected', 'r'], cwd=self.workspace, check=True, capture_output=True,
                       env=dict(self.env, ANTIGRAVITY_CONVERSATION_ID='s1'))
        self.held(self.stop('#7\nDONE: #9', 'agy'))
        self.assertEqual(self.stop(LINE, 'agy', stop_hook_active=True), {})

    def test_link_only_retry_records_the_held_report_once(self):
        reports = self.home / 'lat/reports/s1.jsonl'
        for client in ('claude', 'codex'):
            subprocess.run([sys.executable, CLI, 'session', 'activate', '--client', client, '--duty-text', 't',
                            '--duty-expected', 'r'], cwd=self.workspace, env=self.env, check=True, capture_output=True)
            wait = self.workspace / '.lat/v2/watch/waits' / f'{client}-s1.json'
            wait.parent.mkdir(parents=True, exist_ok=True)
            for tag in ('DONE', 'NO REPLY'):
                with self.subTest(client=client, tag=tag):
                    wait.write_text(json.dumps(dict(active=tag == 'NO REPLY', kind='agent', target='qa')))
                    reports.unlink(missing_ok=True)
                    message = f'Checked #7.\n{tag}: #9 status'
                    self.held(self.stop(message, client))
                    self.assertFalse(reports.exists())
                    self.assertEqual(self.stop(LINE, client, stop_hook_active=True), {})
                    self.stop(LINE, client, stop_hook_active=True)
                    rows = [json.loads(line) for line in reports.read_text().splitlines()] if reports.exists() else []
                    self.assertEqual(len(rows), 1)
                    self.assertEqual((rows[0]['round'], rows[0]['tag'], rows[0]['summary'], rows[0]['message']),
                                     (1, tag, '#9 status', message))

    def test_decide_retried_after_ticket_link_check_is_only_announced_for_that_turn(self):
        subprocess.run([sys.executable, CLI, 'session', 'activate', '--client', 'codex', '--duty-text', 't',
                        '--duty-expected', 'r'], cwd=self.workspace, env=self.env, check=True, capture_output=True)
        decision = self.workspace / '.lat/decisions/D1.md'
        decision.parent.mkdir(parents=True)
        decision.write_text('- status: pending\n- session: s1\n- version: r1\n')
        reports = self.home / 'lat/reports/s1.jsonl'
        for revision, correction in ((1, {}), (2, {'stop_hook_active': True})):
            with self.subTest(correction=correction):
                decision.write_text(f'- status: pending\n- session: s1\n- version: r{revision}\n')
                message = f'已查 #7、#9。\nDECIDE: D1 r{revision}'
                self.held(self.stop(message, 'codex'))
                rows = reports.read_text().splitlines() if reports.exists() else []
                self.assertEqual(len(rows), revision - 1)
                self.assertEqual(self.stop(LINE, 'codex', **correction), {})
                self.assertEqual(json.loads(reports.read_text().splitlines()[-1])['message'], message)
                self.assertIn('NO REPLY: 等待 D1', self.stop(f'DECIDE: D1 r{revision}', 'codex')['reason'])

    def test_unreadable_link_marker_does_not_bypass_or_hold_stop(self):
        subprocess.run([sys.executable, CLI, 'session', 'activate', '--client', 'codex', '--duty-text', 't',
                        '--duty-expected', 'r'], cwd=self.workspace, env=self.env, check=True, capture_output=True)
        marker = self.home / 'lat2/links/codex-s1.json'
        marker.parent.mkdir(exist_ok=True)
        for invalid in (b'\xff', b'[]', b'{}', b'{broken'):
            with self.subTest(invalid=invalid):
                marker.write_bytes(invalid)
                self.assertIn('labeled report', self.stop(LINE, 'codex', stop_hook_active=True)['reason'])
                self.assertEqual(self.stop('DONE: 已完成', 'codex'), {})


if __name__ == '__main__':
    unittest.main()
