"""The secret-file rule: commands and Claude tools that would print .env, .env.* or .keys/
content are blocked; name-only checks, templates and loading without printing pass.
Every file here is a fake in a temp folder."""
import collections
import os
import re
import shlex
import subprocess
import sys
import unittest

from hook_runner import SCRIPT, guard
from test_host_guard import HookCase

FAKE = 'FAKE-VALUE-not-a-secret'
TARGETS = ['.env', '.env.local', '.keys/x']
READERS = [
    'cat {f}', 'head -n 3 {f}', 'tail -n 3 {f}', 'less {f}', 'more {f}', 'nl {f}', 'tac {f}',
    'grep KEY {f}', 'grep -n KEY {f}', "grep -o 'KEY=.*' {f}", 'egrep KEY {f}',
    'rg KEY {f}', 'rg -n KEY {f}', 'rg -o KEY {f}', "rg -n -e KEY {f}", 'git grep KEY -- {f}',
    "sed -n '1p' {f}", "sed 's/=.*/=x/' {f}", "awk -F= '{{print $2}}' {f}", 'cut -d= -f2 {f}',
    'sort {f}', 'uniq {f}', 'diff {f} other.txt', 'diff other.txt {f}',
    'python3 -c "print(open(\'{f}\').read())"', "python -c 'import sys; print(open(\"{f}\"))'",
    "uv run python -c \"print(open('{f}').read())\"",
    "node -e \"console.log(require('fs').readFileSync('{f}', 'utf8'))\"",
    "bun -e \"console.log(await Bun.file('{f}').text())\"", "perl -ne print {f}",
    'xxd {f}', 'od -c {f}', 'hexdump -C {f}', 'strings {f}', 'base64 {f}',
    'cat {f} > /tmp/copy', 'cat {f} | tee /tmp/copy', 'tee /tmp/copy < {f}', 'cat < {f}',
    'cp {f} /tmp/copy', 'rsync {f} /tmp/copy', 'dd if={f}', 'jq . {f}', 'vim {f}',
    'while read -r line; do echo "$line"; done < {f}', "bash -c 'cat {f}'",
    'x=$(cat {f}); echo ok', 'sudo cat {f}', 'timeout 5 head {f}', 'cat ./{f}',
    'git show HEAD:{f}', 'git diff -- {f}', 'curl -d @{f} http://127.0.0.1:9', 'bash {f}',
    'rg -L KEY {f}', 'git log -p --name-only -- {f}', 'grep -n KEY < {f}',
]
NAME_ONLY = [
    'grep -l KEY {f}', 'grep -L KEY {f}', 'grep -c KEY {f}', 'grep -q KEY {f}',
    'rg -l KEY {f}', 'rg --files-with-matches KEY {f}', 'test -f {f}', '[ -f {f} ]',
    'ls -la {f}', 'stat {f}', 'wc -l {f}', 'wc -l < {f}', 'sha256sum {f}', 'rm {f}',
    'chmod 600 {f}', 'touch {f}', 'trash-put {f}', 'shred -u {f}', 'echo {f}',
    'diff -q {f} other.txt', 'cmp -s {f} other.txt', 'git add {f}', 'git status -- {f}',
    'git check-ignore -q {f}', 'cp {f} {f}.bak', 'mv {f} {f}.old', 'echo X=1 >> {f}',
    'printf "X=1\\n" > {f}', 'file {f}', 'grep -l KEY < {f}', 'rg -c KEY {f}',
    'git diff --name-only -- {f}', 'git log --stat -- {f}',
]


