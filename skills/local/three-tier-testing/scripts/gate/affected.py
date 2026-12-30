"""The tests a change needs: selection by the map, their runs and the summary record."""

import difflib
import functools
import hashlib
import json
import os
import re
import uuid
from pathlib import Path

from .common import (
    Interrupted, agent_name, commits_ahead, git, git_paths, glob_match, head_commit, now_iso,
    pre_merge_command, repo_root, warn, work_files)
from .config import (
    MAP_DIR, REGISTRY_NAME, affected_text, base_registry, command_dir, include_patterns, is_mapped,
    load_config, load_registry, owning_dir, read_full_suites, read_map, suite_cwd)
from .fingerprint import PathIndex, compile_globs, content_snapshot, content_tree, fingerprint
from .output import failure_text
from .parser import ENV_ERROR, env_error_only, env_error_text, env_missing, is_env_error
from .runner import (
    Gate, _drive, _guarded, copy_included, failed_first, head_checkout, missing_here,
    prepare_dependencies, prepare_failed, rerun_only_text)
from .storage import append_record, read_records, reusable_record


def warn_unselected(missing):
    warn('the affected-test map selects none of these new test files:')
    for path in missing:
        warn(f'  {path}')
    warn(f'add rules in {MAP_DIR}/<topic>.json that map the files they test to them')


def core_tests(root, amap):
    """The test files affected.core names; ValueError for a name that selects nothing or
    that no affected.commands directory can run."""
    if not amap['core']:
        return []
    files = work_files(root)
    found = set()
    for pattern in amap['core']:
        matched = [p for p in files if glob_match(p, pattern)]
        if not matched:
            raise ValueError(f'affected.core entry {pattern} matches no file')
        found.update(matched)
    for test in found:
        if command_dir(test, amap['commands']) is None:
            raise ValueError(f'affected.core test {test} is in no affected.commands directory')
    return sorted(found)


def due_checks(amap, changed):
    return [c for c in amap['checks']
            if any(glob_match(path, p) for path in changed for p in c['paths'])]


def change_base(root, base, branch):
    if base is None and branch is None:
        raise RuntimeError('the registry names no integration_branch; add it or pass --base')
    if base is not None:
        result = git(['rev-parse', '--verify', '--quiet', base + '^{commit}'], root)
        if result.returncode != 0:
            raise RuntimeError(f'--base {base} is not a commit')
        return result.stdout.strip(), base
    result = git(['merge-base', 'HEAD', branch], root)
    if result.returncode != 0:
        raise RuntimeError(f'no merge-base of HEAD and {branch}: {result.stderr.strip()}')
    return result.stdout.strip(), f'merge-base of HEAD and {branch}'


def changed_files(root, base):
    diff = git_paths(['diff', '--name-only', '--no-renames', base, '--'], root)
    new = git_paths(['ls-files', '--others', '--exclude-standard'], root)
    return sorted(set(diff) | set(new))


def _split_registry(data):
    affected = data.get('affected') if isinstance(data, dict) else None
    if not isinstance(affected, dict) or not isinstance(affected.get('map'), list):
        return None
    rest = dict(data, affected={k: v for k, v in affected.items() if k != 'map'})
    return rest, [json.dumps(rule, sort_keys=True) for rule in affected['map']]


def shares_registry(data):
    affected = data.get('affected') if isinstance(data, dict) else None
    shared = affected.get('shared') if isinstance(affected, dict) else None
    return isinstance(shared, list) and any(isinstance(p, str) and glob_match(REGISTRY_NAME, p) for p in shared)


def registry_map_changes(root, before):
    try:
        old = _split_registry(before)
        new = _split_registry(json.loads((root / REGISTRY_NAME).read_text()))
    except (OSError, ValueError):
        return None
    if old is None or new is None or old[0] != new[0]:
        return None
    added = []
    matcher = difflib.SequenceMatcher(None, old[1], new[1], autojunk=False)
    for op, i1, i2, j1, j2 in matcher.get_opcodes():
        # A changed rule is replaced in place; an old rule left without a new one in its
        # place was removed, even when other rules are added elsewhere.
        if op in ('delete', 'replace') and i2 - i1 > j2 - j1:
            return 'a map rule was removed'
        if op in ('insert', 'replace'):
            added.extend(json.loads(rule) for rule in new[1][j1:j2])
    return added


