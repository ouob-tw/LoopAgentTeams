"""What may be released: passing suites, the release flow, the pre-push hook and the estimate."""

import copy
import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

from .common import (
    SCRIPT, SCRIPTS, common_dir, fmt_seconds, gate_command, git, git_paths, glob_match, rel_cwd, repo_root,
    warn, write_file)
from .config import (
    REGISTRY_NAME, base_registry, include_patterns, is_registered_suite, load_registry,
    read_full_suites, read_release_flow, suite_cwd)
from .fingerprint import content_tree, digest, fingerprint, full_suite_envversion, suite_key, suite_scope
from .shell import normalize_command
from .storage import (
    StateNotReady, database, estimate_plan, last_pass_duration, read_records, record_fingerprint, reusable_record,
    runs_of, with_state)

SH_SHEBANG = re.compile(r'#!\s*(?:\S*/)?(?:env\s+)?(?:\S*/)?(?:sh|bash|dash|zsh)(?:\s.*)?')


def is_release_ref(ref):
    return ref == 'refs/heads/main' or ref.startswith('refs/tags/')


RELEASE_APPROVALS = 'release-approvals.jsonl'


def release_flow_of(root, commit):
    """release_flow from the first registry that has it: the work tree's, commit's, the
    integration branch's, then the main checkout's (a checkout and commit from before the setting
    was added have none of their own)."""
    work = load_registry(root) or {}
    own = base_registry(root, commit)
    main = load_registry(common_dir(root).parent) or {}
    registries, integrated = [work, own], []
    for data in (work, own, main):
        branch = data.get('integration_branch') if isinstance(data, dict) else None
        if isinstance(branch, str) and branch:
            integrated += [base_registry(root, f'refs/heads/{branch}'),
                           base_registry(root, f'refs/remotes/{default_remote(root)}/{branch}')]
    for data in (*registries, *integrated, main):
        if isinstance(data, dict) and data.get('release_flow') is not None:
            return read_release_flow(data)
    return None


def release_registry(root, commit):
    """The registry that says which suites a preview or production push of commit needs: its
    own, so an older checkout cannot leave out a suite; the work tree's when it has none."""
    registry = base_registry(root, commit)
    return registry if isinstance(registry, dict) else load_registry(root) or {}


def is_flow_ref(root, commit, ref):
    """Whether ref is a release-flow preview or production branch."""
    flow = release_flow_of(root, commit) if ref.startswith('refs/heads/') else None
    return bool(flow) and ref.removeprefix('refs/heads/') in (flow['preview'], flow['production'])


def default_remote(root):
    names = git(['remote'], root).stdout.split()
    return 'origin' if 'origin' in names else names[0] if len(names) == 1 else None


def remote_tip(root, remote, branch):
    """The branch's commit on the remote right now, or None when it has no such branch."""
    if not remote:
        raise RuntimeError('cannot tell which remote to ask: add an `origin` remote')
    result = git(['ls-remote', remote, f'refs/heads/{branch}'], root)
    if result.returncode != 0:
        raise RuntimeError(f'cannot read `{branch}` on {remote}: {result.stderr.strip()}')
    return result.stdout.split()[0] if result.stdout.strip() else None


def contains(root, newer, older):
    return git(['merge-base', '--is-ancestor', older, newer], root).returncode == 0


def _fetch_first(root, remote, tip):
    known = git(['cat-file', '-e', tip + '^{commit}'], root).returncode == 0
    return '' if known else f' (this repository lacks {tip[:12]}; `git fetch {remote}` first)'


