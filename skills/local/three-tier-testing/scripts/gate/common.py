"""What every module needs: messages, Git and file lookups, time and text helpers.

Loaded by every command, also the ones that must answer in milliseconds (`status`, `estimate`),
so modules that take long to load are imported where they are used.
"""

import contextlib
import functools
import importlib.util
import math
import os
import re
import signal
import sys
from datetime import datetime, timezone
from pathlib import Path

SCRIPTS = Path(__file__).parents[1]
ENTRY = os.path.abspath(SCRIPTS / 'suite-gate.py')  # the public script, as this copy was reached
SCRIPT = Path(ENTRY).resolve()
# Also loaded by path from LAT, where the script directory is absent from sys.path.
_spec = importlib.util.spec_from_file_location('suite_cleanup', SCRIPTS / 'cleanup.py')
cleanup_policy = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cleanup_policy)
CLEANUP_DAYS = cleanup_policy.CLEANUP_DAYS
GIB = 2 ** 30
TIMEOUT_EXIT = 124  # the exit code recorded for a command stopped at its time limit
SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)


def warn(text):
    # Whoever read stderr may be gone (a killed parent, a closed terminal): that must not
    # raise in the middle of a cleanup.
    with contextlib.suppress(OSError):
        print(f'suite-gate: {text}', file=sys.stderr, flush=True)


_warned = set()


def warn_once(text):
    if text not in _warned:
        _warned.add(text)
        warn(text)


def agent_name():
    name = os.environ.get('HCOM_INSTANCE_NAME')
    if name:
        tag = os.environ.get('HCOM_TAG')
        return f'{tag}-{name}' if tag else name
    for var, client in (('ANTIGRAVITY_CONVERSATION_ID', 'agy'), ('CLAUDE_CODE_SESSION_ID', 'claude'),
                        ('CODEX_THREAD_ID', 'codex')):
        if os.environ.get(var):
            return f'{client}:{os.environ[var]}'
    return 'unknown'


def agent_session():
    """The session of the agent running this, None when not known. HCOM_TOOL says which client it
    is: one started inside another inherits that one's variable too."""
    var = {'codex': 'CODEX_THREAD_ID', 'claude': 'CLAUDE_CODE_SESSION_ID',
           'antigravity': 'ANTIGRAVITY_CONVERSATION_ID'}.get(os.environ.get('HCOM_TOOL'))
    return var and os.environ.get(var) or None


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def git(args, cwd, env=None):
    import subprocess
    return subprocess.run(['git', *args], cwd=cwd, env=env, capture_output=True, text=True)


def repo_root(cwd):
    result = git(['rev-parse', '--show-toplevel'], cwd)
    if result.returncode != 0 or not result.stdout.strip():
        return None
    return Path(result.stdout.strip())


def rel_cwd(root, cwd):
    return os.path.relpath(Path(cwd).resolve(), root.resolve())