def select_tests(root, changed, amap, base=None):
    files = PathIndex(git_paths(['ls-files', '-co', '--exclude-standard'], root))
    changes = PathIndex(changed)
    rules = amap['rules']
    compile_globs([f'{MAP_DIR}/*.json', *amap['shared'],
                   *(p for rule in rules for key in ('paths', 'tests') for p in rule[key])])
    changed_tests = set(changes.matching({p for rule in rules for p in rule['tests']}))
    selected, fallback = {}, []

    @functools.cache
    def matching_tests(patterns):
        return [t for t in files.matching(patterns) if (root / t).is_file()]

    @functools.cache
    def first_hits():
        """{changed path: [(rule, the first of its `paths` that matches)]}, in rule order."""
        found = {}
        for rule in rules:
            hits = {}
            for pattern in rule['paths']:
                for path in changes.matching([pattern]):
                    hits.setdefault(path, pattern)
            for path, pattern in hits.items():
                found.setdefault(path, []).append((rule, pattern))
        return found

    def select_rules(path, new_rules, hit=None):
        for rule in new_rules:
            tests = matching_tests(tuple(rule['tests']))
            if rule['tests'] and not tests:
                fallback.append((path, f"{hit or path} maps to tests that match no file: " + ', '.join(rule['tests'])))
            why = f'{path} matches {hit}' if hit else f"{path} maps {', '.join(rule['paths'])}"
            for test in tests:
                selected.setdefault(test, []).append(why)

    def apply_map(path):
        """Select what the changed path is itself (a test) and what the rules give it;
        False when the map says nothing about it."""
        if path in changed_tests and (root / path).is_file():
            selected.setdefault(path, []).append('test file changed')
        hits = first_hits().get(path, ())
        for rule, hit in hits:
            select_rules(path, [rule], hit)
        return path in changed_tests or bool(hits)

    for path in changed:
        map_file = glob_match(path, f'{MAP_DIR}/*.json') and (root / path).is_file()
        shared = next((p for p in amap['shared'] if glob_match(path, p)), None)
        # With release_flow no full suite covers a shared file, so its mapped tests run too.
        if amap['release'] is not None:
            before = (base_registry(root, base)
                      if path == REGISTRY_NAME and base is not None else None)
            if shared or shares_registry(before):
                why = f'shared path {shared}' if shared else 'no longer a shared path'
                apply_map(path)
                if map_file:
                    select_rules(path, json.loads((root / path).read_text())['map'])
                elif path == REGISTRY_NAME and base is not None:
                    added = registry_map_changes(root, before)
                    if isinstance(added, list):
                        select_rules(path, added)
                    else:
                        why = added or why
                fallback.append((path, why))
                continue
        if map_file:
            # A map file only adds rules: run the tests it maps to, even when shared.
            select_rules(path, json.loads((root / path).read_text())['map'])
            continue
        if path == REGISTRY_NAME and base is not None:
            before = base_registry(root, base)
            # Shared at the base too, so dropping it from shared still counts as a change.
            if shared or shares_registry(before):
                added = registry_map_changes(root, before)
                if isinstance(added, list):
                    select_rules(path, added)
                else:
                    fallback.append((path, added or (f'shared path {shared}' if shared
                                                     else 'no longer a shared path')))
                continue
        if shared:
            fallback.append((path, f'shared path {shared}'))
            continue
        if not apply_map(path):
            fallback.append((path, 'not in the affected-test map'))
    return selected, fallback


def _test_shape(names):
    prefix = os.path.commonprefix(names)
    prefix = prefix[:max(prefix.rfind(c) for c in '._-') + 1]
    suffix = os.path.commonprefix([n[::-1] for n in names])[::-1]
    suffix = suffix[suffix.find('.'):] if '.' in suffix else ''
    return (prefix, suffix) if prefix or suffix.count('.') > 1 else None


def unselected_new_tests(root, base, changed, amap, selected):
    at_base = set(git_paths(['ls-tree', '-r', '--name-only', base], root))
    patterns = [p for rule in amap['rules'] for p in rule['tests']]
    known = {}
    for path in git_paths(['ls-files', '-co', '--exclude-standard'], root):
        if any(glob_match(path, p) for p in patterns):
            known.setdefault(os.path.dirname(path), set()).add(os.path.basename(path))
    missing = []
    for path in changed:
        if path in at_base or path in selected or not (root / path).is_file():
            continue
        if any(glob_match(path, p) for p in patterns):
            missing.append(path)
            continue
        directory, name = os.path.split(path)
        names = sorted(known.get(directory, set()) - {name})
        shape = _test_shape(names) if len(names) > 1 else None
        if shape and name.startswith(shape[0]) and name.endswith(shape[1]) \
                and len(name) > len(shape[0]) + len(shape[1]):
            missing.append(path)
    return missing