def preview_problems(root, flow, commit, remote):
    """Why commit may not go to the preview branch; [] when it may."""
    dev, preview, main = flow['integration'], flow['preview'], flow['production']
    problems = []
    tips = [tip for tip in (
        git(['rev-parse', '--verify', '--quiet', f'refs/heads/{dev}'], root).stdout.strip(),
        remote_tip(root, remote, dev)) if tip]
    if not any(contains(root, tip, commit) for tip in tips):
        problems.append(f'{commit[:12]} is not on `{dev}`; `{preview}` takes only `{dev}` commits')
    released = remote_tip(root, remote, main)
    if released is None:
        problems.append(f'{remote} has no `{main}` branch to compare with')
    elif not contains(root, commit, released):
        problems.append(f'{commit[:12]} does not contain the remote `{main}` tip {released[:12]}; '
                        f'merge `{main}` into `{dev}` and send a commit that has it'
                        + _fetch_first(root, remote, released))
    waiting = remote_tip(root, remote, preview)
    if waiting and not contains(root, commit, waiting):
        problems.append(f'`{preview}` only fast-forwards; {commit[:12]} does not contain its tip '
                        f'{waiting[:12]}' + _fetch_first(root, remote, waiting))
    return problems


def production_route(root, flow, commit, remote):
    """('preview', None) for the preview tip; ('hotfix', why) for another descendant of the
    remote production branch, which needs an approval; ('refused', why) otherwise."""
    dev, preview, main = flow['integration'], flow['preview'], flow['production']
    released = remote_tip(root, remote, main)
    if released is None:
        return 'refused', f'{remote} has no `{main}` branch to compare with'
    if not contains(root, commit, released):
        return 'refused', (f'{commit[:12]} does not contain the remote `{main}` tip {released[:12]}. '
                           f'If this is the waiting preview, `{main}` moved (a hotfix): merge `{main}` '
                           f'into `{dev}` and send a new preview from `{dev}`'
                           + _fetch_first(root, remote, released))
    if commit == remote_tip(root, remote, preview):
        return 'preview', None
    return 'hotfix', (f'{commit[:12]} is not the tip of `{preview}`: only an approved hotfix may '
                      f'go to `{main}` another way')


def release_approvals_path(root):
    return common_dir(root).parent / '.lat/v2' / RELEASE_APPROVALS


def release_approved(root, commit, branch, objection=None):
    """Whether LAT's pre-authorization tool recorded the user's yes to release this exact commit
    to `branch`: a line naming the answered question that asked about it. objection is LAT's
    user_objection when LAT itself asks; the pre-push hook asks LAT's command (later_objection)."""
    try:
        lines = release_approvals_path(root).read_text().splitlines()
    except FileNotFoundError:
        return False
    for line in lines:
        try:
            entry = json.loads(line)
            if entry['commit'] != commit or not entry['question']:
                continue
            record = Path(entry['record'])
            header = record.read_text().split('\n## ', 1)[0]
        except (OSError, ValueError, KeyError, TypeError):
            continue
        if (re.search(r'^- status: (answered|approved)$', header, re.M)
                and re.search(rf'^- action: push {re.escape(branch)} {commit}$', header, re.M)):
            return not (objection(record.parent, root, 'push', branch, commit) if objection
                        else later_objection(root, record.parent, branch, commit))
    return False


def later_objection(root, decisions, branch, commit):
    """LAT's rule on the latest answers about this push (`lat.py preauth objection`): why the
    user's yes no longer holds, or None. A LAT that cannot answer holds it back."""
    lat = SCRIPT.parents[2] / 'lat/scripts/lat.py'
    try:
        result = subprocess.run([sys.executable, str(lat), 'preauth', 'objection', '--workspace', str(root),
                                 '--decisions', str(decisions), '--action', 'push', '--branch', branch,
                                 '--commit', commit], capture_output=True, text=True, timeout=120,
                                stdin=subprocess.DEVNULL)
        if result.returncode:
            raise ValueError((result.stderr.strip().splitlines() or [f'exit {result.returncode}'])[-1])
        return json.loads(result.stdout)['objection']
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        return f'cannot check the latest answer: {error}'


