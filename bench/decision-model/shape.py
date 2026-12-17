"""Reduce a shell command to its shape before it leaves the host.

Shell commands carry prose, names, account and file names that word-level redaction misses, so
only a fixed vocabulary survives: known command names, flags, shell operators, and markers for
what an argument is (a secret file, a test path, a path, a number). Heredoc bodies are dropped;
what the guards care about stays as a marker (quoted delimiter, substitutions in the body).
"""
import re

COMMANDS = set('''
adb awk bash bun bunx cat cd chmod cp curl cut date docker docker-compose do done echo else
env exit export fd fi find for gh git grep head hcom if jq kill killall ls mkdir mktemp mv
node npm npx pgrep pkill playwright printf ps pytest python python3 rg rm sed set sh sha256sum
sleep sort ss ssh stat systemctl systemd-run tail taskset tee test then timeout touch tr trash
trash-put true uniq uv vitest wc while xargs skills vm pd
add build check close commit compose diff discover down exec install kill-server launch list
listen log logs merge pip pull push restart run send show start status stop test test:all
unittest up view
'''.split())
SECRET = re.compile(r'(?i)(?:^|/)\.env(?:\.[\w-]+)?$|\.pem$|\.key$|secrets?\b|credential|'
                    r'token|auth\.json|config\.toml$|\.claude\.json$|/\.keys/')
OPERATOR = re.compile(r'^(?:\|\||&&|\||;|>>?|<|2>&1|2>/dev/null|&)$')
# A heredoc runs to its delimiter line, or to the end when the text was cut short.
HEREDOC = re.compile(r"<<-?\s*(['\"]?)(\w+)\1[^\n]*\n(.*?)(?:\n\2\b|\Z)", re.S)


def _heredoc(match):
    quoted, body = bool(match[1]), match[3]
    marks = ['quoted' if quoted else 'unquoted']
    if '$(' in body or '`' in body:
        marks.append('body has substitutions')
    if re.search(r'\$\w', body):
        marks.append('body has variables')
    return f' <<HEREDOC({", ".join(marks)}) '


def _token(word):
    if OPERATOR.match(word):
        return word
    if word in COMMANDS or word.rsplit('/', 1)[-1] in COMMANDS and word.startswith(('/', '~')):
        return word.rsplit('/', 1)[-1]
    if re.fullmatch(r'--?[A-Za-z][\w-]*', word):
        return word
    flag = re.fullmatch(r'(--?[A-Za-z][\w-]*)=(.*)', word)
    if flag:
        return f'{flag[1]}={_token(flag[2])}'
    if word.startswith('$('):
        return '$(...)'
    if re.fullmatch(r'\$\{?\w+\}?', word):
        return '$VAR'
    if re.fullmatch(r'\$\{\w+:\?\}', word):
        return '${VAR:?}'
    if word.endswith(('$VAR', '}')) and '$' in word:
        return '<path ending in $VAR>'
    if SECRET.search(word):
        return '<secret-file>'
    if re.search(r'(?:^|/)tests?(?:/|$)|\.test\.\w+$|test_\w+\.py$', word):
        return '<test-path>'
    if word in ('/', '~', '/home') or re.fullmatch(r'/home/[^/]+/?', word):
        return '<root:' + ('/' if word == '/' else 'home') + '>'
    if '/' in word:
        return '<path>'
    if re.fullmatch(r'\d+(?:\.\d+)?', word):
        return '<n>'
    if re.fullmatch(r'-\d+', word):
        return '-<n>'
    return '<arg>'


def shape(command, limit=400):
    text = HEREDOC.sub(_heredoc, command)
    text = re.sub(r"'[^']*'|\"[^\"]*\"", lambda m: ' <quoted> ' if ' ' in m[0] else m[0].strip('\'"'),
                  text)
    words = re.findall(r'<<HEREDOC\([^)]*\)|<quoted>|\|\||&&|2>&1|[|;&<>]|[^\s|;&<>]+', text)
    out = [w if w.startswith(('<<HEREDOC', '<quoted>')) else _token(w) for w in words]
    collapsed = []
    for word in out:
        if word == '<arg>' and collapsed[-1:] == ['<arg>...']:
            continue
        if word == '<arg>' and collapsed[-1:] == ['<arg>']:
            collapsed[-1] = '<arg>...'
            continue
        collapsed.append(word)
    return ' '.join(collapsed)[:limit]
