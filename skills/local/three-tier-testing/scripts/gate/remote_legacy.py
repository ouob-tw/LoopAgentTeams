"""Runs on another host with that host's own tools (projects without a container environment)."""

import hashlib
import json
import os
import re
import shlex
import subprocess
import time
import uuid

from .common import common_dir, dir_key, fmt_seconds, git_paths, now_iso, warn
from .config import PREPARE_STEPS, REGISTRY_NAME, _registered_suites
from .fingerprint import content_tree
from .host import fmt_num
from .output import keep_failure_output
from .remote_common import RemoteLost, follow_step
from .shell import UV_VALUE, UnreadableShellInput, _skip_options, _strip_assignments, split_commands
from .storage import with_state


def needs_fingerprint(needs, entry):
    return hashlib.sha256(json.dumps({'needs': needs, 'env': entry.get('env') or {}},
                                     sort_keys=True).encode()).hexdigest()[:16]


# A gap: another host found unable to run the suites of one directory of one project before
# anything ran there (a check failing without an install, an install failing or not making
# its check pass, a failed preparation of the dependencies). Kept in the shared state under
# REMOTE_GAPS ("<host>\t<project>\t<dir>": {host, project, dir, missing, first, last,
# last_s, fingerprint}); that host gets no run of that directory until the needs fingerprint
# changes or remote_gap_hours pass after the last time it was seen. Problems on the way
# (sending, a content mismatch, a time limit, a lost connection, an earlier run not
# confirmed ended) are no gap.
REMOTE_GAPS = 'remote_gaps'
GAP_HINT = ('next step: add a check with an install for it to remote_needs in '
            f'{REGISTRY_NAME}, or install it there with the normal login account; when it needs '
            'admin rights, hand it to the advisor (參謀), who decides whether to ask the user')


def gap_project(root):
    repo = common_dir(root)
    return str(repo.parent if repo.name == '.git' else repo)


def gap_key(host, project, rel):
    return f'{host}\t{project}\t{rel}'


def live_gaps(state, config, now=None):
    now = time.time() if now is None else now
    keep = config['remote_gap_hours'] * 3600
    gaps = state.get(REMOTE_GAPS)
    gaps = {k: g for k, g in gaps.items() if isinstance(g, dict)
            and isinstance(g.get('last_s'), (int, float)) and now - g['last_s'] < keep} \
        if isinstance(gaps, dict) else {}
    state[REMOTE_GAPS] = gaps
    return gaps


def current_gap(host, root, rel, fingerprint, config):
    key = gap_key(host, gap_project(root), rel)

    def look(state):
        gap = live_gaps(state, config).get(key)
        return dict(gap) if gap and gap.get('fingerprint') == fingerprint else None
    return with_state(look)


def record_gap(host, root, rel, missing, fingerprint, config, output=None):
    project = gap_project(root)
    key = gap_key(host, project, rel)

    def change(state):
        gaps = live_gaps(state, config)
        old = gaps.get(key) or {}
        now = time.time()
        gaps[key] = {'host': host, 'project': project, 'dir': rel, 'missing': missing,
                     'first': old.get('first') or now_iso(), 'last': now_iso(), 'last_s': now,
                     'fingerprint': fingerprint}
        if output:
            gaps[key]['output'] = output
        return dict(gaps[key])
    gap = with_state(change)
    warn(f'{host} is kept off {rel} for now: {missing}; {GAP_HINT}')
    return gap


def clear_gap(host, root, rel, config):
    key = gap_key(host, gap_project(root), rel)

    def change(state):
        live_gaps(state, config).pop(key, None)
    with_state(change)


def gap_reason(gap, config):
    return (f"a gap since {gap['first']}: {gap['missing']}; tried again once its needs change "
            f"or {fmt_num(config['remote_gap_hours'])}h after {gap['last']}")


class RemoteEnvGap(Exception):
    """The run on another host failed with environment signs (EnvScan): not recorded as a
    pass or a fail; the same command runs again here, and a pass here makes it a gap of that
    host (Gate.back_here())."""

    def __init__(self, gap):
        super().__init__(gap['missing'])
        self.gap = gap


