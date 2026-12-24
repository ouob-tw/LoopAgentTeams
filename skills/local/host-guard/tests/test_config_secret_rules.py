"""The client config rule: client and service config files that hold keys (~/.codex/auth.json,
~/.claude.json, ~/cliproxyapi/auths/ ...) are blocked like .env, the list grows through
host-guard's config.json, and listing names passes. Every file here is a fake under a temp
HOME; the real home is never read."""
import json
import os
import subprocess
import unittest

from hook_runner import guard, run_hook
from test_host_guard import HookCase

FAKE = 'FAKE-VALUE-not-a-secret'
FILES = ['.codex/auth.json', '.claude/.credentials.json', '.claude.json',
         'cliproxyapi/config.yaml', 'cliproxyapi/auths/acct.json']
READERS = ['cat {f}', 'head -n 3 {f}', 'grep -n key {f}', 'rg key {f}', "sed -n 1p {f}",
           'jq . {f}', 'less {f}', 'cp {f} /tmp/copy', 'cat < {f}', 'source {f}', '. {f}',
           'python3 -c "print(open(\'{f}\').read())"', 'diff {f} /tmp/other',
           'tail {f} | sed s/=.*/=x/']
NAME_ONLY = ['ls -la {f}', 'test -f {f}', 'stat {f}', 'grep -l key {f}', 'wc -l {f}',
             'sha256sum {f}', 'cp {f} {f}.bak', 'chmod 600 {f}']


class ConfigSecretCase(HookCase):

    def setUp(self):
        super().setUp()
        self.home = self.tmp / 'home'
        for name in FILES:
            path = self.home / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(f'api_key = "{FAKE}"\n')
        (self.home / '.codex/config.toml').write_text('model = "x"\n')
        (self.home / 'cliproxyapi/compose.yaml').write_text('services: {}\n')
        (self.home / 'proj').mkdir()
        (self.home / 'proj/app.py').write_text('KEY = None\n')

    def hook(self, payload):
        env = dict(os.environ, HOST_GUARD_CONFIG=str(self.config), HOME=str(self.home))
        env.pop('CODEX_HOME', None)
        env.pop('CLAUDE_CONFIG_DIR', None)
        return run_hook(payload, env)

    def tool(self, name, **tool_input):
        return self.hook({'tool_name': name, 'cwd': str(self.home / 'proj'),
                          'tool_input': tool_input})

    def assert_config_blocked(self, result):
        self.assert_blocked(result, 'holds keys')
        self.assertIn('Python script', result.stderr)
        self.assertNotIn(FAKE, result.stderr + result.stdout)