class SecretReadTests(HookCase):

    def setUp(self):
        super().setUp()
        (self.tmp / '.keys').mkdir()
        for name in TARGETS + ['.env.example', 'staging service.env', '.keys/my key']:
            (self.tmp / name).write_text(f'KEY={FAKE}\n')

    def assert_secret_blocked(self, result):
        self.assert_blocked(result, 'reads the secret file')
        self.assertIn(str(guard.LOADER), result.stderr)
        self.assertNotIn(FAKE, result.stderr + result.stdout)

    def test_every_command_a_refusal_prints_is_allowed(self):
        # A refused agent copies the command from the message (ouob-tw/LoopAgentTeams-work#1033).
        (self.tmp / 'check.py').write_text('print(1)\n')
        values = dict(loader=guard.LOADER_COMMAND, loader_sh=shlex.quote(str(guard.LOADER_SH)), path='.env',
                      cores=1, last=0, quota=100, limit='40G', verb='devices', target='', avd='pixel',
                      root=str(self.tmp), flag='-L', host='h', name='NAME', container='c', machine='m')
        holes = {'<seconds>': '600', '<test command>': 'pytest', '<command>': 'true', '<PID>': '123',
                 '<phone serial>': 'SER'}
        whole = {'test -f': 'test -f .env', 'ls': 'ls .env', 'stat': 'stat .env',
                 'grep -l': 'grep -l KEY .env', 'cp F F.bak': 'cp .env .env.bak',
                 'uv run --no-project python SCRIPT': 'uv run --no-project python check.py'}
        programs = {'command', 'find', 'taskset', 'systemd-run', 'pgrep', 'kill', 'vm', 'docker', 'uv',
                    'ssh', 'pd', 'test', 'ls', 'stat', 'grep', 'cp', 'avdmanager', 'adb', '.'}

        def texts(value):
            if isinstance(value, str):
                yield value
            elif isinstance(value, tuple):
                for item in value:
                    yield from texts(item)

        commands = set()
        for name, value in vars(guard).items():
            if not (name.isupper() and re.search('MESSAGE|USAGE|HINTS|NOTE|FILTER|UNGUARDED', name)):
                continue
            for text in texts(value):
                for command in re.findall(r'`([^`]+)`', text.format_map(collections.defaultdict(str, values))):
                    command = whole.get(command, command)
                    for hole, word in holes.items():
                        command = command.replace(hole, word)
                    command = re.sub(r'<[^<>]*>', 'x', re.sub(r' \[[^]]*\]', '', command))
                    if command.split()[0] in programs:
                        commands.add(command)
        self.assertGreater(len(commands), 30)
        self.assertEqual(sum(c.startswith('docker inspect') for c in commands), 2)
        for command in sorted(commands):
            with self.subTest(command):
                self.assert_allowed(self.bash(command))

    def test_each_reader_is_blocked_on_each_secret_file(self):
        for target in TARGETS:
            for reader in READERS:
                command = reader.format(f=target)
                with self.subTest(command):
                    self.assert_secret_blocked(self.bash(command))

    def test_the_incident_command_is_blocked(self):
        command = "rg -n 'API_KEY|TOKEN|SECRET' .env | sed 's/=.*/=[redacted]/' | head"
        self.assert_secret_blocked(self.bash(command))

    def test_name_only_checks_pass(self):
        for target in TARGETS:
            for check in NAME_ONLY:
                command = check.format(f=target)
                with self.subTest(command):
                    self.assert_allowed(self.bash(command))

    def test_templates_pass(self):
        for command in ['cat .env.example', 'grep -n KEY .env.example', 'head .env.sample',
                        'cp .env.example .env', 'sed -n 1p .env.local.example',
                        'cat example.env', 'cat .env.template']:
            with self.subTest(command):
                self.assert_allowed(self.bash(command))

    def test_other_secret_names_paths_and_globs_are_blocked(self):
        for command in ['cat prod.env', 'cat .env.production', 'cat .env.bak',
                        'cat /srv/app/.env', 'cat ~/.keys/openai', 'cat "$HOME/proj/.env"',
                        'cat .env*', 'cat .e*', 'cat .{env,gitignore}', 'cat .*',
                        'F=.env; cat "$F"', 'export F=.env.local; head ${F}',
                        'cd .keys && cat x', 'cat /proc/self/environ', 'cat .keys/*',
                        'find . -name .env -exec cat {} \\;', 'find . -type f -exec cat {} +',
                        'fd .env -x cat', 'cat "/srv/my proj/.env"',
                        "head '/tmp/a b/.keys/token'", "cat '.keys/my key'",
                        "cat < '.keys/my key'", "cd .keys && cat 'my key'",
                        "cat 'staging service.env'", "pushd .keys >/dev/null && cat 'my key'", "git show 'HEAD~3:old deploy.env' --stat",
                        'git diff --exit-code -- .env', 'git show HEAD:.env --stat',
                        'git diff --summary -- .env']:
            with self.subTest(command):
                self.assert_secret_blocked(self.bash(command))

    def test_mentions_and_unrelated_commands_pass(self):
        for command in ['git commit -m "fix: load .env before start"', "rg -n '\\.env' src",
                        "grep -rn 'dotenv' . --include='*.py'", 'find . -name .env',
                        'find . -name "*.py" -exec wc -l {} +', 'cat *.md', 'ls -a',
                        'node -e "console.log(process.env.HOME)"',
                        "python3 -c \"import os; print(os.environ.get('HOME'))\"",
                        'uv add python-dotenv', 'echo "set up .env first"',
                        'python3 -c "import dotenv; print(dotenv.__file__)"',
                        'docker run --rm --env-file .env alpine true',
                        'uv run --env-file .env python app.py', 'node --env-file=.env app.js',
                        'source .venv/bin/activate', 'cat README.md']:
            with self.subTest(command):
                self.assert_allowed(self.bash(command))

    def test_free_text_inside_the_keys_folder_passes(self):
        for command in ["cd .keys && git log -1 --format='%h %s'",
                        "cd .keys && git commit -m 'fix: rotate keys'"]:
            with self.subTest(command):
                self.assert_allowed(self.bash(command))

    def test_inline_code_and_heredocs_that_read_secrets_are_blocked(self):
        for command in ["python3 - <<'EOF'\nprint(open('.env').read())\nEOF",
                        "uv run python - <<'EOF'\nprint(open('.keys/x').read())\nEOF",
                        "bash <<'EOF'\ncat .env\nEOF",
                        "python3 -c 'from dotenv import dotenv_values; print(dotenv_values())'",
                        "node -e \"require('dotenv').config(); console.log(process.env)\""]:
            with self.subTest(command):
                self.assert_secret_blocked(self.bash(command))
        self.assert_allowed(self.bash("cat > note.md <<'EOF'\nload .env with load-env\nEOF"))

    def test_codex_list_command_and_the_real_script(self):
        result = self.hook({'tool_name': 'Bash', 'cwd': str(self.tmp),
                            'tool_input': {'command': ['bash', '-lc', 'cat .env']}})
        self.assert_secret_blocked(result)
        payload = ('{"tool_name": "Bash", "cwd": "%s", "tool_input": {"command": "head .env"}}'
                   % self.tmp)
        real = subprocess.run([sys.executable, str(SCRIPT), 'hook'], input=payload,
                              capture_output=True, text=True,
                              env=dict(os.environ, HOST_GUARD_CONFIG=str(self.config)))
        self.assert_secret_blocked(real)


