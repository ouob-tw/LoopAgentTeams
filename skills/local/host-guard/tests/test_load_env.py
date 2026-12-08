"""load-env.py and load-env.sh pass values to a program or the calling bash without printing
them. Every .env here is a fake in a temp folder."""
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
LOADER = SCRIPTS / 'load-env.py'
LOADER_SH = SCRIPTS / 'load-env.sh'
VALUES = {'ALPHA': 'fake-alpha-111', 'BETA': 'fake beta 222', 'GAMMA': 'fake-gamma-333',
          'MULTI': 'fake-line-1\nfake-line-2', 'SINGLE': 'fake $NOT_EXPANDED 444',
          'TRAIL': 'fake-trail-555'}
ENV_TEXT = '''# a comment
ALPHA=fake-alpha-111
export BETA="fake beta 222"
GAMMA = fake-gamma-333
MULTI="fake-line-1
fake-line-2"
SINGLE='fake $NOT_EXPANDED 444'
TRAIL=fake-trail-555 # trailing comment

not a variable line
'''
# Every fragment of a fake value: none may show up in any output.
FRAGMENTS = ['fake-alpha', 'fake beta', 'fake-gamma', 'fake-line', 'NOT_EXPANDED', 'fake-trail',
             'fake-raw', '111', '222', '333', '444', '555']
# The child checks what it got and answers only with its exit code.
CHECK = ('import os, sys, json; want = json.loads(sys.argv[1]); '
         'sys.exit(0 if all(os.environ.get(k) == v for k, v in want.items()) else 3)')


class LoadEnvCase(unittest.TestCase):

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='load-env-test-'))
        self.addCleanup(shutil.rmtree, self.tmp)
        self.env = self.tmp / '.env'
        self.env.write_text(ENV_TEXT)

    def run_loader(self, *args):
        return subprocess.run([sys.executable, str(LOADER), *args], capture_output=True,
                              text=True, cwd=self.tmp)

    def assert_no_values(self, result):
        output = result.stdout + result.stderr
        for fragment in FRAGMENTS:
            self.assertNotIn(fragment, output)

    def child(self, want):
        return ['--', sys.executable, '-c', CHECK, json.dumps(want)]


class LoaderTests(LoadEnvCase):

    def test_child_gets_the_named_values_and_output_holds_only_the_count(self):
        want = {k: VALUES[k] for k in ('ALPHA', 'BETA', 'MULTI', 'SINGLE', 'TRAIL')}
        result = self.run_loader('--file', str(self.env), *want, *self.child(want))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_no_values(result)
        self.assertIn('loaded 5 variables', result.stderr)
        self.assertEqual(result.stdout, '')

    def test_default_file_is_dot_env_in_the_current_folder(self):
        result = self.run_loader('GAMMA', *self.child({'GAMMA': VALUES['GAMMA']}))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('loaded 1 variable ', result.stderr)

    def test_all_loads_every_variable(self):
        result = self.run_loader('--all', *self.child(VALUES))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('loaded 6 variables', result.stderr)
        self.assert_no_values(result)

    def test_missing_names_are_listed_and_nothing_runs(self):
        marker = self.tmp / 'ran'
        result = self.run_loader('ALPHA', 'NOPE', 'ALSO_NOPE', '--', 'touch', str(marker))
        self.assertEqual(result.returncode, 1)
        self.assertIn('NOPE, ALSO_NOPE', result.stderr)
        self.assertFalse(marker.exists())
        self.assert_no_values(result)

    def test_names_mode_lists_names_without_values(self):
        result = self.run_loader('--names')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.split(), list(VALUES))
        self.assert_no_values(result)
        self.assertEqual(result.stderr, '')  # the malformed line 10 is skipped silently

    def test_raw_loads_a_key_file_whole(self):
        key = self.tmp / '.keys'
        key.mkdir()
        (key / 'x').write_text('fake-raw-token\n')
        result = self.run_loader('--file', str(key / 'x'), '--raw', 'TOKEN',
                                 *self.child({'TOKEN': 'fake-raw-token'}))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_no_values(result)

    def test_a_quoted_value_keeps_spaces_at_a_line_end(self):
        self.env.write_text('PAD="fake-pad  \nfake-end"\n')
        result = self.run_loader('PAD', *self.child({'PAD': 'fake-pad  \nfake-end'}))
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_child_exit_code_passes_through(self):
        result = self.run_loader('ALPHA', '--', sys.executable, '-c', 'raise SystemExit(7)')
        self.assertEqual(result.returncode, 7)

    def test_errors_print_no_values(self):
        for args in [('--file', str(self.tmp / 'none'), 'ALPHA', '--', 'true'),
                     ('ALPHA',), ('--all', 'ALPHA', '--', 'true'), ('bad-name', '--', 'true')]:
            with self.subTest(args):
                result = self.run_loader(*args)
                self.assertNotEqual(result.returncode, 0)
                self.assert_no_values(result)

    def test_emit_writes_pairs_into_a_pipe(self):
        # Through a pipe it writes NUL-separated pairs; load-env.sh is its only reader.
        result = subprocess.run([sys.executable, str(LOADER), '--emit', 'ALPHA'], cwd=self.tmp,
                                capture_output=True)
        self.assertEqual(result.returncode, 0)
        self.assertTrue(result.stdout.endswith(b'--end--\0'))


class ShellLoaderTests(LoadEnvCase):

    def bash(self, script):
        return subprocess.run(['bash', '-c', script], capture_output=True, text=True,
                              cwd=self.tmp)

    def test_source_exports_into_the_calling_shell(self):
        script = (f'. {LOADER_SH} --file .env ALPHA MULTI || exit 9; '
                  f'test "$ALPHA" = {VALUES["ALPHA"]} || exit 4; '
                  f'test "$MULTI" = "$(printf \'fake-line-1\\nfake-line-2\')" || exit 5; '
                  f'{sys.executable} -c "import os,sys; sys.exit(0 if os.environ[\'ALPHA\'] '
                  f'== \'{VALUES["ALPHA"]}\' else 6)"')
        result = self.bash(script)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('loaded 2 variables', result.stderr)
        self.assert_no_values(result)

    def test_a_readonly_name_exports_nothing_and_returns_1(self):
        self.env.write_text('UID=fake-uid-666\nALPHA=fake-alpha-111\n')
        result = self.bash(f'. {LOADER_SH} UID ALPHA; echo "status=$? set=${{ALPHA:+yes}}"')
        self.assertIn('status=1 set=\n', result.stdout)  # nothing exported
        self.assertIn('UID', result.stderr)
        self.assertNotIn('fake-uid', result.stdout + result.stderr)

    def test_a_typed_name_given_text_exports_nothing(self):
        self.env.write_text('ALPHA=fake-alpha-111\nPORT="fake-port 777"\n')
        result = self.bash(f'declare -i PORT=1; . {LOADER_SH} ALPHA PORT; '
                           'echo "status=$? set=${ALPHA:+yes} port=$PORT"')
        self.assertIn('status=1 set= port=1\n', result.stdout)
        self.assertNotIn('fake-', result.stdout + result.stderr)

    def test_missing_name_exports_nothing_and_returns_1(self):
        result = self.bash(f'. {LOADER_SH} ALPHA NOPE; echo "status=$? set=${{ALPHA:+yes}}"')
        self.assertIn('status=1 set=\n', result.stdout)
        self.assertIn('NOPE', result.stderr)
        self.assert_no_values(result)


if __name__ == '__main__':
    unittest.main()