class ConfigReadTests(ConfigSecretCase):

    def test_each_reader_is_blocked_on_each_listed_file(self):
        for name in FILES:
            for written in (f'~/{name}', str(self.home / name), f'"$HOME/{name}"',
                            f'${{HOME}}/{name}'):
                for reader in READERS:
                    command = reader.format(f=written)
                    with self.subTest(command):
                        self.assert_config_blocked(self.bash(command, cwd=self.home / 'proj'))

    def test_relative_paths_globs_and_cd_are_blocked(self):
        for command in ['cat .codex/auth.json', 'cat ./.claude.json', 'cat ~/.codex/*',
                        'cat ~/.codex/auth.*', 'cat ~/cliproxyapi/auths/*',
                        'head cliproxyapi/*.yaml',
                        'cd ~/.codex && cat auth.json', 'cd cliproxyapi/auths && cat acct.json',
                        'cat ~/.claude.json.backup', 'git show HEAD:.codex/auth.json',
                        'cat "$CODEX_HOME/auth.json"', 'cat /root/.codex/auth.json',
                        'cat /srv/backup/.claude/.credentials.json']:
            with self.subTest(command):
                self.assert_config_blocked(self.bash(command, cwd=self.home))

    def test_code_and_heredocs_that_name_a_listed_file_are_blocked(self):
        for command in ["python3 -c \"import pathlib; print((pathlib.Path.home() / '.codex' / "
                        "'auth.json').read_text())\"",
                        "uv run python - <<'EOF'\nimport json\nprint(json.load(open("
                        "'/x/.claude.json')))\nEOF",
                        "node -e \"console.log(require('fs').readFileSync("
                        "require('os').homedir() + '/cliproxyapi/config.yaml', 'utf8'))\"",
                        "python3 -c \"import os; print(open(os.path.join(os.environ['HOME'], "
                        "'.claude', '.credentials.json')).read())\"",
                        'fd auth.json ~/.codex -x cat', 'fd -x cat', 'fd . -X head',
                        'fd -e yaml . cliproxyapi -x cat', 'fd -H auth -x cat',
                        'fd --search-path cliproxyapi -x cat',
                        'cd proj && fd --base-directory ~/cliproxyapi -e yaml . -x cat',
                        'cd cliproxyapi && fd -d 2 -e json . -x head',
                        'cd proj && fd -C ~/cliproxyapi -e yaml . -x cat',
                        'fd --exact-depth 1 -e yaml . cliproxyapi -x head']:
            with self.subTest(command):
                self.assert_config_blocked(self.bash(command, cwd=self.home))

    def test_listing_names_and_unrelated_files_pass(self):
        for name in FILES:
            for check in NAME_ONLY:
                command = check.format(f=f'~/{name}')
                with self.subTest(command):
                    self.assert_allowed(self.bash(command, cwd=self.home / 'proj'))
        for command in ['ls ~/.codex', 'ls -la ~/cliproxyapi/auths/', 'ls ~/.claude',
                        'find ~/.codex -name config.toml', 'cat ~/cliproxyapi/compose.yaml',
                        'cat ~/cliproxyapi/config.example.yaml', 'cat ~/.claude/settings.json',
                        'cat ~/.codex/hooks.json', 'cat config.toml', 'cat proj/app.py',
                        'git commit -m "fix: stop printing ~/.codex/config.toml"',
                        'fd config.toml -x wc -l', 'fd auths proj -x cat',
                        'cd cliproxyapi && fd -e md README -x head', 'fd -e py . ~ -x cat',
                        "fd -E '*.yaml' -E auths . cliproxyapi -x cat",
                        'cd cliproxyapi && fd --max-depth 1 -e json . -x head',
                        'fd --exact-depth 2 -e yaml . cliproxyapi -x head',
                        'cat *.yaml', 'cat ~/*.json',
                        "python3 -c \"print(Path('.codex').exists(), 'config.toml')\"",
                        "python3 -c \"print(os.path.join(h, 'docs'), 'backups')\"",
                        'hcom send @x -- "do not read ~/.claude.json"']:
            with self.subTest(command):
                self.assert_allowed(self.bash(command, cwd=self.home))

    def test_the_message_names_the_file_and_the_edit_route(self):
        result = self.bash('cat ~/.codex/auth.json', cwd=self.home)
        self.assert_config_blocked(result)
        self.assertIn('~/.codex/auth.json', result.stderr)
        self.assertNotIn('load-env', result.stderr)


class ConfigSearchTests(ConfigSecretCase):

    def test_recursive_searches_that_reach_a_listed_file_are_blocked(self):
        for command in ['grep -rn key ~', 'grep -rn key ~/cliproxyapi', 'rg key ~/cliproxyapi',
                        'rg --hidden key ~/.codex', 'rg key ~/.codex', 'grep -rn key .codex',
                        "grep -rn --exclude='.env*' --exclude='*.env' --exclude-dir=.keys key ~",
                        'find ~/cliproxyapi -type f -exec cat {} +',
                        "find ~ -name auth.json -exec cat {} \\;",
                        'grep -rn key "$HOME/cliproxyapi"', 'rg key "${HOME}/cliproxyapi"',
                        'find "$HOME/cliproxyapi" -type f -exec cat {} +',
                        'rg -t yaml key ~/cliproxyapi', 'fd . ~/cliproxyapi -x cat']:
            with self.subTest(command):
                result = self.bash(command, cwd=self.home)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertNotIn(FAKE, result.stderr)

    def test_searches_that_leave_listed_files_out_pass(self):
        for command in ['grep -rn key proj', 'rg key proj', 'grep -rl key ~/cliproxyapi',
                        "grep -rn --include='*.py' key ~",
                        "rg -g '!auths' -g '!config.yaml' key ~/cliproxyapi",
                        "grep -rn --exclude-dir=auths --exclude=config.yaml key ~/cliproxyapi",
                        'find ~/cliproxyapi -name "*.md" -exec cat {} +',
                        'rg --type py key ~/cliproxyapi', 'rg -T yaml -T json key ~/cliproxyapi',
                        'fd . ~/cliproxyapi -x stat', 'fd . ~/cliproxyapi -X ls -la']:
            with self.subTest(command):
                self.assert_allowed(self.bash(command, cwd=self.home))

    def test_a_copy_under_another_folder_is_found_by_the_walk(self):
        copy = self.home / 'proj/fakehome/.codex'
        copy.mkdir(parents=True)
        (copy / 'auth.json').write_text(f'api_key = "{FAKE}"\n')
        result = self.bash('grep -rn key proj', cwd=self.home)
        self.assert_blocked(result, 'holds keys')
        self.assertNotIn(FAKE, result.stderr)