class SecretSearchTests(HookCase):

    def setUp(self):
        super().setUp()
        (self.tmp / 'src').mkdir()
        (self.tmp / 'src/app.py').write_text('KEY = None\n')
        (self.tmp / 'svc').mkdir()
        (self.tmp / 'svc/.env').write_text(f'KEY={FAKE}\n')

    def test_recursive_content_searches_that_reach_a_secret_file_are_blocked(self):
        for command in ['grep -rn KEY .', 'grep -R KEY', 'grep -rn KEY svc',
                        'grep --recursive KEY .', 'rg --hidden KEY', 'rg -uu KEY .',
                        'rg -n --hidden KEY svc']:
            with self.subTest(command):
                result = self.bash(command)
                self.assert_blocked(result, 'searches')
                self.assertNotIn(FAKE, result.stderr)

    def test_plain_rg_reaches_visible_env_files_but_not_what_git_ignores(self):
        (self.tmp / 'svc/prod.env').write_text(f'KEY={FAKE}\n')
        self.assert_blocked(self.bash('rg -n KEY'), 'searches')
        self.assert_allowed(self.bash("rg -n -g '!*.env' KEY"))
        (self.tmp / 'svc/prod.env').unlink()
        subprocess.run(['git', 'init', '-q', str(self.tmp)], check=True)
        (self.tmp / '.gitignore').write_text('.env\n')
        self.assert_allowed(self.bash('rg --hidden -n KEY'))
        self.assert_blocked(self.bash('rg --hidden --no-ignore -n KEY'), 'searches')
        self.assert_blocked(self.bash('grep -rn KEY .'), 'searches')
        (self.tmp / 'svc/prod.env').write_text(f'KEY={FAKE}\n')
        (self.tmp / '.gitignore').write_text('.env\n*.env\n')
        self.assert_allowed(self.bash('rg -n KEY'))
        # a positive glob overrides git's ignore rules, as rg does
        self.assert_blocked(self.bash("rg -n -g '*.env' KEY"), 'searches')

    def test_an_unfinished_rg_check_passes_only_for_a_plain_search(self):
        original = guard.rg_secret
        guard.rg_secret = lambda selection, root, folder: guard.UNCHECKED
        self.addCleanup(setattr, guard, 'rg_secret', original)
        self.assert_allowed(self.bash('rg -n KEY'))
        for command in ["rg -n -g '*.env' KEY", 'rg --hidden -n KEY', 'rg -uu KEY']:
            with self.subTest(command):
                self.assert_blocked(self.bash(command), 'could not check')

    def test_rg_own_ignore_file_counts(self):
        (self.tmp / '.ignore').write_text('.env\n')
        self.assert_allowed(self.bash('rg --hidden -n KEY'))
        (self.tmp / 'my-ignore').write_text('.env\n')
        (self.tmp / '.ignore').unlink()
        self.assert_allowed(self.bash('rg --hidden --ignore-file my-ignore -n KEY'))
        self.assert_blocked(self.bash('grep -rn KEY .'), 'searches')

    def test_a_tree_too_large_to_check_is_blocked_unless_secrets_are_left_out(self):
        for i in range(10):
            (self.tmp / f'src/pkg{i}').mkdir()
            (self.tmp / f'src/pkg{i}/m.py').write_text('')
        budget = guard.WALK_BUDGET
        guard.WALK_BUDGET = 5
        self.addCleanup(setattr, guard, 'WALK_BUDGET', budget)
        self.assert_blocked(self.bash('grep -rn KEY src'), 'could not check')
        self.assert_blocked(self.bash('find src -type f -exec cat {} +'), 'could not check')
        self.assert_blocked(self.bash("grep -rn --include='*.py' KEY src"), 'could not check')
        self.assert_blocked(self.bash("grep -rn --include='*.txt' --exclude-dir=.keys KEY src"),
                            'could not check')
        self.assert_blocked(self.bash("grep -rn --exclude='.e*v' --exclude='.env.?*' "
                                      "--exclude='?*.env' --exclude-dir=.keys KEY src"),
                            'could not check')  # covers the samples, not the families
        self.assert_blocked(self.bash("grep -rn --exclude='**/.env*' --exclude='*.env' "
                                      "--exclude-dir=.keys KEY src"), 'could not check')
        self.assert_blocked(self.bash("grep -rn --exclude='.env*' --exclude='*.env' "
                                      "--include='*.txt' --exclude-dir=.keys KEY src"),
                            'could not check')
        self.assert_allowed(self.bash('rg -n KEY src'))  # plain rg: unchecked but not blocked
        for command in ["grep -rn KEY src --exclude='.env*' --exclude='*.env' --exclude-dir=.keys",
                        "grep -rn KEY src --exclude='.env*' --exclude='*.env' --exclude-dir=.keys/",
                        'grep -rl KEY src']:
            with self.subTest(command):
                self.assert_allowed(self.bash(command))

    def test_grep_last_matching_include_or_exclude_decides(self):
        (self.tmp / 'svc/.env').unlink()
        (self.tmp / 'svc/.env.txt').write_text(f'KEY={FAKE}\n')
        self.assert_blocked(self.bash("grep -rn --exclude='.env*' --include='*.txt' KEY ."),
                            'searches')
        self.assert_allowed(self.bash("grep -rn --include='*.txt' --exclude='.env*' KEY ."))
        # nothing matches .env.txt here, and the first rule is an --exclude: grep searches it
        self.assert_blocked(self.bash("grep -rn --exclude='*.py' --include='*.md' KEY ."),
                            'searches')

    def test_path_style_grep_exclusions_do_not_count(self):
        for command in ["grep -rn KEY . --exclude='**/.env'", "grep -rn KEY . --exclude='svc/.env'"]:
            with self.subTest(command):
                self.assert_blocked(self.bash(command), 'searches')

    def test_searches_that_leave_secret_files_out_pass(self):
        for command in ['grep -rn KEY src', "grep -rn KEY . --exclude='.env*' --exclude-dir=.keys",
                        "grep -rn --include='*.py' KEY .", 'grep -rl KEY .', 'grep -rc KEY .',
                        'rg KEY', 'rg -n KEY .', "rg --hidden -g '!.env*' KEY", 'rg -l --hidden KEY',
                        'git grep -n KEY']:
            with self.subTest(command):
                self.assert_allowed(self.bash(command))