def failed_checks(seen, needs, indexes):
    return '; '.join(needs[i]['check'] + (f" ({' | '.join(seen['output'][i])})"
                                           if seen['output'].get(i) else '')
                     for i in indexes)


def output_excerpt(tails):
    for key in ('err', 'out'):
        lines = [line.strip() for line in tails[key].text().splitlines() if line.strip()]
        if lines:
            return ': ' + ' | '.join(line[:200] for line in lines[-3:])
    return ''


def prepare_tools(directory):
    return next(([command[0]] for lockfile, command in PREPARE_STEPS
                 if (directory / lockfile).is_file()), [])


def prepare_script():
    lines, word = [], 'if'
    for lockfile, command in PREPARE_STEPS:
        lines.append(f'{word} [ -f {shlex.quote(lockfile)} ]; then {shlex.join(command)}')
        word = 'elif'
    return '\n'.join(lines) + '\nfi\n' if lines else ':\n'


# Python on another host: every directory of the copy holding a tracked uv.lock is a uv
# project, and runs there (the preparation included) use the Python major.minor this host
# resolves for it (resolve_python()). A `uv` wrapper first on the jobs' PATH there
# (UV_WRAPPER) sets UV_PYTHON for the project the call works in, however the command got
# there (directly, `cd ..`, a script calling uv); it and its version list live in the cache
# beside tree/, so the content sent and checked is untouched. The directory the run goes
# to has its own project (itself or the nearest directory above with a uv.lock) prepared:
# that Python made sure of, the lockfile's packages installed (uv_prepare_script()).
UV_LOCK = 'uv.lock'
PYTHON_VERSION_FILE = '.python-version'
UV_VERSIONS = 'python-versions'  # in the cache there: "<project dir>\t<major.minor>" lines
UV_PREPARED = 'uv-prepared'  # in the cache there: one stamp per project prepared
NO_PYTHON = '查不出 Python 版本：{}'  # why a work tree is not sent anywhere
ADMIN_ACCOUNT = '那台帳號是管理員'  # why a host whose login account is uid 0 is not used
UV_WRAPPER = r'''#!/bin/sh
# suite-gate: uv with the Python version this gate resolved for the uv project the call works
# in (the nearest directory at or above it listed in ../python-versions).
here=$(cd "$(dirname "$0")" && pwd -P)
real= old=$IFS
IFS=:
for p in $PATH; do
  [ -n "$p" ] && [ -x "$p/uv" ] || continue
  [ "$(cd "$p" 2>/dev/null && pwd -P)" = "$here" ] && continue
  real=$p/uv; break
done
IFS=$old
[ -n "$real" ] || { echo "suite-gate: no uv on PATH besides its wrapper" >&2; exit 127; }
# uv's own options only: after `uv run [options]` the next word is the program it runs,
# whose arguments are not uv's.
dir= project= want= sub=
for a in "$@"; do
  if [ -n "$want" ]; then
    case $want in --directory) dir=$a ;; --project) project=$a ;; esac
    want=; continue
  fi
  case $a in
    --) break ;;
    --directory|--project) want=$a ;;
    --directory=*) dir=${a#*=} ;;
    --project=*) project=${a#*=} ;;
    -*) case " @UV_VALUE@ " in *" $a "*) want=$a ;; esac ;;
    *) [ "$sub" = run ] && break; [ -n "$sub" ] || sub=$a ;;
  esac
done
base=${dir:-.}
case $project in '') ;; /*) base=$project ;; *) base=$base/$project ;; esac
root=$(cd "$here/../tree" 2>/dev/null && pwd -P)
d=$(cd "$base" 2>/dev/null && pwd -P)
v=
while [ -n "$root" ] && [ -n "$d" ]; do
  case $d in "$root"|"$root"/*) ;; *) break ;; esac
  r=${d#"$root"}; r=${r#/}
  v=$(awk -F '\t' -v r="${r:-.}" '$1 == r { print $2; exit }' "$here/../python-versions" 2>/dev/null)
  [ -n "$v" ] || [ "$d" = "$root" ] && break
  d=$(dirname "$d")
done
[ -n "$v" ] && export UV_PYTHON="$v"
exec "$real" "$@"
'''


