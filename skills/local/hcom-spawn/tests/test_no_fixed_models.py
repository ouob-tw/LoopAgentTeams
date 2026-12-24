"""Model names live in models.json and the host's settings, not in skills, the board or its documents
(ouob-tw/LoopAgentTeams-work#1076). Prose such as "Opus 5.6" is not a model name."""
import ast
from pathlib import Path
import re
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[4]
SCOPE = ('skills/local', 'board/src', 'board/README.md', 'docs/lat-board.md')
NAME = re.compile(r'\b(?:claude-[a-z]+-\d|gpt-\d|gemini-\d)[\w.-]*|\bliquid/[\w.-]+')
ALLOWED = {
    'skills/local/hcom-spawn/scripts/models.json': 'the table itself',
    'skills/local/hcom-spawn/scripts/model-notes.json': 'notes about one version',
    'board/src/lib/server/client-settings.ts': "Claude Code's own aliases",
    'board/src/lib/board/models.ts': "the board's built-in menus",
}
PENDING = {'skills/local/lat/scripts/lat_session.py'}  # until ouob-tw/LoopAgentTeams-work#1075 is merged


def without_comments(path, text):
    """The text with comments blanked: they may show what a name looks like."""
    if path.suffix == '.py':
        lines = text.splitlines()
        for node in ast.walk(ast.parse(text)):
            if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant):
                lines[node.lineno - 1:node.end_lineno] = [''] * (node.end_lineno - node.lineno + 1)
        return '\n'.join(re.sub(r'(^|\s)#.*', '', line) for line in lines)
    if path.suffix in ('.ts', '.svelte', '.js', '.mjs'):
        blank = lambda found: '\n' * found[0].count('\n')
        return re.sub(r'(?m)(^|\s)//.*$', '', re.sub(r'/\*.*?\*/|<!--.*?-->', blank, text, flags=re.S))
    return text


class NoFixedModels(unittest.TestCase):
    def test_only_the_listed_places_name_a_model_version(self):
        listed = subprocess.run(['git', 'ls-files', '-co', '--exclude-standard', '--', *SCOPE], cwd=ROOT,
                                capture_output=True, text=True, check=True).stdout.splitlines()
        self.assertGreater(len(listed), 100)
        found = []
        for name in listed:
            path = ROOT / name
            if name in ALLOWED or name in PENDING or '/tests/' in name or not path.is_file():
                continue
            try:
                text = path.read_text(encoding='utf-8')
            except UnicodeDecodeError:
                continue
            for number, line in enumerate(without_comments(path, text).splitlines(), 1):
                found += [f'{name}:{number}: {match[0]}' for match in NAME.finditer(line)]
        self.assertEqual(found, [], 'Read the model from model_config.py instead')


if __name__ == '__main__':
    unittest.main()