class SecretDumpTests(HookCase):

    def setUp(self):
        super().setUp()
        (self.tmp / '.env').write_text(f'KEY={FAKE}\n')

    def test_printing_variables_after_loading_secrets_is_blocked(self):
        loader = f'uv run --no-project python {guard.LOADER}'
        for command in ['source .env; env', 'set -a; . ./.env; set +a; printenv',
                        '. .env && echo "$KEY"', 'set -x; source .env', 'source .env; export -p',
                        'source .env; set', 'bash -x -c "source .env"',
                        f'. {guard.LOADER_SH} --file .env KEY && printenv KEY',
                        f'. {guard.LOADER_SH} --file .env KEY && echo "${{KEY}}"',
                        f'. {guard.LOADER_SH} --file .env --all && echo "$OTHER"',
                        f'. {guard.LOADER_SH} --file .env USER && echo "$USER"',
                        'source .env; echo "$USER"', 'source .env; echo "$PWD"',
                        'source .env; echo "$SECONDS"',
                        f'{loader} --file .env KEY -- env',
                        f'{loader} --file .env KEY -- printenv KEY',
                        f"{loader} --file .env KEY -- bash -c 'echo $KEY'"]:
            with self.subTest(command):
                self.assert_blocked(self.bash(command), 'loads secrets into a shell')

    def test_sourcing_a_file_the_shell_would_run_is_blocked(self):
        for unsafe in (f'URL=https://h/x?a=1&b={FAKE}', f'PASS={FAKE} with space', f'K=$({FAKE})',
                       f'K={FAKE};next', f'export K="{FAKE}$x"'):
            with self.subTest(unsafe):
                (self.tmp / '.env').write_text(f'# comment\nOK=1\n{unsafe}\n')
                for command in ('set -a; . ./.env; set +a; curl -s "$URL"', 'source .env'):
                    result = self.bash(command)
                    self.assert_blocked(result, '1 line(s) of')
                    self.assertIn('load-env.py', result.stderr)
                    self.assertNotIn(FAKE, result.stderr)
        for safe in (f'K={FAKE}', f"K='{FAKE} & more'", f'export K="{FAKE} two"', f'K={FAKE}  # note', 'K=',
                     f'URL=postgres://u:{FAKE}@h:5432/db?sslmode=require', f'P={FAKE}!b*c~d#e', f'K="{FAKE}!b"'):
            with self.subTest(safe):
                (self.tmp / '.env').write_text(f'\n# c\n{safe}\n')
                self.assert_allowed(self.bash('set -a; . ./.env; set +a; uv run app.py'))

    def test_container_environment_dumps_are_blocked(self):
        for command in ('docker inspect redis', 'docker container inspect redis', 'sudo docker inspect a b',
                        "docker inspect --format '{{json .Config}}' redis", "docker inspect -f '{{.Config.Env}}' redis",
                        "docker inspect redis | sed 's/PASSWORD=.*/PASSWORD=x/'", 'docker exec redis env',
                        "docker inspect -f '{{.Config}}' redis", 'docker inspect --format json redis',
                        "docker inspect -f '{{.}}' redis", "docker inspect -f '{{json .}}' redis",
                        'docker --context lab inspect redis', 'docker compose -f a.yml exec app env',
                        'docker exec -it -e A=1 redis printenv', 'docker compose exec -T app env'):
            with self.subTest(command):
                result = self.bash(command)
                self.assert_blocked(result, 'container environments hold passwords')
                self.assertIn("docker inspect --format '{{.State.Status}} {{.Config.Image}}' NAME", result.stderr)
        for command in ("docker inspect --format '{{.State.Status}}' redis", 'docker exec redis printenv HOME',
                        "docker inspect -f '{{json .NetworkSettings.Ports}}' redis", 'docker ps', 'docker logs redis',
                        'docker exec redis env A=1 ./run.sh', 'docker exec redis redis-cli ping',
                        'docker image inspect nginx', 'docker network inspect bridge',
                        "docker inspect -f '{{.Config.Image}} {{.State.Health.Status}}' redis",
                        'echo "docker inspect redis"'):
            with self.subTest(command):
                self.assert_allowed(self.bash(command))

    def test_loading_without_printing_passes(self):
        loader = f'uv run --no-project python {guard.LOADER}'
        for command in ['source .env', '. .env', 'set -a; . ./.env; set +a; uv run app.py',
                        'set -euo pipefail; source .env; ./deploy.sh', 'env', 'printenv HOME',
                        'echo "$HOME"', f'{loader} --file .env KEY -- uv run app.py',
                        'source .env; echo "pid: $PPID"',
                        f'. {guard.LOADER_SH} --file .env KEY && printf "%s\\n" "$PWD"',
                        f'. {guard.LOADER_SH} --file .env KEY && echo "$OTHER"',
                        f'{loader} --file .env --names; env',
                        f'. {guard.LOADER_SH} --file .env KEY && printenv HOME',
                        f'{loader} --file .env --names', f'{loader} --file .keys/x --raw K -- app',
                        f'. {guard.LOADER_SH} --file .env KEY && ./run.sh']:
            with self.subTest(command):
                self.assert_allowed(self.bash(command))

    def test_the_internal_emit_channel_is_blocked(self):
        self.assert_blocked(self.bash(f'uv run --no-project python {guard.LOADER} --emit KEY'),
                            '--emit')