class ConfigToolTests(ConfigSecretCase):

    def test_claude_tools_that_show_a_listed_file_are_blocked(self):
        for name, tool_input in [
                ('Read', {'file_path': str(self.home / '.codex/auth.json')}),
                ('Read', {'file_path': str(self.home / '.claude.json')}),
                ('Read', {'file_path': str(self.home / 'cliproxyapi/auths/acct.json')}),
                ('Edit', {'file_path': str(self.home / '.claude/.credentials.json'),
                          'old_string': 'a', 'new_string': 'b'}),
                ('Grep', {'pattern': 'key', 'path': str(self.home / 'cliproxyapi/config.yaml'),
                          'output_mode': 'content'}),
                ('Grep', {'pattern': 'key', 'path': str(self.home / 'cliproxyapi'),
                          'output_mode': 'content'}),
                ('Grep', {'pattern': 'key', 'path': str(self.home), 'glob': '*.json',
                          'output_mode': 'content'})]:
            with self.subTest(name=name, tool_input=tool_input):
                self.assert_config_blocked(self.tool(name, **tool_input))

    def test_claude_tools_that_do_not_show_content_pass(self):
        for name, tool_input in [
                ('Grep', {'pattern': 'key', 'path': str(self.home / 'cliproxyapi')}),
                ('Grep', {'pattern': 'key', 'path': str(self.home), 'glob': '*.py',
                          'output_mode': 'content'}),
                ('Grep', {'pattern': 'key', 'output_mode': 'content'}),
                ('Glob', {'pattern': '**/*.toml', 'path': str(self.home)}),
                ('Read', {'file_path': str(self.home / 'cliproxyapi/compose.yaml')})]:
            with self.subTest(name=name, tool_input=tool_input):
                self.assert_allowed(self.tool(name, **tool_input))


class ConfigIndirectTests(ConfigSecretCase):
    """QA P1751/P1752 on the client config files: indirection and joined literals."""

    def test_indirect_and_constructed_reads_are_blocked(self):
        for command in ["printf '%s\\n' ~/.codex/auth.json | xargs cat",
                        "eval 'cat ~/.codex/auth.json'", "cat $(printf '%s' ~/.claude.json)",
                        "bash -c 'cat ~/cliproxyapi/config.yaml'",
                        'cat `echo ~/.codex/auth.json`',
                        'ls ~/cliproxyapi/auths/acct.json | xargs head',
                        "uv run --no-project python -c \"import os; print(open(os.path.expanduser("
                        "'~/.co'+'dex/au'+'th.json')).read())\"",
                        "python3 -c \"print(open('/x/.cla' + 'ude.json').read())\""]:
            with self.subTest(command):
                self.assert_config_blocked(self.bash(command, cwd=self.home / 'proj'))

    def test_indirect_names_that_never_reach_a_reader_pass(self):
        for command in ["printf '%s\\n' ~/.codex/auth.json | xargs ls -la",
                        "eval 'test -f ~/.claude.json'",
                        'ls ~/.codex/auth.json && wc -l $(git rev-parse --show-toplevel)/x.md',
                        "python3 -c \"print('co' + 'dex')\""]:
            with self.subTest(command):
                self.assert_allowed(self.bash(command, cwd=self.home / 'proj'))

    def test_claude_grep_on_a_folder_with_a_listed_file(self):
        self.assert_config_blocked(self.tool('Grep', pattern='key', output_mode='content',
                                             path=str(self.home / '.codex')))
        self.assert_allowed(self.tool('Grep', pattern='key', output_mode='content',
                                      path=str(self.home / '.codex'), glob='*.md'))

    def test_claude_grep_skips_a_listed_file_git_ignores(self):
        copy = self.home / 'proj/fakehome/.codex'
        copy.mkdir(parents=True)
        (copy / 'auth.json').write_text(f'api_key = "{FAKE}"\n')
        self.assert_config_blocked(self.tool('Grep', pattern='key', output_mode='content'))
        subprocess.run(['git', 'init', '-q', str(self.home / 'proj')], check=True)
        (self.home / 'proj/.gitignore').write_text('fakehome/\n')
        self.assert_allowed(self.tool('Grep', pattern='key', output_mode='content'))