def utc_text(seconds):
    return datetime.fromtimestamp(math.floor(seconds), timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


class Interrupted(Exception):
    def __init__(self, signum):
        super().__init__(signum)
        self.signum = signum


def is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def fmt_seconds(seconds):
    seconds = int(seconds)
    if seconds < 60:
        return f'{seconds}s'
    if seconds < 3600:
        return f'{seconds // 60}m{seconds % 60:02d}s'
    return f'{seconds // 3600}h{seconds % 3600 // 60:02d}m'


def fmt_bytes(count):
    for unit in ('B', 'KiB', 'MiB'):
        if count < 1024:
            return f'{count:.0f} {unit}' if unit == 'B' else f'{count:.1f} {unit}'
        count /= 1024
    return f'{count:.1f} GiB'


def post_merge_command():
    return affected_command() + ' --base <commit the batch started from> --purpose post-merge'


def affected_command():
    import shlex
    return shlex.join(['uv', 'run', '--no-project', 'python', str(SCRIPT), 'affected'])


def common_dir(root):
    """The Git directory every work tree of this repository shares."""
    common = git(['rev-parse', '--git-common-dir'], root).stdout.strip()
    return (root / common).resolve()


def project_root(root):
    """The main checkout of the repository root belongs to (root itself for an unusual layout)."""
    common = common_dir(root)
    return common.parent if common.name == '.git' else root


def work_files(root):
    """The tracked and unignored new files that are in the work tree now."""
    return [p for p in git_paths(['ls-files', '-co', '--exclude-standard'], root)
            if (root / p).is_file()]


def included_files(root, patterns):
    """The files in the work tree matching the `fingerprint_include` patterns, ignored or not."""
    return sorted({str(p.relative_to(root)) for pattern in patterns
                   for p in root.glob(pattern) if p.is_file()})


def ignored_files(root, patterns):
    """Those of included_files() that Git ignores."""
    found = included_files(root, patterns)
    return git_paths(['ls-files', '--others', '--ignored', '--exclude-standard', '--', *found],
                     root) if found else []


def string_list(value, what, allow_empty=True):
    if not isinstance(value, list) or not all(isinstance(v, str) and v for v in value) \
            or (not allow_empty and not value):
        raise ValueError(f'{what} must be a list of non-empty strings')
    return value


def dir_key(path):
    path = path.strip('/')
    return '.' if path in ('', '.') else os.path.normpath(path)


def glob_match(path, pattern):
    return _glob_regex(pattern).fullmatch(path) is not None


@functools.lru_cache(maxsize=None)
def _glob_regex(pattern):
    out, i = [], 0
    while i < len(pattern):
        if pattern.startswith('**/', i):
            out.append('(?:.*/)?')
            i += 3
        elif pattern.startswith('**', i):
            out.append('.*')
            i += 2
        else:
            out.append({'*': '[^/]*', '?': '[^/]'}.get(pattern[i]) or re.escape(pattern[i]))
            i += 1
    return re.compile(''.join(out))


def git_paths(args, root):
    result = git([args[0], '-z', *args[1:]], root)
    if result.returncode != 0:
        raise RuntimeError(f'git {" ".join(args[:2])} failed: {result.stderr.strip()}')
    return [p for p in result.stdout.split('\0') if p]


def head_commit(root):
    result = git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], root)
    return result.stdout.strip() if result.returncode == 0 else None


def commits_ahead(root, commit):
    if not commit:
        return 0
    result = git(['rev-list', '--count', f'{commit}..HEAD'], root)
    return int(result.stdout.strip() or 0) if result.returncode == 0 else 0


def gate_command(text, flags=()):
    import shlex
    return shlex.join(['uv', 'run', '--no-project', 'python', str(SCRIPT), 'run', *flags, '--', text])


def pre_merge_command(registry):
    base = '' if (registry or {}).get('integration_branch') else \
        ' --base <commit this branch started from>'
    return f'{affected_command()}{base} --purpose pre-merge'


BACKUP_PREFIX = '.suite-gate-backup-'


def write_file(path, original, after, mode=0o644):
    import shutil
    import tempfile
    path.parent.mkdir(parents=True, exist_ok=True)
    current = path.read_bytes() if path.exists() else None
    if current != original:
        raise ValueError(f'{path} changed while it was being read; retry')
    if original is not None:
        with tempfile.NamedTemporaryFile(prefix=path.name + BACKUP_PREFIX, dir=path.parent,
                                         delete=False) as backup:
            backup.write(original)
        print(f'Backup: {backup.name}')
    if after is None:
        path.unlink()
        return
    with tempfile.NamedTemporaryFile('w', prefix=path.name + '.', dir=path.parent, delete=False) as tmp:
        tmp.write(after)
    if original is not None:
        shutil.copymode(path, tmp.name)
    else:
        os.chmod(tmp.name, mode)
    os.replace(tmp.name, path)