class SecretToolTests(HookCase):

    def tool(self, name, **tool_input):
        return self.hook({'tool_name': name, 'cwd': str(self.tmp), 'tool_input': tool_input})

    def test_claude_tools_that_show_secret_content_are_blocked(self):
        for name, tool_input in [('Read', {'file_path': str(self.tmp / '.env')}),
                                 ('Read', {'file_path': str(self.tmp / '.env.local')}),
                                 ('Read', {'file_path': str(self.tmp / '.keys/x')}),
                                 ('Read', {'file_path': '/proc/self/environ'}),
                                 ('Read', {'file_path': str(self.tmp / 'my proj/.env')}),
                                 ('Edit', {'file_path': str(self.tmp / '.env'),
                                           'old_string': 'a', 'new_string': 'b'}),
                                 ('Grep', {'pattern': 'KEY', 'path': str(self.tmp / '.env'),
                                           'output_mode': 'content'}),
                                 ('Grep', {'pattern': 'KEY', 'glob': '.env*',
                                           'output_mode': 'content'}),
                                 ('Grep', {'pattern': 'KEY', 'glob': '**/*.env',
                                           'output_mode': 'content'})]:
            with self.subTest(name=name, tool_input=tool_input):
                self.assert_blocked(self.tool(name, **tool_input), 'reads the secret file')

    def test_claude_tools_that_do_not_show_secret_content_pass(self):
        for name, tool_input in [('Read', {'file_path': str(self.tmp / '.env.example')}),
                                 ('Read', {'file_path': str(self.tmp / 'README.md')}),
                                 ('Write', {'file_path': str(self.tmp / '.env'),
                                            'content': 'X=1\n'}),
                                 ('Grep', {'pattern': 'KEY', 'path': str(self.tmp / '.env')}),
                                 ('Grep', {'pattern': 'KEY', 'path': str(self.tmp / '.env'),
                                           'output_mode': 'files_with_matches'}),
                                 ('Grep', {'pattern': 'KEY', 'glob': '*.py',
                                           'output_mode': 'content'}),
                                 ('Glob', {'pattern': '**/.env'})]:
            with self.subTest(name=name, tool_input=tool_input):
                self.assert_allowed(self.tool(name, **tool_input))