def counted_failures(fp, records=None):
    """The runs of this content that failed their tests (not the environment or a reaper)."""
    return [r for r in (runs_of(fp) if records is None else records)
            if not r.get('kind') and record_fingerprint(r) == fp and not r.get('content_changed')
            and not r.get('reusable') and not r.get('env_error') and not r.get('reaped')]


def twice_failed(root, commit, registry):
    """The registered full suites whose content of commit failed twice or more, whatever ran it
    and even if a later run passed: that content goes back to the integration branch."""
    return [suite for suite in read_full_suites(registry)
            if len(counted_failures(suite_fingerprint(root, registry, suite, commit))) >= 2]


def twice_failed_problems(root, commit, registry):
    return [f"{suite['command']} (in {suite['cwd']}) failed twice on the content of "
            f'{commit[:12]}; fix it on the integration branch' for suite in
            twice_failed(root, commit, registry)]


def rerun_passes(root, commit, registry):
    """One line for each registered full suite of commit's content that passed only after a
    failure: the automatic failed-test rerun or a `--rerun` with its reason."""
    found = []
    for suite in read_full_suites(registry):
        records = runs_of(suite_fingerprint(root, registry, suite, commit))
        fp = records[0]['fingerprint'] if records else None
        passed = reusable_record(fp, records)
        if not passed:
            continue
        flaky = sorted({name for r in records for f in r.get('flaky') or [] for name in f.get('tests') or [f.get('file')]})
        failed = counted_failures(fp, records)
        if flaky:
            found.append(f"{suite['cwd']}: {', '.join(flaky)}")
        elif failed:
            why = passed.get('rerun_reason') or passed.get('purpose_reason') or 'no reason given'
            found.append(f"{suite['cwd']}: {suite['command']} passed on a rerun ({why})")
    return found


def rerun_refused(cwd, argv, rerun, purpose):
    """With release_flow, a release run of a registered full suite reruns a failed content once,
    with a reason."""
    root = repo_root(cwd)
    registry = load_registry(cwd) or {}
    if purpose != 'release' or root is None or registry.get('release_flow') is None:
        return None
    if not is_registered_suite(cwd, rel_cwd(root, cwd), normalize_command(argv)):
        return None
    fp = fingerprint(cwd, argv)['fingerprint']
    if reusable_record(fp) and not rerun:
        return None
    failures = len(counted_failures(fp))
    if failures >= 2:
        return ('not run: this suite failed twice on this content, so it does not go to preview '
                'as it is. Fix it on the integration branch.')
    if failures and not rerun:
        return ('not run: this suite failed on this content. It may be rerun once, with why: '
                'suite-gate.py run --purpose release --rerun "<why>" -- <the same command>')
    return None


def suites_of_commit(root, commit):
    """[{name, fingerprint, profile_key}] of the full suites a push of commit needs. Remembered
    while nothing but the commit and the gate's own code can change it: the registry is the
    commit's own and adds no work tree files."""
    def work_out(registry):
        return [{'name': f"{suite['cwd']}: {suite['command']}", 'profile_key': suite_key(root, suite),
                 'fingerprint': suite_fingerprint(root, registry, suite, commit)}
                for suite in read_full_suites(registry)]

    def fixed():
        registry = base_registry(root, commit)
        return work_out(registry) if isinstance(registry, dict) and not include_patterns(registry) else None
    code = hashlib.sha256()
    for name in ('common', 'config', 'shell', 'fingerprint', 'release'):
        code.update((SCRIPTS / 'gate' / f'{name}.py').read_bytes())
    plan = estimate_plan(json.dumps([str(root), commit, code.hexdigest()]), fixed)
    return work_out(release_registry(root, commit)) if plan is None else plan


def has_registry(root):
    """Whether the work tree has a readable registry, without the affected-test map files."""
    try:
        return isinstance(json.loads((root / REGISTRY_NAME).read_text()), dict)
    except (OSError, ValueError):
        return False