def write_summary(root, checkout, run_id, base, changed, start, results, *, nothing_selected,
                  interrupted, started_at, purpose='post-merge', triggers=None):
    """Write the summary of one affected run with a purpose (`kind: affected-summary`) for
    the repo at root, run in checkout: it passed only when every group exited 0 (a pass after
    the rerun of failed files, or a reused pass, counts), nothing was interrupted and the
    checkout's content (HEAD and its tree) did not change."""
    end = (head_commit(checkout), content_tree(checkout))
    changed_content = end != start or any(r['content_changed'] for r in results)
    passed = (not interrupted and not changed_content
              and all(r['exit_code'] == 0 for r in results))
    record = {'kind': 'affected-summary', 'purpose': purpose, 'run_id': run_id,
        'repo': str(root), 'base': base, 'commit': start[0], 'tree': start[1],
        'changed_files': changed, 'groups': results, 'nothing_selected': nothing_selected,
        'interrupted': interrupted, 'content_changed': changed_content, 'passed': passed,
        'rerun_only': [{'kind': r['kind'], 'dir': r['dir'], **r['rerun_only']}
                       for r in results if r.get('rerun_only')],
        'exit_code': 0 if passed else 1, 'reusable': False, 'agent': agent_name(),
        **({} if triggers is None else {'trigger_files': triggers}),
        'time': started_at, 'finished': now_iso()}
    append_record(record)
    if nothing_selected:
        warn(f'{purpose} summary: no tests were selected for this change; nothing ran'
             + ('; it counts as passed' if passed else ''))
    if changed_content:
        warn(f'{purpose} summary: the content changed during the run, so it counts as failed; '
             'run it again on unchanged content')
    reused = sum(1 for r in results if r.get('reused'))
    skipped = sum(r.get('skipped') or 0 for r in results)
    verdict = ((f'passed with {skipped} test(s) skipped' if skipped else 'passed') if passed
               else 'interrupted (not a test failure)' if interrupted
               else f'not passed: {ENV_ERROR}, not a test failure' + (
                   f" (missing program {', '.join(env_missing(results))})"
                   if env_missing(results) else '')
               if env_error_only(record) else 'FAILED')
    warn(f"{purpose} summary {run_id[:12]}: {verdict} "
         f'({len(results)} group(s), {reused} reused, base {base[:12]}, '
         f'commit {(start[0] or "-")[:12]})')
    ahead = commits_ahead(root, start[0])
    if ahead:
        warn(f'{purpose} summary: this result covers only {start[0][:12]}; HEAD of {root} is '
             f'now {head_commit(root)[:12]} ({ahead} more commit(s))')
    for group in results:
        if is_env_error(group):
            warn(f"{purpose} summary: {group['kind']} in {group['dir']} not run: "
                 f"{group['not_run']}")
        if group.get('rerun_blocked'):
            warn(f"{purpose} summary: {group['kind']} in {group['dir']} FAILED its tests "
                 f"(exit {group['exit_code']}): {group['rerun_blocked']}")
        if group.get('timed_out'):
            warn(f"{purpose} summary: {group['kind']} in {group['dir']} TIMED OUT, "
                 f"fingerprint {group['fingerprint']}")
        if failed_group(group):
            kept = group.get('failure_output')
            warn(f"{purpose} summary: {group['kind']} in {group['dir']} FAILED exit "
                 f"{group['exit_code']}, record {group['record_id'] or '-'}, full output: "
                 f"{failure_text(kept) if kept else 'not kept'}")
    for group in record['rerun_only']:
        warn(f"{purpose} summary: {group['kind']} in {group['dir']} "
             f"{rerun_only_text(group['failed_first'])}, fingerprint {group['fingerprint']}; "
             'a reviewer must look at it before the merge')
    return record


RELEASE_NEEDS_MAP = ('release_flow is set, so affected never runs full suites: it needs '
                     'affected.map and the core tests in affected.core')