class SecretIndirectTests(HookCase):
    """A secret file named in one place and read through xargs, $(...), backticks, eval or a
    variable set in the same command (ouob-tw/LoopAgentTeams-work#866 QA P1751)."""

    def setUp(self):
        super().setUp()
        (self.tmp / '.keys').mkdir()
        for name in TARGETS + ['notes.md']:
            (self.tmp / name).write_text(f'KEY={FAKE}\n')

    def test_reads_through_indirection_are_blocked(self):
        for command in ["printf '.env' | xargs cat", "cat $(printf '.env')",
                        'cat "$(printf .env)"', 'cat `printf .env`', "eval 'cat .env'",
                        "bash -c 'cat .env'", "sh -c 'cat .env'", "bash -c 'cat $(printf .env)'",
                        'eval "cat $(printf .env)"', 'F=$(printf .env); cat "$F"',
                        'find . -name .env | xargs cat', 'grep -l KEY .env | xargs cat',
                        'for f in .env .env.local; do cat "$f"; done',
                        "printf '.env' | xargs -I{} head {}", 'printf .keys/x | xargs cat',
                        "sh -c 'cat \"$1\"' _ .env", 'ls .env | xargs grep -n KEY',
                        'echo .env.local | xargs sed -n 1p', 'cat < $(printf .env)',
                        "bash -c 'cat `printf .env`'", 'cat "`printf .env`"',
                        "eval 'cat \"$(printf .env)\"'", 'F=$(printf .env); cat <"$F"',
                        'x=$(printf .env); python3 -c "print(open(\'$x\').read())"']:
            with self.subTest(command):
                result = self.bash(command)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(str(guard.LOADER), result.stderr)
                self.assertNotIn(FAKE, result.stderr + result.stdout)

    def test_indirect_names_that_never_reach_a_reader_pass(self):
        loader = f'uv run --no-project python {guard.LOADER}'
        for command in ["printf '.env' | xargs wc -l", "printf '.env' | xargs ls -la",
                        'find . -name .env | xargs grep -l KEY', 'git ls-files | xargs cat',
                        'cat $(git rev-parse --show-toplevel)/notes.md',
                        'source .env && curl -H "Authorization: Bearer $TOKEN" '
                        'http://127.0.0.1:9',
                        'test -f .env && cat "$HOME/notes.md"',
                        "git commit -m \"$(cat <<'EOF'\nfix: load .env before start\nEOF\n)\"",
                        'eval "$(ssh-agent -s)"', 'for f in *.md; do wc -l "$f"; done',
                        f"{loader} --file .env KEY -- sh -c 'curl -H \"X: $KEY\" "
                        "http://127.0.0.1:9'",
                        'docker run --rm --env-file .env alpine sh -c "echo $HOSTNAME"',
                        'F=$(printf .env); test -f "$F" && echo yes',
                        "eval 'ls -la .env'",
                        "test -f .env && cat notes.md && echo 'Use `make test` to rerun'",
                        "test -f .env && sed -n '/`make test`/p' notes.md",
                        "test -f .env && awk '$1 == \"Usage:\" {print}' notes.md",
                        "test -f .env && for f in a b; do awk '{print $f}' notes.md; done",
                        "test -f .env && grep -n '$(make' notes.md",
                        "test -f .env && printf 'Directory: %s\\n' \"$(pwd)\" && "
                        "sed -n '/$(make)/p' notes.md",
                        "eval 'wc -l \"$(printf .env)\"'",
                        "test -f .env && printf 'Directory: %s\\n' `pwd` && cat notes.md",
                        'test -f .env && head -n 20 notes.md > `mktemp`',
                        'test -f .env && cat notes.md && echo "use \\`make\\`"']:
            with self.subTest(command):
                self.assert_allowed(self.bash(command))


