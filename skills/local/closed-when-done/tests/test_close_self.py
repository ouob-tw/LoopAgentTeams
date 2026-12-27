import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/close-self.py'

# A fake `herdr`: answers `pane get` / `tab get` from a JSON state file and logs every call.
FAKE = '''#!/usr/bin/env python3
import json, os, sys
state = json.load(open(os.environ['FAKE_STATE']))
with open(os.environ['FAKE_LOG'], 'a') as log:
    log.write(' '.join(sys.argv[1:]) + '\\n')
key = ' '.join(sys.argv[1:3])
if sys.argv[2] == 'close':
    sys.exit(0)
reply = state.get(key)
if reply is None:
    print('{"error":{"code":"not_found","message":"no such object"}}')
    sys.exit(1)
if isinstance(reply, str):
    print(reply)
    sys.exit(state.get('exit', 0))
print(json.dumps({'id': 'x', 'result': reply}))
'''


class CloseSelfTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        binary = self.dir / 'bin'
        binary.mkdir()
        fake = binary / 'herdr'
        fake.write_text(FAKE)
        fake.chmod(fake.stat().st_mode | stat.S_IEXEC)
        self.state_file = self.dir / 'state.json'
        self.log = self.dir / 'log'
        self.log.touch()
        self.bin = str(binary)
        # Never the host's own board: nothing listens here unless a test starts one.
        self.socket = self.dir / 'board.sock'

    def run_tool(self, state, env=None):
        self.state_file.write_text(json.dumps(state))
        environ = {k: v for k, v in os.environ.items() if not k.startswith('HERDR_')}
        environ.update(PATH=self.bin + os.pathsep + environ['PATH'], FAKE_STATE=str(self.state_file),
                       FAKE_LOG=str(self.log), HERDR_PANE_ID='w:p1', HERDR_TAB_ID='w:stale',
                       LAT_BOARD_PROPOSAL_SOCKET=str(self.socket))
        environ.update(env or {})
        for key in [k for k, v in environ.items() if v is None]:
            del environ[key]
        return subprocess.run([sys.executable, str(SCRIPT)], text=True, capture_output=True, env=environ)

    def board(self, answer):
        """A board that takes one request and sends `answer` (bytes) back; the requests it got."""
        self.socket.unlink(missing_ok=True)
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.addCleanup(server.close)
        server.bind(str(self.socket))
        server.listen(1)
        got = []

        def serve():
            connection, _ = server.accept()
            with connection, connection.makefile() as lines:
                got.append(json.loads(lines.readline()))
                connection.sendall(answer)

        threading.Thread(target=serve, daemon=True).start()
        return got

    def test_a_board_that_takes_it_closes_the_agent_and_herdr_is_left_alone(self):
        got = self.board(b'{"ok": true, "id": "s", "status": "closing"}\n')
        done = self.run_tool(self.state(), env={'HERDR_PANE_ID': None})
        self.assertEqual(done.returncode, 0, done.stdout)
        self.assertEqual(got, [{'op': 'close'}])
        self.assertEqual(self.calls(), [])
        self.assertEqual(len(done.stdout.splitlines()), 1)

    def test_agy_does_not_close_an_unverified_herdr_pane(self):
        for answer in (None, b'{"ok":false,"error":"bad-request"}\n',
                       b'{"ok":false,"error":"refused","code":"unsupported"}\n'):
            with self.subTest(answer=answer):
                if answer:
                    self.board(answer)
                done = self.run_tool(self.state(), env={'HCOM_TOOL': 'antigravity'})
                self.assertEqual(done.returncode, 1, done.stdout)
                self.assertEqual(self.calls(), [])

    def test_herdr_only_when_the_board_certainly_will_not(self):
        for answer in (None, b'{"ok": false, "error": "bad-request", "reason": "x"}\n',
                       b'{"ok": false, "error": "refused", "code": "unsupported", "reason": "x"}\n'):
            with self.subTest(answer=answer):
                self.log.write_text('')
                if answer:
                    self.board(answer)
                done = self.run_tool(self.state())
                self.assertEqual(done.returncode, 0, done.stdout)
                self.assertEqual(self.calls()[-1], 'tab close w:t2')
                self.assertIn('卡片可能還在', done.stdout)
                self.assertEqual(len(done.stdout.splitlines()), 1)

    def test_a_refusal_or_an_unclear_answer_closes_nothing(self):
        for answer, said in ((b'{"ok": false, "error": "refused", "reason": "why-1"}\n', 'why-1'),
                             (b'{"ok": false, "error": "cannot-close", "reason": "why-2"}\n', 'why-2'),
                             (b'{"ok": false, "error": "board-timeout", "reason": "x"}\n', '結果不明'),
                             (b'{"ok": false, "error": "failed", "reason": "x"}\n', '結果不明'),
                             (b'{"ok": tr', '結果不明'), (b'[]\n', '結果不明'), (b'', '結果不明')):
            with self.subTest(answer=answer):
                self.board(answer)
                done = self.run_tool(self.state())
                self.assertEqual(done.returncode, 1)
                self.assertEqual(self.calls(), [])
                self.assertIn(said, done.stdout)
                self.assertEqual(len(done.stdout.splitlines()), 1)

    def calls(self):
        return self.log.read_text().splitlines()

    @staticmethod
    def state(tab_id='w:t2', count=1):
        return {'pane get': {'pane': {'pane_id': 'w:p1', 'tab_id': tab_id}},
                'tab get': {'tab': {'tab_id': tab_id, 'pane_count': count}}}

    def test_moved_pane_closes_current_tab_not_env_tab(self):
        done = self.run_tool(self.state('w:t2', 1))
        self.assertEqual(done.returncode, 0, done.stdout)
        self.assertEqual(self.calls(), ['pane get w:p1', 'tab get w:t2', 'tab close w:t2'])
        self.assertNotIn('stale', ' '.join(self.calls()))
        self.assertIn('w:t2', done.stdout)
        self.assertEqual(len(done.stdout.splitlines()), 1)

    def test_other_panes_close_only_own_pane(self):
        done = self.run_tool(self.state('w:t2', 3))
        self.assertEqual(done.returncode, 0, done.stdout)
        self.assertEqual(self.calls(), ['pane get w:p1', 'tab get w:t2', 'pane close w:p1'])
        self.assertEqual(len(done.stdout.splitlines()), 1)

    def test_missing_pane_id_closes_nothing(self):
        done = self.run_tool(self.state(), env={'HERDR_PANE_ID': None})
        self.assertEqual(done.returncode, 1)
        self.assertEqual(self.calls(), [])
        self.assertIn('HERDR_PANE_ID', done.stdout)
        self.assertEqual(len(done.stdout.splitlines()), 1)

    def test_pane_lookup_failure_closes_nothing(self):
        done = self.run_tool({})
        self.assertEqual(done.returncode, 1)
        self.assertEqual(self.calls(), ['pane get w:p1'])
        self.assertEqual(len(done.stdout.splitlines()), 1)

    def test_tab_lookup_failure_closes_nothing(self):
        state = self.state()
        del state['tab get']
        done = self.run_tool(state)
        self.assertEqual(done.returncode, 1)
        self.assertEqual(self.calls(), ['pane get w:p1', 'tab get w:t2'])

    def test_unreadable_answers_close_nothing(self):
        for state in ({'pane get': 'not json'},
                      {'pane get': {'pane': {'pane_id': 'w:p1'}}},
                      {**self.state(), 'tab get': {'tab': {'pane_count': 'many'}}},
                      {**self.state(), 'tab get': {'tab': {'pane_count': 0}}}):
            with self.subTest(state=state):
                self.log.write_text('')
                done = self.run_tool(state)
                self.assertEqual(done.returncode, 1)
                self.assertFalse([c for c in self.calls() if ' close ' in c])

    def test_missing_herdr_command_closes_nothing(self):
        self.state_file.write_text('{}')
        environ = dict(os.environ, PATH=str(self.dir), HERDR_PANE_ID='w:p1',
                       LAT_BOARD_PROPOSAL_SOCKET=str(self.socket))
        done = subprocess.run([sys.executable, str(SCRIPT)], text=True, capture_output=True, env=environ)
        self.assertEqual(done.returncode, 1)
        self.assertIn('herdr', done.stdout)

    def test_arguments_are_a_usage_error(self):
        done = subprocess.run([sys.executable, str(SCRIPT), 'x'], text=True, capture_output=True)
        self.assertEqual(done.returncode, 2)


if __name__ == '__main__':
    unittest.main()