def cmd_affected(base, purpose=None):
    def select(root, amap, commit, origin):
        changed = changed_files(root, commit)
        warn(f'change against {origin} ({commit[:12]}): {len(changed)} file(s)')
        for path in changed:
            warn(f'  {path}')
        selected, fallback = select_tests(root, changed, amap, commit)
        missing = unselected_new_tests(root, commit, changed, amap, selected)
        if missing:
            warn_unselected(missing)
            warn('then run affected again; nothing ran')
            return None
        try:
            core_tests(root, amap)  # a bad core list fails before anything runs
        except ValueError as exc:
            warn(f'{root / REGISTRY_NAME}: {exc}')
            return None
        return changed, selected, fallback

    def post_merge(root, commit, origin, mapped=True):
        head = head_commit(root)
        if head is None:
            warn('affected --purpose post-merge: HEAD is not a commit yet')
            return 2
        with head_checkout(root, head) as checkout:
            registry = load_registry(checkout) or {}
            amap = None
            if not mapped and registry.get('release_flow') is not None:
                warn(f'{REGISTRY_NAME} at HEAD {head[:12]}: {RELEASE_NEEDS_MAP}')
                return 2
            if mapped:
                if not is_mapped(registry):
                    warn(f'the {REGISTRY_NAME} committed at HEAD {head[:12]} has no affected-test '
                         'map; commit the map first')
                    return 2
                try:
                    amap = read_map(registry)
                except ValueError as exc:
                    warn(f'{REGISTRY_NAME} at HEAD {head[:12]}: {exc}')
                    return 2
            copy_included(root, checkout, registry)
            return summarized(root, checkout, amap, commit, origin, functools.cache(prepare_dependencies))

    def pre_merge(root, amap, commit, origin):
        if head_commit(root) is None:
            warn('affected --purpose pre-merge: HEAD is not a commit yet')
            return 2
        if git(['status', '--porcelain'], root).stdout.strip():
            warn(f'{root} has uncommitted changes; they are tested and recorded with the rest, '
                 'but the merged content will not match them, so the merge check does not accept '
                 'this run for the commit. Commit them first.')
        return summarized(root, root, amap, commit, origin)

    def summarized(root, checkout, amap, commit, origin, prepare=None):
        start = (head_commit(checkout), content_tree(checkout))
        started_at = now_iso()
        if amap is None:
            try:
                suites = read_full_suites(load_registry(checkout) or {})
            except ValueError as exc:
                warn(f'no affected-test map, so affected --purpose {purpose} runs the registered '
                     f'full suites, but {REGISTRY_NAME}: {exc}')
                return 2
            changed = changed_files(checkout, commit)
            warn(f'change against {origin} ({commit[:12]}): {len(changed)} file(s)')
            warn(f'no affected-test map: the {purpose} check runs every registered full suite '
                 'once; a pass on the same content is reused')
        else:
            chosen = select(checkout, amap, commit, origin)
            if chosen is None:
                return 2
            changed, selected, fallback = chosen
        run_id = uuid.uuid4().hex
        warn(f'{purpose} run {run_id[:12]}: every record of this run carries this run_id')
        results, extra = [], {}
        try:
            if amap is None:
                code = full_suites(checkout, suites, prepare, results, run_id)
            else:
                extra.update(base=commit, changed_files=changed, run_id=run_id)
                if purpose == 'pre-merge':
                    extra['purpose'] = purpose
                code = run_selected(checkout, amap, selected, fallback, extra, prepare, results=results)[0]
        except Interrupted:
            write_summary(root, checkout, run_id, commit, changed, start, results,
                          nothing_selected=False, interrupted=True, started_at=started_at, purpose=purpose,
                          triggers=extra.get('trigger_files'))
            raise
        summary = write_summary(root, checkout, run_id, commit, changed, start, results,
                                nothing_selected=code is None, interrupted=False,
                                started_at=started_at, purpose=purpose,
                                triggers=extra.get('trigger_files'))
        return code or summary['exit_code']

    def full_suites(checkout, suites, prepare, results, run_id):
        def unprepared(cwd, directory):
            reason = (prepare(cwd) if prepare else None) or missing_here(checkout, cwd)
            return prepare_failed(directory, reason) if reason else None

        plans = ((s, {'purpose': purpose, 'run_id': run_id}) for s in suites)
        return run_full_groups(checkout, plans, unprepared, results, skip_passed=bool(prepare))[0]

    def unmapped(root, registry):
        if (registry or {}).get('release_flow') is not None:
            warn(f'{root / REGISTRY_NAME}: {RELEASE_NEEDS_MAP}')
            return 2
        if not purpose:
            warn('no affected-test map in this project (`affected.map` in '
                 f'{REGISTRY_NAME}). While editing, run the test files you choose. Before '
                 'merging, run the registered full suites once on the final version:\n'
                 f'  {pre_merge_command(registry)}\n'
                 f'or one full suite through `suite-gate.py run -- <cmd>`')
            return 2
        commit, origin = change_base(root, base, (registry or {}).get('integration_branch'))
        if purpose == 'pre-merge':
            return pre_merge(root, None, commit, origin)
        return post_merge(root, commit, origin, mapped=False)

    def body():
        root = repo_root(Path.cwd())
        if root is None:
            warn('affected: not in a Git work tree')
            return 2
        registry = load_registry(Path.cwd())
        if purpose == 'post-merge' and base is None:
            warn('affected --purpose post-merge needs --base <commit>: the commit this batch '
                 'of work started from')
            return 2
        if not is_mapped(registry or {}):
            return unmapped(root, registry)
        try:
            amap = read_map(registry)
        except ValueError as exc:
            warn(f'{root / REGISTRY_NAME}: {exc}')
            return 2
        commit, origin = change_base(root, base, amap['branch'])
        if purpose == 'pre-merge':
            return pre_merge(root, amap, commit, origin)
        if purpose:
            return post_merge(root, commit, origin)
        chosen = select(root, amap, commit, origin)
        if chosen is None:
            return 2
        changed, selected, fallback = chosen
        @functools.cache
        def prepare(cwd):
            if not (cwd / 'node_modules').is_dir():
                return prepare_dependencies(cwd)
        code = run_selected(root, amap, selected, fallback,
                            {'base': commit, 'changed_files': changed}, prepare)[0]
        if code is None:
            warn('no tests selected for this change; nothing to run')
            warn('hint: on an integration branch the base must be given with --base <commit> '
                 '(the commit this work started from); without it the change is empty')
            return 0
        return code
    return _guarded(body)