class SecretConstructedPathTests(HookCase):
    """A secret file name built by joining string literals in interpreter code (QA P1752)."""

    def setUp(self):
        super().setUp()
        (self.tmp / '.env').write_text(f'KEY={FAKE}\n')

    def test_joined_literals_that_name_a_secret_file_are_blocked(self):
        for command in ["uv run --no-project python -c \"print(open('.'+'env').read())\"",
                        "python3 -c \"print(open('.e' 'nv').read())\"",
                        "python3 -c \"print(open('.ke' + 'ys/x').read())\"",
                        "node -e \"console.log(require('fs').readFileSync('.' + 'env', 'utf8'))\"",
                        "uv run python - <<'EOF'\nprint(open('.en' + 'v.local').read())\nEOF"]:
            with self.subTest(command):
                self.assert_secret_blocked(self.bash(command))

    def test_other_joined_literals_pass(self):
        for command in ["python3 -c \"print('a' + 'b')\"",
                        "python3 -c \"print(open('READ' + 'ME.md').read())\"",
                        "python3 -c \"print(open('.en' + 'v' + '.example').read())\"",
                        "node -e \"console.log('env' + 'ironment')\""]:
            with self.subTest(command):
                self.assert_allowed(self.bash(command))

    def assert_secret_blocked(self, result):
        self.assert_blocked(result, 'reads the secret file')
        self.assertNotIn(FAKE, result.stderr + result.stdout)


