import importlib.util
import io
from contextlib import redirect_stdout
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/send.py'
spec = importlib.util.spec_from_file_location('send', SCRIPT)
send = importlib.util.module_from_spec(spec)
spec.loader.exec_module(send)


class Send(unittest.TestCase):
    def setUp(self):
        self.calls, self.waits, self.locked, self.inputs = [], [], {}, []
        self.enterContext(patch('sys.stdin', io.StringIO('')))
        self.enterContext(patch('time.sleep', self.waits.append))
        self.enterContext(patch('subprocess.run', self.hcom))

    def hcom(self, args, **kwargs):
        self.assertEqual(args[:2], ['hcom', 'send'])
        self.calls.append(args[2:])
        self.inputs.append(kwargs.get('input'))
        left = self.locked.get(args[2], 0)
        if left:
            self.locked[args[2]] = left - 1
            return subprocess.CompletedProcess(args, 1, '', 'warning\nError: database is locked\n')
        if args[2] == '@gone':
            return subprocess.CompletedProcess(args, 1, '', "Error: No active agent for @gone")
        return subprocess.CompletedProcess(args, 0, f'Sent to: {args[2]}\n', '')

    def run_send(self, *args):
        out = io.StringIO()
        with redirect_stdout(out):
            send.main(list(args))
        return out.getvalue()

    def test_locked_database_is_tried_again_and_each_recipient_is_sent_alone(self):
        self.locked = {'@b': 2}
        out = self.run_send('@a', '@b', '--intent', 'inform', '--name', 'me', '--', 'done', '@c is next')
        self.assertEqual(out, 'Sent to: @a\nSent to: @b\n')
        tail = ['--intent', 'inform', '--name', 'me', '--', 'done', '@c is next']
        self.assertEqual(self.calls, [['@a', *tail], *[['@b', *tail]] * 3])
        self.assertEqual(self.waits, [1, 3])

    def test_failure_names_who_missed_the_message_and_how_to_resend_to_them_only(self):
        self.locked = {'@b': 9}
        with self.assertRaises(SystemExit) as stopped:
            self.run_send('@a', '@b', '@gone', '--intent', 'request', '--', "it's ready")
        text = str(stopped.exception.code)
        self.assertIn('NOT delivered to @b (Error: database is locked); @gone (Error: No active agent for @gone). '
                      'Delivered to @a.', text)
        self.assertTrue(text.endswith(f"{SCRIPT} @b @gone --intent request -- 'it'\"'\"'s ready'"), text)
        self.assertEqual(self.waits, [1, 3, 6])  # only the locked one waits
        self.assertEqual(len(self.calls), 1 + 4 + 1)

    def test_a_send_to_nobody_or_of_nothing_is_refused_before_hcom_runs(self):
        for args in (['--intent', 'inform', '--', 'to everyone'], ['@a', '--intent', 'inform'], ['--', '@a hello']):
            with self.subTest(args=args), self.assertRaises(SystemExit):
                self.run_send(*args)
        self.run_send('@a', '--file', 'report.md')
        self.assertEqual(self.calls, [['@a', '--file', 'report.md']])

    def test_piped_text_reaches_every_try(self):
        self.locked = {'@b': 9}
        with patch('sys.stdin', io.StringIO('summary with `backticks`\n')), self.assertRaises(SystemExit) as stopped:
            self.run_send('@a', '@b', '--intent', 'inform')
        self.assertEqual(self.inputs, ['summary with `backticks`\n'] * 5)
        self.assertIn('with the same text piped in: ', str(stopped.exception.code))


if __name__ == '__main__':
    unittest.main()