def drive_group(results, kind, directory, command, gate, action, tests=None):
    try:
        code = _drive(gate, action)
    except Interrupted:
        results.append(group_result(kind, directory, command, None, gate, tests, interrupted=True))
        raise
    results.append(group_result(kind, directory, command, code, gate, tests))
    return code


def group_result(kind, directory, command, code, gate=None, tests=None, not_run=None,
                 interrupted=False, earlier=None):
    """One group of an affected run, as the post-merge summary lists it; earlier is the
    passing affected record reused instead of running it."""
    record = gate.record if gate else None
    error = (record or {}).get('env_error')
    # A first run that failed its tests is a test failure even when its rerun was blocked.
    if error and not error.get('on_rerun') and not not_run:
        not_run = env_error_text(error)
    reused = gate.reused if gate else earlier
    ran = reused or record  # a reused pass keeps the mark of the record it reuses
    return {'kind': kind, 'dir': directory, 'command': command, 'tests': tests,
        # Affected and check groups skip run(), which sets gate.me's; a reuse record has none.
        'exit_code': code, 'fingerprint': ((record or {}).get('fingerprint') or gate.me['fingerprint']
                        if gate else earlier.get('fingerprint') if earlier else None),
        'record_id': (record or {}).get('record_id'),  # None when nothing ran (a reused pass)
        **({'failure_output': record['failure_output']}
           if code and record and record.get('failure_output') else {}),
        'flaky': bool(ran and ran.get('flaky')),
        'skipped': (ran or {}).get('skipped') or 0,
        'rerun_only': ({'fingerprint': ran.get('fingerprint'), 'failed_first': failed_first(ran)}
                       if ran and failed_first(ran) else None),
        **({'reaped': gate.reaped} if interrupted else {}),
        **({'environment_fault': record['environment_fault']}
           if record and record.get('environment_fault') else {}),
        'content_changed': bool(record and record.get('content_changed')),
        'timed_out': bool(record and record.get('timed_out')),
        'reused': None if reused is None else {'time': reused.get('time'), 'agent': reused.get('agent'),
            'purpose': reused.get('purpose'), 'fingerprint': reused.get('fingerprint'),
            'run_id': reused.get('run_id')}, 'not_run': not_run, 'interrupted': interrupted,
        'rerun_blocked': env_error_text(error) if error and error.get('on_rerun') else None}