def cmd_estimate(commit):
    """The expected wait for a preview: the last passing duration of each full suite still to
    run, after the runs holding or waiting for a slot now."""
    try:
        with database():
            return _estimate(commit)
    except StateNotReady as exc:
        warn(str(exc))
        return 2


def _estimate(commit):
    root = repo_root(Path.cwd())
    if not root or not has_registry(root):
        warn(f'estimate: no {REGISTRY_NAME} in this Git work tree')
        return 2
    commit = git(['rev-parse', '--verify', '--quiet', (commit or 'HEAD') + '^{commit}'], root).stdout.strip()
    if not commit:
        warn('estimate: unknown commit')
        return 2
    total, unknown = 0, 0
    for suite in suites_of_commit(root, commit):
        if reusable_record(suite['fingerprint']):
            print(f"{suite['name']}: already passed")
            continue
        seconds = last_pass_duration(key=suite['profile_key'])
        if seconds is not None:
            total += seconds
            print(f"{suite['name']}: about {fmt_seconds(seconds)}")
        else:
            unknown += 1
            print(f"{suite['name']}: no passing record, time unknown")
    running, waiting = with_state(lambda state: copy.deepcopy((state['slots'], state['waiters'])))
    held = [(h, last_pass_duration(command=h.get('command'))) for h in running]
    queued = [last_pass_duration(command=h.get('command')) for h in waiting]
    queue_unknown = any(t is None for _, t in held) or None in queued
    queue = (max((max(0, t - (time.time() - h.get('since', time.time()))) for h, t in held
                  if t is not None), default=0) + sum(t or 0 for t in queued))
    counts = f'queued now: {len(running)} running, {len(waiting)} waiting'
    if queue_unknown:
        print(f'{counts}, their time cannot be estimated (no passing record)')
    else:
        print(f'{counts}, about {fmt_seconds(queue)}')
    if (unknown or queue_unknown) and not total + queue:
        print('expected wait: cannot be estimated, no passing record of the earlier times')
        return 0
    from zoneinfo import ZoneInfo
    done = datetime.fromtimestamp(time.time() + total + queue, ZoneInfo('Asia/Taipei'))
    print(f'expected wait: up to {fmt_seconds(total + queue)}, ready about {done:%H:%M} Asia/Taipei'
          + (f' (plus {unknown} suite(s) with unknown time)' if unknown else '')
          + (' (plus queued runs with unknown time)' if queue_unknown else ''))
    return 0


def pushed_commits(root, lines):
    found = {}
    for line in lines:
        parts = line.split()
        if len(parts) != 4:
            continue
        _local_ref, local_oid, remote_ref, _remote_oid = parts
        if not local_oid.strip('0'):
            continue
        branch = remote_ref.removeprefix('refs/heads/')
        flow = release_flow_of(root, local_oid) if branch != remote_ref else None
        flow_branch = flow is not None and branch in (flow['preview'], flow['production'])
        if not (is_release_ref(remote_ref) or flow_branch):
            continue
        result = git(['rev-parse', '--verify', '--quiet', local_oid + '^{commit}'], root)
        if result.returncode != 0:
            raise RuntimeError(f'{remote_ref}: {local_oid} is not a commit')
        found.setdefault(result.stdout.strip(), []).append(remote_ref)
    return found


def release_command(root, suite):
    run = gate_command(suite['command'], ('--purpose', 'release'))
    return f'cd {shlex.quote(str(suite_cwd(root, suite)))} && {run}'


def suite_fingerprint(root, registry, suite, commit=None):
    """The fingerprint the gate computes for a registered full suite run in its directory:
    commit's content (the work tree's when None) within the suite's scope, plus the
    `fingerprint_include` files from the work tree, the command and its directory."""
    rel, argv = rel_cwd(root, suite_cwd(root, suite)), [suite['command']]
    tree = content_tree(root, include_patterns(registry), commit, suite_scope(root, registry, rel, argv))
    return digest(tree, argv, rel, full_suite_envversion(root, registry, rel, argv, commit))