def python_minor(text):
    found = re.fullmatch(r'(?:cpython[-@])?(\d+)\.(\d+)(?:\.\d+[^\s]*)?(?:[-+][^\s]*)?', text.strip())
    return f'{found[1]}.{found[2]}' if found else None


def uv_projects(root):
    found = [p for p in git_paths(['ls-files', '--', f'{UV_LOCK}', f'*/{UV_LOCK}'], root)
             if os.path.basename(p) == UV_LOCK and (root / p).is_file()]
    return sorted({os.path.dirname(p) or '.' for p in found})


def owning_project(projects, rel):
    for where in sorted(projects, key=len, reverse=True):
        if where == '.' or rel == where or rel.startswith(where + '/'):
            return where
    return None


def uv_found_python(directory):
    try:
        done = subprocess.run(['uv', 'python', 'find', '--show-version'], cwd=directory,
                              capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return None
    lines = done.stdout.strip().splitlines()
    return python_minor(lines[-1]) if done.returncode == 0 and lines else None


def venv_python(directory):
    if not (directory / '.venv' / 'bin' / 'python').exists():  # its interpreter is gone
        return None
    try:
        text = (directory / '.venv' / 'pyvenv.cfg').read_text()
    except (OSError, UnicodeDecodeError):
        return None
    for key in ('version_info', 'version'):
        found = re.search(rf'^\s*{key}\s*=\s*(\S+)', text, re.M)
        if found and python_minor(found[1]):
            return python_minor(found[1])
    return None


def resolve_python(root, rel, tracked):
    directory = root / rel
    pinned = os.path.normpath(os.path.join(rel, PYTHON_VERSION_FILE))
    if pinned in tracked:
        try:
            lines = [line.strip() for line in (root / pinned).read_text().splitlines()]
        except (OSError, UnicodeDecodeError):
            lines = []
        first = next((line for line in lines if line and not line.startswith('#')), '')
        found = python_minor(first) or (uv_found_python(directory) if first else None)
        if found:
            return found
    return venv_python(directory) or uv_found_python(directory)


def uv_run_bounded(words):
    i = _skip_options(words, 1, UV_VALUE)
    if words[i:i + 1] == ['run']:
        return words[:_skip_options(words, i + 1, UV_VALUE)]
    return words


def uv_target(words, cwd):
    where = {'--directory': None, '--project': None}
    for i, word in enumerate(words):
        name, eq, value = word.partition('=')
        if name in where:
            where[name] = value if eq else (words[i + 1] if i + 1 < len(words) else None)
    target = cwd
    for name in ('--directory', '--project'):
        if where[name] is not None:
            if os.path.isabs(where[name]):
                return None
            target = os.path.normpath(os.path.join(target, where[name]))
    return None if target == '..' or target.startswith('../') else target


def uv_sync_options(calls, project, projects, no_sync_only=False):
    found = set()
    for text, cwd in calls:
        for words, owner in uv_calls(text, cwd, projects):
            if owner != project or (no_sync_only and '--no-sync' not in words):
                continue
            for i, word in enumerate(words):
                name, eq, value = word.partition('=')
                if name in ('--extra', '--group') and (eq or i + 1 < len(words)):
                    found.add((name, value if eq else words[i + 1]))
                elif word in ('--all-extras', '--all-groups'):
                    found.add((word,))
    return sorted_options([word for item in found for word in item])


def uv_calls(text, cwd, projects):
    try:
        commands = split_commands(text)
    except UnreadableShellInput:
        return
    for words in commands:
        words = _strip_assignments(words)
        if words and os.path.basename(words[0]) == 'uv':
            words = uv_run_bounded(words)
            target = uv_target(words, cwd)
            if target is not None:
                yield words, owning_project(projects, target)


def unprepared_no_sync(text, cwd, project, projects):
    return next((owner for words, owner in uv_calls(text, cwd, projects)
                 if owner is not None and owner != project and '--no-sync' in words), None)


def sorted_options(options):
    found, i = set(), 0
    while i < len(options):
        size = 2 if options[i] in ('--extra', '--group') else 1
        found.add(tuple(options[i:i + size]))
        i += size
    for every, one in (('--all-extras', '--extra'), ('--all-groups', '--group')):
        if (every,) in found:
            found = {item for item in found if item[0] != one}
    return [word for item in sorted(found) for word in item]


def registry_commands(registry):
    calls = [(s['command'], s['cwd']) for s in _registered_suites(registry)]
    affected = registry.get('affected') if isinstance(registry, dict) else None
    if isinstance(affected, dict):
        commands = affected.get('commands')
        for where, template in (commands.items() if isinstance(commands, dict) else []):
            if isinstance(where, str) and isinstance(template, str):
                calls.append((template, dir_key(where)))
        checks = affected.get('checks')
        for check in checks if isinstance(checks, list) else []:
            if isinstance(check, dict) and isinstance(check.get('command'), str) \
                    and isinstance(check.get('cwd', '.'), str):
                calls.append((check['command'], dir_key(check.get('cwd', '.'))))
    return calls


def uv_setup_script(versions):
    mark = f'SUITE_GATE_{uuid.uuid4().hex}'
    listing = ''.join(f'{rel}\t{version}\n' for rel, version in sorted(versions.items()))
    if not versions:
        return f'rm -f "$C/bin/uv" "$C/{UV_VERSIONS}"\n'
    return (f'mkdir -p "$C/bin" || exit 1\n'
            f"cat > \"$C/{UV_VERSIONS}\" <<'{mark}'\n{listing}{mark}\n"
            f"cat > \"$C/bin/uv.tmp\" <<'{mark}'\n"
            f"{UV_WRAPPER.replace('@UV_VALUE@', ' '.join(sorted(UV_VALUE)))}{mark}\n"
            'chmod +x "$C/bin/uv.tmp" && mv "$C/bin/uv.tmp" "$C/bin/uv" || exit 1\n')


def uv_prepare_script(project, version, lock, options, needed=()):
    key = hashlib.sha256(project.encode()).hexdigest()[:16]
    base = ['uv', 'sync', '--frozen', '--python', version]
    sync = [*base, *options]
    clash = (f'{project}: the project declares {shlex.join(options)} incompatible; installing '
             'the packages ' + (f'with only {shlex.join(needed)}, which this run installs '
                                'nothing for' if needed else 'without them')
             + ' (each run installs the extras it asks for)')
    stamp = f'python {version} lock {lock} options {shlex.join(options)} env'.strip()
    q = shlex.quote
    reuse = (f'{project}: Python {version} and the packages of its {UV_LOCK} are prepared '
             'already (same version, lockfile and options)')
    fresh = f'{project}: preparing Python {version} and the packages of its {UV_LOCK}'
    return (f'( cd {q(project)} || exit 1\n'
        f'  S="$C/{UV_PREPARED}/{key}" E="${{UV_PROJECT_ENVIRONMENT:-.venv}}"\n'
        f'  T={q(stamp)}" $E" F={q(f" fallback {shlex.join(needed)}")}\n'
        '  R=$(cat "$S" 2>/dev/null)\n'
        '  if { [ "$R" = "$T" ] || [ "$R" = "$T$F" ]; } && [ -d "$E" ]; then\n'
        f'    echo {q(reuse)}\n'
        '  else\n'
        f'    rm -f "$S"; echo {q(fresh)}\n'
        f'    uv python find {q(version)} >/dev/null 2>&1 || uv python install {q(version)} '
        '|| exit $?\n'
        # Extras several commands ask for may be declared incompatible with each other
        # (uv says "declared conflicts"): then the lockfile's base packages, and each
        # `uv run` adds its own extras. Any other failure fails the preparation.
        + (f'    {{ {shlex.join(sync)}; echo $? > "$C/sync.code"; }} 2>&1 | tee "$C/sync.out"\n'
           '    c=$(cat "$C/sync.code")\n'
           '    if [ "$c" != 0 ] && grep -qi "declared conflicts" "$C/sync.out"; then\n'
           f'      echo {q(clash)}; {shlex.join([*base, *needed])} || exit $?\n'
           '      T=$T$F\n'  # what was installed: base and this run's needs
           '    elif [ "$c" != 0 ]; then exit "$c"; fi\n'
           if options else f'    {shlex.join(sync)} || exit $?\n')
        + f'    mkdir -p "$C/{UV_PREPARED}" && printf "%s\\n" "$T" > "$S"\n'
        '  fi ) || exit $?\n')


class LegacyRuns:
    """The host side of an offloaded Gate: preparing a checkout with the host's own tools, and
    telling a host that lacks something from a failing test."""

    def python_versions(self, root):
        projects = uv_projects(root)
        tracked = set(git_paths(['ls-files', '--', *(
            os.path.normpath(os.path.join(rel, PYTHON_VERSION_FILE)) for rel in projects)],
            root)) if projects else set()
        versions = {}
        for rel in projects:
            pinned = os.path.normpath(os.path.join(rel, PYTHON_VERSION_FILE))
            key = [str(root), rel, pinned in tracked, (root / rel / '.venv' / 'bin' / 'python').exists()]
            for path in (pinned, os.path.join(rel, '.venv', 'pyvenv.cfg')):
                try:
                    key.append((root / path).read_bytes())
                except OSError:
                    key.append(None)
            key = repr(key)
            # Only what was found is kept: a Python installed meanwhile is found next time.
            version = self.python_seen.get(key) or resolve_python(root, rel, tracked)
            if version is not None:
                self.python_seen[key] = version
            if version is None:
                self.uv_versions = {}
                return NO_PYTHON.format(rel)
            versions[rel] = version
        self.uv_versions = versions
        return None

    def prepare_directory(self, root, registry, rel, tree, installs, needs, tools):
        """Install what rel lacks there and its dependencies, once the content (tree) is sent;
        why that failed, or None."""
        remote = self.remote
        started = time.monotonic()
        if installs:
            why = self.install_needs(rel, installs, started, needs, tools)
            if why:
                return why
        left = remote.prepare_limit - (time.monotonic() - started)
        if left <= 0:
            return (f'preparing {rel} there did not finish within '
                    f'{fmt_seconds(remote.prepare_limit)}; this is not a test result')
        why = remote.start(rel, self.remote_prepare_script(root, registry, rel), left, left)
        if why:
            return f'could not start preparing {rel} there: {why}'
        try:
            result, tails = follow_step(remote, f'[{remote.host} prepare] ')
        except RemoteLost as exc:
            return f'preparing {rel} there was cut off: {exc}; this is not a test result'
        if result[0] in ('limit', 'silence'):
            return (f'preparing {rel} there did not finish within '
                    f'{fmt_seconds(remote.prepare_limit)}; this is not a test result')
        if result[0] != 'exit':
            return f'preparing {rel} there was stopped ({result[0]}); this is not a test result'
        code = int(result[1]) if result[1:2] and result[1].isdigit() else 1
        stopped = remote.stop()
        if stopped:  # not seen ended there: nothing is concluded about the host
            return f'could not end what the preparation left running: {stopped}'
        if code:
            self.remote_gap = f'preparing {rel} there failed (exit {code})' \
                + output_excerpt(tails)
            return f'preparing {rel} there failed (exit {code}); this is not a test result'
        there = remote.tree()
        if there != tree:
            return f'the content there changed during the preparation ({there[:40]})'
        self.remote_tree = tree
        return None

    def install_needs(self, rel, needs, started, every=(), tools=()):
        remote = self.remote
        limit = fmt_seconds(remote.prepare_limit)
        for need in needs:
            check = need['check']
            left = remote.prepare_limit - (time.monotonic() - started)
            if left <= 0:
                return (f'installing for the check `{check}` there did not finish within '
                        f'{limit}; this is not a test result')
            warn(f'the check `{check}` fails on {remote.host}; running its install there')
            why = remote.start(rel, f'cd "$HOME" || exit 1\n{need["install"]}\n', left, left)
            if why:
                return f'could not start installing for the check `{check}` there: {why}'
            try:
                result, tails = follow_step(remote, f'[{remote.host} install] ')
            except RemoteLost as exc:
                return (f'installing for the check `{check}` there was cut off: {exc}; this is '
                        'not a test result')
            if result[0] in ('limit', 'silence'):
                return (f'installing for the check `{check}` there did not finish within '
                        f'{limit}; this is not a test result')
            if result[0] != 'exit':
                return (f'installing for the check `{check}` there was stopped ({result[0]}); '
                        'this is not a test result')
            code = int(result[1]) if result[1:2] and result[1].isdigit() else 1
            stopped = remote.stop()
            if stopped:  # not seen ended there: nothing is concluded about the host
                return f'could not end what the install left running: {stopped}'
            if code:
                self.remote_gap = (f'installing for the check `{check}` failed (exit {code})'
                                   + output_excerpt(tails))
                return f'{self.remote_gap}; this is not a test result'
        checks = every or needs
        seen = remote.probe([n['check'] for n in checks], list(tools))
        if isinstance(seen, str):
            return seen
        if seen['failed'] or seen['missing']:
            self.remote_gap = '; '.join((['the project check fails after the installs: '
                  + failed_checks(seen, every or needs, seen['failed_at'])]
                 if seen['failed'] else [])
                + ([f"missing {', '.join(seen['missing'])} after the installs"]
                   if seen['missing'] else []))
            return self.remote_gap
        return None

    def remote_prepare_script(self, root, registry, rel):
        # A job gets none of the gate's shell variables: the cache's path again.
        text = (f'C="$HOME"/{shlex.quote(self.remote.cache)}\n'
                + uv_setup_script(self.uv_versions))
        project = owning_project(self.uv_versions, rel)
        if project is not None:
            version = self.uv_versions[project]
            lock = hashlib.sha256((root / project / UV_LOCK).read_bytes()).hexdigest()[:16]
            # The registry's commands, and this run's `uv run --no-sync` calls: its other uv
            # calls install what they ask for themselves (and may name another project).
            command = self.argv[0] if len(self.argv) == 1 else shlex.join(self.argv)
            needed = uv_sync_options([(command, rel)], project, self.uv_versions, no_sync_only=True)
            options = sorted_options(uv_sync_options(registry_commands(registry), project, self.uv_versions)
                + needed)
            text += 'cd "$C/tree" || exit 1\n' + uv_prepare_script(project, version, lock, options, needed)
            text += f'cd "$C/tree" && cd {shlex.quote(rel)} || exit 1\n'
        return text + prepare_script()

    def remote_env_gap(self, code, tail):
        if not code or self.remote is None or self.remote.environment or self.timed_out \
                or self.remote_where is None:
            return None
        signs = self.env_scan.signs(code)
        if not signs:
            return None
        host, root, rel, fingerprint = self.remote_where
        # The bounded failure file may not keep the lines that showed the signs: they lead it.
        kept = keep_failure_output(tail, tail.spool_path, note=(
            f'[run on {host}, exit {code}; environment signs in its output: '
            + ' | '.join(signs) + ']\n'))
        return {'host': host, 'root': root, 'rel': rel, 'fingerprint': fingerprint,
                'tree': self.remote_tree, 'exit_code': code, 'signs': signs, 'failure_output': kept,
                'missing': (f'the run there exited {code} with signs that host lacks '
                            'something: ' + ' | '.join(signs))}

    def back_here(self, gap, then):
        kept = gap['failure_output']
        warn(f"the run on {gap['host']} exited {gap['exit_code']} with signs that host lacks "
             f"something ({' | '.join(gap['signs'])}): it is not recorded as a pass or a fail "
             f'and {then}; the result here counts'
             + (f"; the output there is kept in {kept['path']}" if kept else ''))
        self.env_gap = gap
        self.offload = False
        self.release()

    def finish_env_gap(self, code):
        gap = self.env_gap
        if gap is None:
            return
        if code == 0 and content_tree(gap['root']) != gap['tree']:
            warn(f"it passed here, but on content other than what ran on {gap['host']} (files "
                 f"changed since): no gap of {gap['host']} is recorded")
        elif code == 0:
            record_gap(gap['host'], gap['root'], gap['rel'], gap['missing'],
                       gap['fingerprint'], self.config, (gap['failure_output'] or {}).get('path'))
        else:
            warn(f"it failed here too (exit {code}): a test failure, not a gap of "
                 f"{gap['host']}")

    def env_gap_note(self):
        gap = self.env_gap
        return gap and {'host': gap['host'], 'exit_code': gap['exit_code'],
                        'signs': gap['signs'], 'failure_output': gap['failure_output']}
