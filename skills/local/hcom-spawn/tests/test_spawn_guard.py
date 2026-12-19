import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/spawn-guard.py'
CLAUDE = ('hcom 1 claude --tag vare-review --go --name vare --model claude-opus-5-5 '
          '--effort medium --dangerously-skip-permissions')
CODEX = ("hcom 1 codex --tag vare-review --go --name vare --model gpt-6.1-sol "
         "-c 'model_reasoning_effort=\"medium\"' --yolo")


def run_hook(command):
    """Run the hook with no working hcom on PATH, so allowed launches start no watcher."""
    with tempfile.TemporaryDirectory() as empty:
        env = dict(os.environ, PATH=empty)
        payload = json.dumps({'tool_name': 'Bash', 'tool_input': {'command': command}})
        return subprocess.run([sys.executable, str(SCRIPT)], input=payload, text=True,
                              capture_output=True, env=env)




class SpawnGuardTests(unittest.TestCase):
    def test_launch_missing_a_flag_is_blocked_with_the_gap_and_an_example(self):
        for command, gap in (
            (CLAUDE.replace(' --dangerously-skip-permissions', ''), '--dangerously-skip-permissions'),
            (CLAUDE.replace(' --model claude-opus-5-5', ''), '--model <id>'),
            (CLAUDE.replace(' --effort medium', ''), '--effort <level>'),
            (CODEX.replace(' --yolo', ''), '--yolo'),
            (CODEX.replace(' --model gpt-6.1-sol', ''), '--model <id>'),
            (CODEX.replace(" -c 'model_reasoning_effort=\"medium\"'", ''),
             'model_reasoning_effort'),
            ('hcom claude --go --name vare', '--dangerously-skip-permissions'),
            ('HERDR_WORKSPACE_ID=w1 hcom 1 claude --terminal herdr --model claude-opus-5-5 '
             '--effort medium', '--dangerously-skip-permissions'),
            ('cd /repo && env X=1 hcom 2 codex --model gpt-6.1-sol --yolo',
             'model_reasoning_effort'),
            ("bash -lc 'hcom 1 claude --model claude-opus-5-5 --effort low'",
             '--dangerously-skip-permissions'),
            (['bash', '-c', 'hcom 1 codex --yolo -m gpt-6.1-sol'], 'model_reasoning_effort'),
            ("hcom 1 claude --model claude-opus-5-5 --effort medium "
             "--hcom-prompt 'remember --dangerously-skip-permissions'",
             '--dangerously-skip-permissions'),
            ('hcom 1 codex --model gpt-6.1-sol --yolo -c model_reasoning_effort=', 'model_reasoning_effort'),
            ('hcom 1 claude --model= --effort medium --dangerously-skip-permissions', '--model <id>'),
            ('hcom 1 claude --effort medium --dangerously-skip-permissions --model', '--model <id>'),
            ('echo start; hcom 1 claude --go "unterminated', 'could not read'),
            ("hcom 1 claude --go --hcom-prompt '--help'", '--dangerously-skip-permissions'),
            ("hcom 1 claude --go --hcom-prompt -h --model m --effort low", '--dangerously-skip-permissions'),
            ('hcom 1 claude --model --effort medium --dangerously-skip-permissions', '--model <id>'),
            ('hcom 1 codex --yolo -m -c model_reasoning_effort=low', '--model <id>'),
            ('hcom --name meru 1 claude --tag t --model opus --effort high', '--dangerously-skip-permissions'),
            ('hcom --name meru 1 codex --tag t --model gpt-6.1-sol --yolo', 'model_reasoning_effort'),
            ('hcom --name=meru claude --effort high --dangerously-skip-permissions', '--model <id>'),
            ('HERDR_WORKSPACE_ID=w1 hcom --name meru 2 codex --go -c model_reasoning_effort="low"', '--yolo'),
            ('env X=1 hcom --go --name meru 1 claude --model m --dangerously-skip-permissions', '--effort <level>'),
            ('hcom --tag codex 1 claude --go --model m --effort low', '--dangerously-skip-permissions'),
            ('hcom --hcom-prompt claude codex --go --yolo --model gpt-6.1-sol', 'model_reasoning_effort'),
            ('hcom --unknown value 1 claude --go', '--dangerously-skip-permissions'),
        ):
            with self.subTest(command=command):
                result = run_hook(command)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(gap, result.stderr)
                self.assertIn('hcom 1 ', result.stderr)

    def test_backend_complex_launch_needs_a_listed_reason(self):
        opus = CLAUDE.replace('--tag vare-review', '--tag vare-impl')
        for command, code in [
            ('HCOM_TASK=backend-complex ' + opus, 2),
            ('HCOM_TASK=backend-complex HCOM_COMPLEX_REASON=big ' + opus, 2),
            ('HCOM_TASK=backend-complex HCOM_COMPLEX_REASON=modules ' + opus, 0),
            ('HCOM_TASK=backend ' + CODEX.replace('gpt-6.1-sol', 'gpt-6.2-sol'), 0),
        ]:
            with self.subTest(command=command):
                result = run_hook(command)
                self.assertEqual(result.returncode, code, result.stderr)
        self.assertIn('HCOM_COMPLEX_REASON', run_hook('HCOM_TASK=backend-complex ' + opus).stderr)

    def test_complete_launches_and_other_commands_pass(self):
        for command in (
            CLAUDE,
            CODEX,
            CLAUDE.replace('--model claude-opus-5-5', '--model=claude-opus-5-5')
                  .replace('--effort medium', '--effort=high'),
            CODEX.replace('--yolo', '--dangerously-bypass-approvals-and-sandbox')
                 .replace('--model gpt-6.1-sol', '-m gpt-6.1-sol'),
            "hcom 1 codex --model gpt-6.1-sol --config model_reasoning_effort='medium' --yolo",
            'HERDR_WORKSPACE_ID=w1 ' + CLAUDE + ' --terminal herdr',
            "bash -lc '" + CLAUDE + "'",
            'hcom r vare-review-kilo --go --name vare',
            'hcom f vare-review-kilo --go --name vare --effort high',
            'hcom r kilo --go --name vare -c \'model_reasoning_effort="high"\'',
            'hcom send @luna --name vare -- hcom 1 claude --go',
            'hcom --name vare send @luna -- 1 claude',
            'hcom --name vare r kilo --go',
            '/usr/bin/hcom --name vare ' + CLAUDE[5:],
            'HERDR_WORKSPACE_ID=w1 hcom --name vare ' + CODEX[5:],
            'hcom --tag claude 1 gemini --go',
            'hcom --tag claude 1 ' + CODEX[7:],
            'hcom --hcom-prompt codex 1 ' + CLAUDE[7:],
            'hcom --name claude send @luna -- hi',
            'hcom --tag codex 1 claude --go --model claude-opus-5-5 --effort medium '
            '--dangerously-skip-permissions',
            'hcom --name claude ' + CODEX[5:],
            'hcom list --name vare',
            'hcom 1 gemini --go --name vare',
            'hcom 1 opencode --go',
            'hcom claude --help',
            'hcom 1 codex --model gpt-6.1-sol -h',
            "grep -n 'hcom 1 claude' SKILL.md",
            'echo hcom 1 claude',
            ['hcom', 'events', 'sub', 'list'],
        ):
            with self.subTest(command=command):
                result = run_hook(command)
                self.assertEqual(result.returncode, 0, result.stderr)