def failed_group(group):
    """Whether this group of a summary ran its tests and failed."""
    return bool(group.get('exit_code')) and not group.get('not_run')


def is_gate_config(path):
    return path == REGISTRY_NAME or glob_match(path, f'{MAP_DIR}/**')


class MapContent:
    """The content of root as content_tree() counts it, seen through the affected-test map,
    for the fingerprints of single tests and checks that let a later run reuse their pass
    when the merged content differs only in files the map ties to other tests. The registry
    and map files count for a test only when a rule that selects it names them in `paths`;
    otherwise what they decide (the template, the rules of a test) is part of the
    fingerprint instead."""

    def __init__(self, root, amap):
        self.amap = amap
        include = include_patterns(load_registry(root) or {})
        self.core = frozenset(core_tests(root, amap))
        entries = [f'{mode} {oid} 0\t{path}' for path, mode, oid in content_snapshot(root, include).entries]
        patterns = [p for rule in amap['rules'] for p in rule['tests']]
        self.entries = entries
        self.files = []  # (entry, path, indexes of the rules whose paths hold it, shared, unmapped)
        for entry in entries:
            path = entry.split('\t', 1)[1]
            hits = frozenset(i for i, rule in enumerate(amap['rules'])
                             if any(glob_match(path, p) for p in rule['paths']))
            config = is_gate_config(path)
            shared = not config and any(glob_match(path, p) for p in amap['shared'])
            unmapped = not config and not hits and not any(glob_match(path, p)
                                                           for p in patterns)
            self.files.append((entry, path, hits, shared, unmapped))

    @staticmethod
    def _digest(what, kept):
        return hashlib.sha256(json.dumps([what, sorted(kept)]).encode()).hexdigest()

    def test(self, directory, test):
        if test in self.core:  # it guards the whole content: only the same content reuses it
            return self._digest([directory, self.amap['commands'][directory], 'core'],
                                self.entries)
        rules = {i for i, rule in enumerate(self.amap['rules'])
                 if any(glob_match(test, p) for p in rule['tests'])}
        kept = [entry for entry, path, hits, shared, unmapped in self.files
                if path == test or shared or unmapped or hits & rules]
        return self._digest([directory, self.amap['commands'][directory],
                             [self.amap['rules'][i] for i in sorted(rules)]], kept)

    def check(self, check):
        return self._digest([check['cwd'], check['command']], self.entries)


def passed_affected(record):
    return (record.get('kind') == 'affected' and record.get('exit_code') == 0
            and not record.get('content_changed') and not record.get('flaky'))


def earlier_test_passes(fps, core=()):
    """(passed records, each with the tests it stands for, and the tests left to run). A record
    counts when every test in it is unchanged; a changed core test does not discard the rest
    of its record, as a core test's content is the whole repository."""
    left, found = dict(fps), []
    for record in reversed(read_records()):
        ran = record.get('test_fingerprints')
        if not left:
            break
        if not isinstance(ran, dict) or not ran or not passed_affected(record):
            continue
        same = {test: fp for test, fp in ran.items() if left.get(test) == fp}
        if same and all(test in same or test in core for test in ran):
            found.append((record, same))
            for test in same:
                del left[test]
    return found, sorted(left)


def earlier_check_pass(fp):
    return next((r for r in reversed(read_records())
                 if r.get('check_fingerprint') == fp and passed_affected(r)), None)


def warn_reuse(what, record):
    run = f", run {record['run_id'][:12]}" if record.get('run_id') else ''
    purpose = f", purpose {record['purpose']}" if record.get('purpose') else ''
    warn(f"{what}: same tests and content already passed; reusing the record of "
         f"{record.get('time')} by {record.get('agent')} (fingerprint "
         f"{(record.get('fingerprint') or '-')[:12]}{run}{purpose}), not running again")