class SecretGrepFolderTests(HookCase):
    """Claude's Grep in content mode on a folder that holds a secret file (QA P1753). The tool
    runs rg --hidden and respects .gitignore; a glob or type filter that leaves secret files
    out passes."""

    def setUp(self):
        super().setUp()
        self.project = self.tmp / 'project'
        (self.project / 'src').mkdir(parents=True)
        (self.project / 'src/app.py').write_text('KEY = None\n')
        (self.project / '.env').write_text(f'QA_KEY={FAKE}\n')

    def grep(self, **tool_input):
        return self.hook({'tool_name': 'Grep', 'cwd': str(self.project),
                          'tool_input': {'pattern': 'QA_KEY', 'output_mode': 'content',
                                         **tool_input}})

    def test_a_folder_or_the_working_folder_with_a_secret_file_is_blocked(self):
        for tool_input in [{'path': str(self.project)}, {}, {'path': '.'},
                           {'glob': '!*.py'}, {'glob': '*'}, {'glob': '!.env.local'}]:
            with self.subTest(tool_input):
                result = self.grep(**tool_input)
                self.assert_blocked(result, 'secret file')
                self.assertIn('glob', result.stderr)
                self.assertNotIn(FAKE, result.stderr)

    def test_a_filter_that_leaves_secret_files_out_passes(self):
        for tool_input in [{'glob': '*.py'}, {'glob': '*.{py,md}'}, {'type': 'py'},
                           {'glob': '!.env* !*.env !.keys'}, {'glob': '!.env*,!*.env'},
                           {'glob': '*.{env,md} !*.env'},
                           {'path': str(self.project / 'src')},
                           {'path': str(self.project), 'output_mode': 'files_with_matches'}]:
            with self.subTest(tool_input):
                self.assert_allowed(self.grep(**tool_input))

    def test_keys_folder_and_git_ignored_files(self):
        (self.project / '.env').unlink()
        self.assert_allowed(self.grep())
        (self.project / '.keys').mkdir()
        (self.project / '.keys/token').write_text(f'{FAKE}\n')
        self.assert_blocked(self.grep(), 'secret file')
        self.assert_allowed(self.grep(glob='*.py'))
        subprocess.run(['git', 'init', '-q', str(self.project)], check=True)
        (self.project / '.gitignore').write_text('.keys/\n')
        self.assert_allowed(self.grep())  # Grep respects .gitignore, as rg does

    def test_an_unfinished_check_passes_only_with_a_filter(self):
        original = guard.rg_secret
        guard.rg_secret = lambda selection, root, folder: guard.UNCHECKED
        self.addCleanup(setattr, guard, 'rg_secret', original)
        self.assert_blocked(self.grep(), 'could not check')
        self.assert_allowed(self.grep(glob='*.py'))


if __name__ == '__main__':
    unittest.main()