def lacking_full_suites(root, commit, registry):
    """The registered full suites with no reusable pass for commit's content
    (suite_fingerprint). ValueError when the registry lists no full suites, RuntimeError
    when Git fails. LAT's pre-authorization check calls this too."""
    return [s for s in read_full_suites(registry)
            if not reusable_record(suite_fingerprint(root, registry, s, commit))]


SKILL_NAME = re.compile(r'^name:\s*["\']?([^"\'\s]+)', re.M)


def skill_folders(root, commit=None):
    """Find skill names in the target commit, or the work tree when commit is None."""
    if commit is None:
        paths = [p.relative_to(root) for p in (root / 'skills').rglob('SKILL.md')]
    else:
        paths = [Path(p) for p in git_paths(['ls-tree', '-r', '--name-only', commit, '--', 'skills'], root)
                 if Path(p).name == 'SKILL.md']
    found = {}
    for path in sorted(paths):
        rel = path.parent
        if any(part.startswith('.') for part in rel.parts):
            continue
        if commit is None:
            text = (root / path).read_text()
        else:
            result = git(['show', f'{commit}:{path.as_posix()}'], root)
            if result.returncode:
                raise RuntimeError(f'cannot read {path} at {commit}: {result.stderr.strip()}')
            text = result.stdout
        match = SKILL_NAME.search(text.split('---', 2)[1]) if text.startswith('---\n') else None
        if not match:
            raise ValueError(f'no name in the frontmatter of {path}')
        found[match.group(1)] = rel.as_posix()
    return found