def run_selected(root, amap, selected, fallback, extra, prepare=None, results=None):
    """Run the selected tests per affected.commands directory, and the full suites a fallback
    needs, through the gate. (exit code, [(directory, command, tests) that failed]); the code
    is None when nothing was selected. prepare(cwd) installs a directory's dependencies first
    and returns what failed, or None. Each group
    (a check, a directory's tests or a full suite) is appended to results as group_result()."""
    results = [] if results is None else results
    groups, homeless = {}, []
    release = amap['release'] is not None
    if release:
        triggers = sorted({path for path, _ in fallback})
        extra['trigger_files'] = triggers
        if triggers:
            warn('shared or unlisted files; with release_flow the core tests and the tests '
                 'mapped to them cover them and no full suite starts:')
            for path, why in fallback:
                warn(f'  {path}: {why}')
        if selected or fallback:
            selected = {t: list(why) for t, why in selected.items()}
            for test in core_tests(root, amap):
                selected.setdefault(test, []).append('core test')
        fallback = []
    for test in sorted(selected):
        directory = command_dir(test, amap['commands'])
        if directory is None:
            (homeless if release else fallback).append(
                (test, 'no affected.commands directory holds this test'))
        else:
            groups.setdefault(directory, []).append(test)
    code, failed = 0, []
    # A selected test no command can run must not pass unrun.
    for test, why in homeless:
        warn(f'  {test}: {why}; add its directory to affected.commands')
        results.append(group_result('affected', '.', None, 2, tests=[test], not_run=why))
        code = 2
        failed.append(('.', None, [test]))
    checks = due_checks(amap, extra['changed_files'])

    def unprepared(cwd, what):
        reason = (prepare(cwd) if prepare else None) or missing_here(root, cwd)
        return prepare_failed(what, reason) if reason else None

    if fallback:
        suites = fallback_suites(amap['suites'], [path for path, _ in fallback])
        warn('this change needs the full suite (map fallback):')
        for path, why in fallback:
            warn(f'  {path}: {why}')
        triggers = sorted({path for path, _ in fallback})
        plans = ((s, {'purpose': 'map-fallback', 'trigger_files': triggers}) for s in suites)
        code, failed = run_full_groups(root, plans, unprepared, results, extra.get('run_id'))
        # The full suites run the tests in their directories; the rest still run here, as do
        # those in a deeper directory whose own full suite was not chosen.
        ran = {s['cwd'] for s in suites}
        registered = {s['cwd'] for s in amap['suites']}
        groups = {d: kept for d, tests in groups.items()
                  if (kept := [t for t in tests if command_dir(t, registered) not in ran])}
        if not groups and not checks:
            return code, failed
    elif not groups and not checks:
        return code or None, failed
    content = MapContent(root, amap)
    fps = {d: {t: content.test(d, t) for t in tests} for d, tests in groups.items()}
    taken = []  # (reused result, fingerprint it was taken for, fingerprint of MapContent now)
    for directory in list(groups):
        earlier, left = earlier_test_passes(fps[directory], content.core)
        for record, same in earlier:
            warn_reuse(f'{len(same)} test(s) in {directory}', record)
            results.append(group_result('affected', directory, record.get('command'), 0,
                                        tests=sorted(same), earlier=record))
            taken.append((results[-1], same,
                          lambda now, d=directory, ts=list(same):
                          {t: now.test(d, t) for t in ts}))
        if left:
            groups[directory] = left
        else:
            del groups[directory]
    code, failed = _run_left(root, amap, selected, groups, checks, extra, unprepared,
                             results, content, taken, code, failed)
    if taken:
        # A reuse whose content something run after it changed no longer describes this
        # content: it counts as content changed and fails the run.
        now = MapContent(root, amap)
        for result, was, fp in taken:
            if fp(now) != was:
                result['content_changed'] = True
                code = code or 1
                failed.append((result['dir'], result['command'], result['tests'] or ['check']))
                warn(f"the content of the reused {result['kind']} in {result['dir']} changed "
                     'during the run; it counts as content changed and fails the run')
    return code, failed