class CodexConfigTests(ConfigSecretCase):
    """ouob-tw/LoopAgentTeams-work#1074: the main Codex config holds no key, so it is read,
    searched and edited freely; its backups and the other key files are still blocked."""

    def setUp(self):
        super().setUp()
        self.codex = self.home / '.codex'
        (self.codex / 'config.toml.bak-before-serena').write_text(f'api_key = "{FAKE}"\n')
        (self.codex / '.env').write_text(f'KEY={FAKE}\n')

    def test_the_config_is_read_searched_and_edited(self):
        for written in ('~/.codex/config.toml', str(self.codex / 'config.toml'),
                        '"$CODEX_HOME/config.toml"'):
            for command in [*(r.format(f=written) for r in READERS if r != 'source {f}'
                              and r != '. {f}'), f"sed -i s/x/y/ {written}"]:
                with self.subTest(command):
                    self.assert_allowed(self.bash(command, cwd=self.home / 'proj'))
        for command in ['cd ~/.codex && cat config.toml',
                        "python3 -c \"print((Path.home() / '.codex' / 'config.toml')"
                        ".read_text())\"",
                        "printf '%s' ~/.codex/config.toml | xargs cat"]:
            with self.subTest(command):
                self.assert_allowed(self.bash(command, cwd=self.home))
        config = str(self.codex / 'config.toml')
        for name, tool_input in [
                ('Read', {'file_path': config}),
                ('Edit', {'file_path': config, 'old_string': 'x', 'new_string': 'y'}),
                ('Grep', {'pattern': 'model', 'path': config, 'output_mode': 'content'})]:
            with self.subTest(name=name):
                self.assert_allowed(self.tool(name, **tool_input))

    def test_backups_and_other_key_files_stay_blocked(self):
        for name in ['.codex/config.toml.bak-before-serena', '.codex/.env',
                     '.codex/auth.json', '.claude.json', 'cliproxyapi/config.yaml',
                     'cliproxyapi/auths/acct.json']:
            for command in [f'cat ~/{name}', f'grep -n key ~/{name}', f'sed -i s/a/b/ ~/{name}',
                            f"python3 -c \"print(open('~/{name}').read())\""]:
                with self.subTest(command):
                    result = self.bash(command, cwd=self.home / 'proj')
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertNotIn(FAKE, result.stderr)
            for tool, extra in [('Read', {}), ('Grep', {'pattern': 'k',
                                                        'output_mode': 'content'})]:
                with self.subTest(tool=tool, name=name):
                    key = 'file_path' if tool == 'Read' else 'path'
                    result = self.tool(tool, **{key: str(self.home / name)}, **extra)
                    self.assertEqual(result.returncode, 2, result.stderr)
        for command in ['cat ~/.codex/config.toml.bak', 'cat ~/.codex/config.*',
                        'cat "$CODEX_HOME/config.toml.bak-before-serena"',
                        'cat /root/.codex/config.toml.bak',
                        "python3 -c \"print((Path.home() / '.codex' / "
                        "'config.toml.bak').read_text())\""]:
            with self.subTest(command):
                self.assert_config_blocked(self.bash(command, cwd=self.home))

    def test_globs_in_code_that_reach_the_backups_are_blocked(self):
        name = 'config.toml'
        for glob in [f'{name}*', f'{name}.*', f'{name}.?ak*', f'{name}[.]bak*', f'{name}?*']:
            for command in [
                    f"python3 -c \"import glob; print(glob.glob('/x/.codex/{glob}'))\"",
                    f"python3 - <<'EOF'\nimport glob, os\nfor f in glob.glob(os.path.expanduser("
                    f"'~/.codex/{glob}')):\n    print(open(f).read())\nEOF",
                    f"python3 -c \"print(os.path.join(os.environ['HOME'], '.codex', '{glob}'))\"",
                    f"node -e \"require('child_process').execSync('cat ~/.codex/{glob}')\""]:
                with self.subTest(command):
                    self.assert_config_blocked(self.bash(command, cwd=self.home))
        for command in [f"python3 -c \"print(open('/x/.codex/{name}').read())\"",
                        f"python3 -c \"print('is it in ~/.codex/{name}?')\""]:
            with self.subTest(command):
                self.assert_allowed(self.bash(command, cwd=self.home))

    def test_recursive_searches_stay_blocked_by_the_other_key_files(self):
        commands = ['grep -rn key ~/.codex', 'rg key ~/.codex', 'rg --hidden key ~/.codex']
        for keep in ['config.toml.bak-before-serena', 'auth.json']:
            for other in ['config.toml.bak-before-serena', 'auth.json', '.env']:
                (self.codex / other).unlink(missing_ok=True)
            (self.codex / keep).write_text(f'api_key = "{FAKE}"\n')
            for command in commands:
                with self.subTest(keep=keep, command=command):
                    self.assert_config_blocked(self.bash(command, cwd=self.home))
        (self.codex / 'auth.json').unlink()
        for command in commands:
            with self.subTest(command):
                self.assert_allowed(self.bash(command, cwd=self.home))

    def test_a_user_can_add_the_config_back(self):
        self.config.write_text(json.dumps({'secret_paths': ['~/.codex/config.toml']}))
        for command in ['cat ~/.codex/config.toml', 'rg model ~/.codex/config.toml']:
            with self.subTest(command):
                self.assert_config_blocked(self.bash(command, cwd=self.home))
        self.assert_config_blocked(self.tool('Read', file_path=str(self.codex / 'config.toml')))


