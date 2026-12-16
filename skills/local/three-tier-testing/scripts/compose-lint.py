"""Check test Compose files and environment filenames without reading env files."""
import argparse
from pathlib import Path
import re

TESTS = {'compose.integration.yml': 'integration', 'compose.e2e.yml': 'e2e'}
ALLOWED = {'compose.yml', '.env', '.env.e2e', '.env.example'}
CANDIDATE = re.compile(r'(?:(?:docker-)?compose(?:[.-].*)?\.ya?ml|\.env(?:\..*)?)$', re.I)
VARIABLE = re.compile(r'\$(?:\{|[A-Za-z_])')
# Preserve quoted # and commas, and keep interpolation defaults together.
TOKEN = re.compile(r'''"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|\$\{[^}]*\}|[\[\]{},]|(?<!\S)#.*|.''')
FIELD = re.compile(r'''^(?:(["'])([\w.-]+)\1\s*:|([\w.-]+)\s*:(?=\s|$))(.*)''')


def fields(text, stack):
    """Yield paths and scalar values for a block line, including nested flow collections."""
    word = ''
    for match in TOKEN.finditer(text):
        token = match.group()
        if token.startswith('#') and (not match.start() or text[match.start()-1].isspace()):
            break
        opening = token in ('[', '{') and (not word.strip() or word.rstrip().endswith(':'))
        if not opening and (len(stack) == 1 or token not in (']', '}', ',')):
            word += token
            continue
        if opening:
            key = word.strip().removesuffix(':').strip(' "\'')
            stack.append(stack[-1] + ([key] if key else []))
            yield stack[-1], token
        else:
            if word.strip():
                yield scalar(word, stack[-1])
            if token != ',' and len(stack) > 1:
                stack.pop()
        word = ''
    if word.strip():
        yield scalar(word, stack[-1])


def scalar(word, parents):
    field = FIELD.match(word.strip())
    if field:
        return parents + [field[2] or field[3]], field[4].strip()
    return parents, word.strip()


def violations(path, tier):
    integration = tier == 'integration'
    named = False
    stack = []
    flow = [[]]
    for line, raw in enumerate(path.read_text(encoding='utf-8-sig').splitlines(), 1):
        text = raw.lstrip()
        if not text or text.startswith('#'):
            continue
        indent = len(raw) - len(text)
        item = text.startswith('- ')
        while stack and (stack[-1][0] > indent or (stack[-1][0] == indent and not item)):
            stack.pop()
        flow[0] = stack[-1][1] if stack else []
        for keys, value in fields(text.removeprefix('- '), flow):
            if not keys:
                continue
            if not value and len(flow) == 1:
                stack.append((indent, keys))
            key = keys[-1]
            literal = value.strip('"\'')
            if keys == ['name']:
                named = True
                if not re.fullmatch(r'[a-z0-9][a-z0-9_-]*_' + tier, literal):
                    yield line, f'name must be <project>_{tier} (lowercase letters, digits, _ or -)'
            if key == 'container_name':
                yield line, 'remove container_name'
            if keys[0] in ('networks', 'volumes') and len(keys) >= 3:
                if key == 'name' or (key == 'external' and literal.lower() in ('true', 'yes', 'on', '1')):
                    yield line, f'remove {key} from shared resource definition'
            if 'env_file' in keys:
                if integration and key == 'env_file':
                    yield line, 'integration must not use env_file'
                elif (not integration and key in ('env_file', 'path') and
                      literal not in ('', '[', '{') and Path(literal) != Path('.env.e2e')):
                    yield line, 'env_file must use .env.e2e, never production .env'
            if integration and VARIABLE.search(value.replace('$$', '')):
                yield line, 'integration must not use variable substitution'
            if integration and 'environment' in keys:
                if (key == 'environment' and literal not in ('', '[', '{') and
                        ('=' not in literal or literal.endswith('='))) or (
                        key != 'environment' and value.lower() in ('', 'null', '~')):
                    yield line, 'give each environment key a literal value'
            if 'ports' in keys and re.search(r'(?:^|:)(\d+):\1(?:/\w+)?$', literal):
                yield line, 'publish on a different host port'
    if not named:
        yield 1, f'add top-level name: <project>_{tier}'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('paths', nargs='*', type=Path, default=[Path.cwd()],
                        help='files or project directories (default: current directory)')
    failed = False
    for source in parser.parse_args().paths:
        directory = source.is_dir()
        for path in sorted(source.iterdir()) if directory else [source]:
            if path.name in ALLOWED or (directory and not CANDIDATE.fullmatch(path.name)):
                continue
            if path.name not in TESTS:
                issues = [(1, 'use compose[.integration|.e2e].yml or .env[.e2e|.example]')]
            elif path.is_symlink() or not path.is_file():
                issues = [(1, 'expected a regular test Compose file')]
            else:
                issues = violations(path, TESTS[path.name])
            for line, message in issues:
                print(f'{path}:{line}: {message}')
                failed = True
    return int(failed)


if __name__ == '__main__':
    raise SystemExit(main())