def _run_left(root, amap, selected, groups, checks, extra, unprepared, results, content,
              taken, code, failed):
    if not groups and not checks:
        return code, failed
    if amap.get('share') is not None and amap['release'] is None:
        large = large_selections(root, amap, groups)
        if large:
            plans = large_plans(large, amap['share'])
            result, more = run_full_groups(root, plans, unprepared, results, extra.get('run_id'))
            code, failed = code or result, failed + more
            covered = {t for _, selected, _ in large for t in selected}
            groups = {d: kept for d, tests in groups.items()
                      if (kept := [t for t in tests if t not in covered])}
            if not groups and not checks:
                return code, failed
    if groups:
        warn('selected tests:')
    for test in sorted(t for tests in groups.values() for t in tests):
        warn(f"  {test}  ({'; '.join(selected[test])})")
    def execute(directory, text, cwd, tests=None, check=None):
        nonlocal code
        kind = 'check' if check else 'affected'
        note = unprepared(cwd, directory)
        if note:
            results.append(group_result(kind, directory, text, 2, tests=tests, not_run=note))
            result = 2
        else:
            verb = 'checking' if check else 'running'
            warn(f'{verb} in {directory}: {text}')
            # Earlier checks may have changed files. Fingerprint again immediately before execution.
            now = MapContent(root, amap)
            metadata = dict(extra, kind='affected', reusable=False, selected_tests=tests or [],
                            why={t: selected[t] for t in tests or []})
            if check:
                metadata['check_fingerprint'] = now.check(check)
            else:
                metadata['test_fingerprints'] = {t: now.test(directory, t) for t in tests}
            gate = Gate([text], cwd, None, load_config(), metadata, template=not check)
            result = drive_group(results, kind, directory, text, gate,
                                 lambda: gate.execute_unqueued(gate.fingerprint()), tests)
        if result:
            failed.append((directory, text, tests or ['check']))
            code = code or result

    for check in checks:
        check_fp = content.check(check)
        earlier = earlier_check_pass(check_fp)
        if earlier:
            warn_reuse(f"check in {check['cwd']}", earlier)
            results.append(group_result('check', check['cwd'], check['command'], 0, earlier=earlier))
            taken.append((results[-1], check_fp, lambda now, c=check: now.check(c)))
        else:
            execute(check['cwd'], check['command'], suite_cwd(root, check), check=check)
    for directory, tests in groups.items():
        text, cwd = affected_text(root, amap['commands'], directory, tests)
        execute(directory, text, cwd, tests)
    return code, failed


# File names test runners pick up by default (pytest/unittest, Go, bun/jest/vitest).
TEST_NAME = re.compile(r'test_.+\.py|.+_test\.(?:py|go)|.+\.(?:test|spec)\.[cm]?[jt]sx?')


def large_selections(root, amap, groups):
    patterns = [p for rule in amap['rules'] for p in rule['tests']]
    files = [p for p in work_files(root)
             if TEST_NAME.fullmatch(os.path.basename(p))
             or any(glob_match(p, pattern) for pattern in patterns)]
    suites = amap['suites']
    tests = [t for d, chosen in groups.items() for t in chosen]
    large = []
    for cwd in dict.fromkeys(s['cwd'] for s in suites):
        selected = [t for t in tests if owning_dir(suites, t) == cwd]
        if not selected:
            continue
        known = set(selected) | {f for f in files if owning_dir(suites, f) == cwd}
        if len(selected) > amap['share'] * len(known):
            large += [(s, selected, len(known)) for s in suites if s['cwd'] == cwd]
    return large


def large_plans(large, share):
    for suite, selected, known in large:
        warn(f"the selection covers {len(selected)} of {known} test files in {suite['cwd']}, "
             f'over the share of {share:g} set in affected.full_suite_share; running its full suite instead:')
        yield suite, {'purpose': 'large-selection', 'selected_tests': selected, 'suite_tests': known, 'share': share}


def fallback_suites(suites, triggers):
    """The full suites these paths need: those whose directory holds one, and those that declare
    one in `depends_on`. A path no directory holds needs them all."""
    chosen = {i for i, s in enumerate(suites)
              if any(glob_match(path, p) for path in triggers for p in s.get('depends_on') or ())}
    for path in triggers:
        holders = {i for i, s in enumerate(suites)
                   if s['cwd'] != '.' and path.startswith(s['cwd'] + '/')}
        if not holders:
            return suites
        chosen |= holders
    return [s for i, s in enumerate(suites) if i in chosen]


def run_full_groups(root, plans, unprepared, results, run_id=None, *, skip_passed=False):
    code, failed = 0, []
    for suite, metadata in plans:
        directory, text = suite['cwd'], suite['command']
        warn(f"full suite in {directory}: {text}")
        cwd = suite_cwd(root, suite)
        info = fingerprint(cwd, [text]) if skip_passed else None
        note = None if info and reusable_record(info['fingerprint']) else unprepared(cwd, directory)
        if note:
            result = 2
            results.append(group_result('full-suite', directory, text, 2, not_run=note))
        else:
            if run_id:
                metadata['run_id'] = run_id
            gate = Gate([text], cwd, None, load_config(), metadata)
            result = drive_group(results, 'full-suite', directory, text, gate, gate.run, metadata.get('selected_tests'))
        if result:
            failed.append((directory, text, None))
            code = code or result
    return code, failed
