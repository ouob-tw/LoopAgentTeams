from fnmatch import fnmatch
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess

DOC_SUFFIXES = {'.md', '.mdx', '.rst', '.txt'}
TEST_DIRS = {'test', 'tests', '__tests__', 'e2e', 'qa_e2e'}
TINY_CODE_LINES = 30
# Project setting: `tiny_lane.format_patterns` (fnmatch, `*` crosses `/`) in the repo root
# .suite-gate.json replaces these.
DEFAULT_FORMAT_PATTERNS = ('*migrations/*', '*migration/*', '*schema*', '*.sql')
FEAT = re.compile(r'feat(\([^)]*\))?!?:')


def kind(path):
    p = PurePosixPath(path)
    name = p.name
    if (TEST_DIRS & set(p.parts[:-1]) or name.startswith('test_')
            or p.stem.endswith('_test') or '.test.' in name or '.spec.' in name):
        return 'test'
    if p.suffix.lower() in DOC_SUFFIXES or 'docs' in p.parts[:-1]:
        return 'doc'
    return 'code'


def parse_numstat(raw):
    """Yield (added, deleted, path) from `git diff --numstat -z`; renames yield the new path."""
    fields = iter(raw.split('\0'))
    for row in fields:
        if not row:
            continue
        added, deleted, path = row.split('\t', 2)
        if not path:
            next(fields)
            path = next(fields)
        yield added, deleted, path


def git_out(repo, *args):
    result = subprocess.run(['git', '-C', str(repo), *args], capture_output=True, text=True)
    if result.returncode:
        raise ValueError(f'git {args[0]} failed: {result.stderr.strip() or result.returncode}')
    return result.stdout


def format_patterns(repo):
    """The project's data/format file patterns, or the defaults when it sets none."""
    try:
        root = git_out(repo, 'rev-parse', '--show-toplevel').strip()
        data = json.loads((Path(root) / '.suite-gate.json').read_text())
        patterns = data['tiny_lane']['format_patterns']
    except (ValueError, OSError, KeyError, TypeError):
        return list(DEFAULT_FORMAT_PATTERNS)
    if not isinstance(patterns, list) or not all(isinstance(p, str) for p in patterns):
        raise ValueError('.suite-gate.json tiny_lane.format_patterns must be a list of strings')
    return patterns


def tiny_check(repo, base, head='HEAD', integration=None):
    """The tiny-lane check of base...head in repo. When the integration branch was merged into
    the work after base, its newer merge base is used, so changes it brought in do not count.
    Returns base, head, code_added, files {kind: count}, problems (hard limits) and hints
    (format-pattern hits and feat commits). ValueError when Git cannot answer."""
    head = git_out(repo, 'rev-parse', '--verify', f'{head}^{{commit}}').strip()
    base = git_out(repo, 'rev-parse', '--verify', f'{base}^{{commit}}').strip()
    if integration:
        joined = subprocess.run(['git', '-C', str(repo), 'merge-base', head, integration],
                                capture_output=True, text=True).stdout.strip()
        if joined and not subprocess.run(['git', '-C', str(repo), 'merge-base', '--is-ancestor',
                                          base, joined], capture_output=True).returncode:
            base = joined
    numstat = git_out(repo, 'diff', '--numstat', '-z', '-M', f'{base}...{head}')
    patterns = format_patterns(repo)
    files, code_added, hints = {'code': 0, 'test': 0, 'doc': 0}, 0, []
    for added, _, path in parse_numstat(numstat):
        k = kind(path)
        files[k] += 1
        if k == 'code' and added != '-':
            code_added += int(added)
        hit = next((p for p in patterns if fnmatch(path, p)), None)
        if hit:
            hints.append(f'data/format file {path} (pattern {hit})')
    log = git_out(repo, 'log', '--no-merges', '--format=%H %s', f'{base}..{head}')
    for line in log.splitlines():
        sha, _, subject = line.partition(' ')
        if FEAT.match(subject):
            hints.append(f'feat commit {sha[:12]} {subject}')
    # The change byte for byte, without context, line numbers or blob IDs, so integration
    # changes merged in elsewhere (even in the same file) do not alter it but any edit of the
    # work's own lines does.
    diff = subprocess.run(['git', '-C', str(repo), 'diff', '--no-color', '--no-ext-diff',
                           '--full-index', '--binary', '-U0', '-M', f'{base}...{head}'],
                          capture_output=True)
    if diff.returncode:
        raise ValueError(f'git diff failed: {diff.stderr.decode(errors="replace").strip()}')
    own = re.sub(rb'(?m)^index [0-9a-f]+\.\.[0-9a-f]+', b'index',  # blob IDs cover the whole file
                 re.sub(rb'(?m)^@@ [^@]* @@', b'@@', diff.stdout))
    problems = []
    if code_added > TINY_CODE_LINES:
        problems.append(f'{code_added} added code lines (tests and docs excluded) exceed the '
                        f'tiny-lane limit of {TINY_CODE_LINES}')
    content = hashlib.sha256(own).hexdigest()
    return {'base': base, 'head': head, 'code_added': code_added, 'files': files,
            'problems': problems, 'hints': hints, 'content': content}


def normal_flow(row_id):
    return (f'return to the normal flow: run `lat.py ledger leave-tiny {row_id} --reason "<why>"` '
            'and dispatch with QA')


def orchestrator_problems(rows, *orchestrators):
    """A tiny ticket is always implemented by a dispatched implementer: a refusal per impl row
    (of the ticket's ledger rows) owned by one of the orchestrator names."""
    names = {name for name in orchestrators if name}
    return [f'ledger row {row.get("id")} implements the ticket under the orchestrator '
            f'{row.get("agent")} itself; tiny changes are implemented by a dispatched implementer'
            for row in rows if isinstance(row, dict) and row.get('stage') == 'impl'
            and row.get('status') != 'cancelled' and row.get('agent') in names]