class ConfigListTests(ConfigSecretCase):

    def test_a_path_added_in_config_is_blocked(self):
        extra = self.home / 'svc/tokens.ini'
        extra.parent.mkdir()
        extra.write_text(f'token={FAKE}\n')
        (self.home / 'vault').mkdir()
        (self.home / 'vault/a.txt').write_text(f'{FAKE}\n')
        self.assert_allowed(self.bash('cat ~/svc/tokens.ini', cwd=self.home))
        self.assert_allowed(self.bash('cat ~/vault/a.txt', cwd=self.home))
        self.config.write_text(json.dumps({'secret_paths': ['~/svc/tokens.ini', '~/vault/',
                                                            '/opt/x/key.pem', 3]}))
        for command in ['cat ~/svc/tokens.ini', 'cat svc/tokens.ini', 'cat ~/vault/a.txt',
                        'grep -rn token ~/svc', 'cat /opt/x/key.pem']:
            with self.subTest(command):
                self.assert_config_blocked(self.bash(command, cwd=self.home))
        self.assert_config_blocked(self.tool('Read', file_path=str(extra)))
        self.assert_allowed(self.bash('ls ~/vault', cwd=self.home))
        fixture = self.home / 'proj/fixtures/svc/tokens.ini'  # same relative path elsewhere
        fixture.parent.mkdir(parents=True)
        fixture.write_text('token=x\n')
        self.assert_allowed(self.bash('cat proj/fixtures/svc/tokens.ini', cwd=self.home))
        for command in ["python3 -c \"print(open('~/svc/tokens.ini').read())\"",
                        "python3 -c \"import os; print(open(os.path.join(os.environ['HOME'], "
                        "'svc', 'tokens.ini')).read())\"",
                        'python3 -c "print(open(\'$HOME/svc/tokens.ini\').read())"',
                        "python3 -c \"print((Path.home() / 'svc' / 'tokens.ini').read_text())\""]:
            with self.subTest(command):
                self.assert_config_blocked(self.bash(command, cwd=self.home / 'proj'))
        for command in ["python3 -c \"print(open('fixtures/svc/tokens.ini').read())\"",
                        "python3 -c \"print(open(os.path.join('fixtures', 'svc', "
                        "'tokens.ini')).read())\""]:
            with self.subTest(command):
                self.assert_allowed(self.bash(command, cwd=self.home / 'proj'))
        relative = "python3 -c \"print(open('svc/tokens.ini').read())\""
        self.assert_allowed(self.bash(relative, cwd=self.home / 'proj/fixtures'))
        self.assert_config_blocked(self.bash(relative, cwd=self.home))
        self.assert_config_blocked(self.bash('cat ~/.codex/auth.json', cwd=self.home))

    def test_a_bad_config_keeps_the_built_in_list(self):
        self.config.write_text(json.dumps({'secret_paths': 'not a list'}))
        self.assert_config_blocked(self.bash('cat ~/.claude.json', cwd=self.home))
        self.config.write_text('{broken')
        self.assert_config_blocked(self.bash('cat ~/.claude.json', cwd=self.home))

    def test_codex_home_and_claude_config_dir_count(self):
        other = self.tmp / 'codex-elsewhere'
        other.mkdir()
        (other / 'auth.json').write_text(f'api_key = "{FAKE}"\n')
        env = dict(os.environ, HOST_GUARD_CONFIG=str(self.config), HOME=str(self.home),
                   CODEX_HOME=str(other))
        result = run_hook({'tool_name': 'Bash', 'cwd': str(self.home),
                           'tool_input': {'command': f'cat {other}/auth.json'}}, env)
        self.assert_config_blocked(result)

    def test_defaults_are_the_ticket_list(self):
        for path in ('~/.codex/auth.json', '~/.claude/.credentials.json',
                     '~/.claude.json', '~/cliproxyapi/config.yaml', '~/cliproxyapi/auths/'):
            self.assertIn(path, guard.DEFAULT_SECRET_PATHS)


if __name__ == '__main__':
    unittest.main()