def subtrees(root, specs):
    if not specs:
        return []
    result = subprocess.run(['git', 'cat-file', '--batch-check=%(objectname)'], cwd=root,
                            input=''.join(f'{spec}\n' for spec in specs), capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(f'git cat-file failed: {result.stderr.strip()}')
    return [None if line.endswith(' missing') else line
            for line in result.stdout.splitlines()]


def record_is_scoped(root, suite, record):
    if 'scope' in record:
        return record['scope'] is not None
    # Older writers did not store the scope. A tree containing only entries in the
    # scope declared at the time could be partial, so it cannot prove a whole-tree run.
    tree = record['tree']
    registry = base_registry(root, tree)
    scope = (suite_scope(root, registry, suite['cwd'], [suite['command']])
             if isinstance(registry, dict) else None)
    return scope is not None and content_tree(root, commit=tree, scope=scope) == tree


def folder_suite_result(root, records, suite, folder, tree, scope):
    runs = [r for r in records if not r.get('kind') and not r.get('content_changed')
            and r.get('rel_cwd') == suite['cwd'] and r.get('command') == suite['command']
            and isinstance(r.get('tree'), str)]
    if scope is None:
        current, *recorded = subtrees(root, [f'{tree}:{folder}',
                                            *(f"{r['tree']}:{folder}" for r in runs)])
        for record, previous in zip(runs, recorded):
            if previous == current and not record_is_scoped(root, suite, record):
                return 'passed' if record.get('reusable') else 'failed'
    else:
        current = content_tree(root, commit=tree, scope=scope)
        registration, *recorded = subtrees(root, [f'{tree}:{REGISTRY_NAME}',
                                                *(f"{r['tree']}:{REGISTRY_NAME}" for r in runs)])
        for record, previous in zip(runs, recorded):
            saved = record['tree']
            saved_scope = record.get('scope')
            if saved_scope is not None and saved_scope != scope:
                continue
            # Project older whole-tree records through the same scope. The registry is in
            # the scope, so a different or unavailable registry already rules out a match.
            if (saved == current or saved_scope is None and registration is not None and previous == registration
                    and content_tree(root, commit=saved, scope=scope) == current):
                return 'passed' if record.get('reusable') else 'failed'
    return 'missing'


def lacking_folder_suites(root, registry, folders, commit=None):
    """The install snapshot and its missing evidence, as (folder, suite, reason) entries.

    Every registered suite in a skill needs a pass on its declared scope, or on the
    skill folder for an unscoped suite. A skill with suites also needs coverage of all
    its files. A coverage gap is reported as (folder, None, 'uncovered'). Both the
    installer and LAT's install-host check use this function.
    """
    suites = read_full_suites(registry)
    tree = content_tree(root, include_patterns(registry), commit)
    records = list(reversed(read_records()))
    lacking = []
    for folder in folders:
        current = subtrees(root, [f'{tree}:{folder}'])[0]
        if current is None:
            raise RuntimeError(f'{folder} is not in the content the gate fingerprints')
        scopes = []
        for suite in suites:
            rel = suite['cwd']
            if rel != folder and not rel.startswith(folder + '/'):
                continue
            scope = suite_scope(root, registry, rel, [suite['command']])
            scopes.append(scope)
            result = folder_suite_result(root, records, suite, folder, tree, scope)
            if result != 'passed':
                lacking.append((folder, suite, result))
        if scopes and all(scope is not None for scope in scopes):
            patterns = [pattern for scope in scopes for pattern in scope]
            paths = git_paths(['ls-tree', '-r', '--name-only', tree, '--', folder], root)
            if any(not any(glob_match(path, pattern) for pattern in patterns) for path in paths):
                lacking.append((folder, None, 'uncovered'))
    return tree, lacking


def flow_push_problems(root, commits, remote):
    """Why the release flow refuses the pushed preview or production refs."""
    problems = []
    for commit, refs in commits.items():
        for ref in refs:
            flow = release_flow_of(root, commit) if ref.startswith('refs/heads/') else None
            if flow is None:
                continue
            branch = ref.removeprefix('refs/heads/')
            if branch not in (flow['preview'], flow['production']):
                continue
            found = twice_failed_problems(root, commit, release_registry(root, commit))
            if branch == flow['preview']:
                found += preview_problems(root, flow, commit, remote)
            else:
                route, why = production_route(root, flow, commit, remote)
                if route == 'refused':
                    found.append(why)
                elif not release_approved(root, commit, branch):
                    found.append((f'{why}; ' if why else '') + f'no approval of {commit[:12]} by the '
                                 "user: ask, then push with `lat.py preauth do --action push "
                                 '--question <ID>`')
            problems += [f'{ref}: {why}' for why in found]
    return problems


def flow_deletions(root, lines):
    problems = []
    for line in lines:
        parts = line.split()
        if len(parts) != 4 or parts[1].strip('0') or not parts[2].startswith('refs/heads/'):
            continue
        flow = release_flow_of(root, 'HEAD')
        if flow and parts[2].removeprefix('refs/heads/') in (flow['preview'], flow['production']):
            problems.append(f'{parts[2]}: a release-flow branch may not be deleted')
    return problems


def cmd_pre_push(remote=None):
    root = repo_root(Path.cwd())
    lines = sys.stdin.read().splitlines()
    if root is None:
        warn('pre-push: not in a Git work tree; nothing checked')
        return 0
    try:
        commits = pushed_commits(root, lines)
        flow_refusals = flow_deletions(root, lines)
        if not commits and not flow_refusals:
            return 0
        flow_refusals += flow_push_problems(root, commits, remote or default_remote(root))
        missing, differs = {}, []
        for commit, refs in commits.items():
            registry = (release_registry(root, commit)
                        if any(is_flow_ref(root, commit, ref) for ref in refs)
                        else load_registry(root) or {})
            include = include_patterns(registry)
            lacking = lacking_full_suites(root, commit, registry)
            if lacking:
                missing[commit] = (refs, lacking)
                if content_tree(root, include) != content_tree(root, include, commit):
                    differs.append(commit)
    except (RuntimeError, ValueError) as exc:
        warn(f'push refused: {exc}. `git push --no-verify` skips this check.')
        return 1
    for why in flow_refusals:
        warn(f'push refused: {why}')
    if not missing:
        if flow_refusals:
            warn('`git push --no-verify` skips this check.')
            return 1
        warn('pre-push: every registered full suite passed for the pushed content')
        return 0
    warn('push refused: no passing full-suite record for the pushed content:')
    commands = []
    for commit, (refs, lacking) in missing.items():
        warn(f"  {', '.join(refs)} at {commit[:12]}:")
        for suite in lacking:
            warn(f"    {suite['cwd']}: {suite['command']}")
            if release_command(root, suite) not in commands:
                commands.append(release_command(root, suite))
    warn('Run each missing suite through the gate on that content (purpose release), then '
         'push again:')
    for command in commands:
        warn(f'  {command}')
    for commit in differs:
        warn(f'The work tree differs from {commit[:12]}; run the commands in a clean checkout '
             f'of it (for example `git switch --detach {commit[:12]}`).')
    warn('`git push --no-verify` skips this check.')
    return 1


HOOK_CREATED = '# suite-gate created this file; uninstall removes it.\n'


def hook_marks(hook):
    return f'# >>> suite-gate {hook} >>>', f'# <<< suite-gate {hook} <<<'


def hook_block(hook, created=False):
    run = shlex.join(['uv', 'run', '--no-project', 'python', str(SCRIPT), hook])
    begin, end = hook_marks(hook)
    head = (f'{begin}\n' + (HOOK_CREATED if created else '') +
            f'# Added by suite-gate.py install-{hook}; remove with uninstall-{hook}.\n')
    return (head + '# The pushed refs are kept for the rest of this hook on stdin.\n'
            'suite_gate_refs=$(mktemp) || exit 1\n'
            'trap \'rm -f "$suite_gate_refs"; exit 1\' HUP INT TERM\n'
            'cat > "$suite_gate_refs" || { rm -f "$suite_gate_refs"; exit 1; }\n'
            f'{run} "$@" < "$suite_gate_refs" || {{ rm -f "$suite_gate_refs"; exit 1; }}\n'
            'exec < "$suite_gate_refs"\n'
            'rm -f "$suite_gate_refs"\n'
            'trap - HUP INT TERM\n'
            f'{end}\n')


# An earlier gate installed a pre-commit check; only removing its block is left.
RETIRED_HOOK = 'pre-commit'
# A hook of only this line does nothing. Any other interpreter may be the check itself.
EMPTY_SHELLS = ('#!/bin/sh', '#!/usr/bin/env sh', '#!/bin/bash', '#!/usr/bin/env bash')


def is_retired_block(lines):
    """Whether these lines are exactly what an earlier gate wrote between its pre-commit markers:
    its comments and one command that names the gate by a plain absolute path. Blank lines
    do not count."""
    lines = [line for line in lines if line]
    if lines[:1] == [HOOK_CREATED.rstrip()]:
        lines = lines[1:]
    if len(lines) != 2 or lines[0] != ('# Added by suite-gate.py install-pre-commit; '
                                       'remove with uninstall-pre-commit.'):
        return False
    try:
        path = shlex.split(lines[1])[4]
    except (ValueError, IndexError):
        return False
    # Written out again and compared, so nothing the shell would expand passes for the gate.
    command = shlex.join(['uv', 'run', '--no-project', 'python', path, RETIRED_HOOK]) + ' || exit 1'
    return (lines[1] == command and os.path.isabs(path) and os.path.basename(path) == SCRIPT.name
            and '$' not in path and '`' not in path)


def updated_hook(text, action, hook='pre-push'):
    lines = re.findall(r'[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+', text or '')
    begin, end = hook_marks(hook)
    # An editor may have changed line ends or trailing spaces. Any other form of a marker is
    # not guessed at: pairing the wrong two would delete the user's lines between them.
    plain = [line.rstrip() for line in lines]
    marks = [i for i, line in enumerate(plain) if f'suite-gate {hook}' in line and ('>>>' in line or '<<<' in line)]
    if marks and [plain[i] for i in marks] != [begin, end]:
        raise ValueError('the suite-gate block is broken; inspect the hook')
    block_lines = plain[marks[0] + 1:marks[1]] if marks else []
    if hook == RETIRED_HOOK and marks and not is_retired_block(block_lines):
        raise ValueError('the suite-gate block is not as suite-gate wrote it, so it was left unchanged; '
                         'move your own lines out of it or remove the block by hand')
    # Only a file this installer created is removed; any other keeps all its own lines.
    created = HOOK_CREATED.rstrip() in block_lines
    if action == 'uninstall':
        if not marks:
            return text
        rest = lines[:marks[0]] + lines[marks[1] + 1:]
        if hook == RETIRED_HOOK:  # no longer installed, so a file that does nothing goes too
            left = [line.strip() for line in rest if line.strip()]
            empty = not left or len(left) == 1 and left[0] in EMPTY_SHELLS
        else:
            empty = created and ''.join(rest) == '#!/bin/sh\n'
        return None if empty else ''.join(rest)
    block = hook_block(hook, created)
    if marks:
        return ''.join(lines[:marks[0]]) + block + ''.join(lines[marks[1] + 1:])
    if text is None:
        return '#!/bin/sh\n' + hook_block(hook, created=True)
    if not lines or not SH_SHEBANG.fullmatch(lines[0].strip()):
        raise ValueError(f'the existing {hook} hook is not a sh or bash script, so it was '
                         'left unchanged. To chain it, move it to another name, make '
                         f'{hook} a sh script that runs it with "$@" (passing stdin on), then install '
                         'again')
    head = lines[0] if lines[0].endswith('\n') else lines[0] + '\n'
    return head + block + ''.join(lines[1:])


def cmd_hook_configure(hook, action, repo, preview):
    root = repo_root(Path(repo))
    if root is None:
        raise ValueError(f'{repo} is not a Git work tree')
    if action == 'install':
        registry = load_registry(root)
        if registry is None:
            raise ValueError(f'no {REGISTRY_NAME} at {root}: the {hook} check is only for '
                             'repos with a registry')
        read_full_suites(registry)
    # Always the repo's own hooks dir: a core.hooksPath may be shared by every repo.
    path = common_dir(root) / 'hooks' / hook
    active = (root / git(['rev-parse', '--git-path', 'hooks'], root).stdout.strip()).resolve()
    inactive = None
    if action == 'install' and active != path.parent:
        inactive = (f'Installed but NOT active: core.hooksPath={active} runs hooks from '
                    f'there, not from {path.parent}. Add a hand-over to {active}/{hook}, '
                    'for example:\n'
                    f'  local_hook="$(git rev-parse --git-common-dir)/hooks/{hook}"\n'
                    '  [ -x "$local_hook" ] && exec "$local_hook" "$@"\n'
                    '  exit 0')
    try:
        original = path.read_bytes()
    except FileNotFoundError:
        original = None
    before = original.decode() if original is not None else None
    if action == 'install' and original is not None and not os.access(path, os.X_OK):
        raise ValueError(f'{path} exists but is not executable, so Git ignores it; it was '
                         f'left unchanged. Make it executable (it will then run on every '
                         f'{hook.split("-")[1]}) or remove it, then install again')
    after = updated_hook(before, action, hook)
    if after == before:
        print(f'No changes: {path}')
    else:
        import difflib
        diff = ''.join(difflib.unified_diff((before or '').splitlines(True),
                                            (after or '').splitlines(True), fromfile=str(path), tofile=str(path)))
        print(diff, end='')
        if not preview:
            write_file(path, original, after, mode=0o755)
            print(f'Removed {path}' if after is None else f'Updated {path}')
    if inactive:
        print(inactive)
    return 0
