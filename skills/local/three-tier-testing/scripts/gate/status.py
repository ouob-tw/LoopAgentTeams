"""`status`: what runs, what waits and the recent records."""

import json
import sys
import time

from .common import GIB, cleanup_policy, fmt_bytes, fmt_seconds, warn
from .config import load_config
from .host import fmt_num, gate_alive, holder_usage, host_view, reservation_of, unused_reservation
from .storage import (
    StateNotReady, database, fingerprint_evidence, last_pass_time, parse_time, quiet_seconds, recent_failure_outputs, recent_faults, recent_records,
    record_fingerprint, with_state)

# `status --json` starts in a few tens of milliseconds: what only the text form or a rare state
# needs (runner, parser, remote hosts) is imported where it is used.

FAILURE_LISTED = 10  # failure outputs `status` lists


def failure_outputs(records):
    found = [dict(r['failure_output'], time=r.get('time'), command=r.get('command'),
                  fingerprint=record_fingerprint(r))
             for r in records if isinstance(r.get('failure_output'), dict)]
    return found[-FAILURE_LISTED:]


def unhandled_background(state):
    """The failed background runs without a ticket whose suite did not pass since."""
    out = []
    for key, attempt in (state.get('background') or {}).items():
        if attempt.get('result') != 'failed' or attempt.get('ticket'):
            continue
        passed, failed = last_pass_time(json.loads(key)), parse_time(attempt.get('time'))
        if passed is None or failed is None or passed < failed:
            out.append(attempt)
    return out


def shown_gaps(state, config):
    if not state.get('remote_gaps'):
        return []
    from .remote_legacy import GAP_HINT, gap_reason, live_gaps
    return sorted((dict(g, reason=gap_reason(g, config), hint=GAP_HINT)
                   for g in live_gaps(state, config).values()),
                  key=lambda g: (g['host'], g['project'], g['dir']))


def cmd_status(as_json, fp_prefix, limit):
    try:
        with database():
            return _status(as_json, fp_prefix, limit)
    except StateNotReady as exc:
        warn(str(exc))
        return 2


def _status(as_json, fp_prefix, limit):
    config = load_config()

    def look(state):
        host = host_view(state, config)
        def shown(holder):
            cpu, mem, source = reservation_of(holder, config)
            return dict(holder, usage=holder_usage(holder), unused=unused_reservation(
                holder, config), reservation={'cpu_cores': cpu, 'mem_bytes': mem, 'source': source},
                quiet_s=quiet_seconds(holder))
        running, gaps = [shown(h) for h in state['slots']], shown_gaps(state, config)
        state.get('cleanup')  # read now, with the rest
        return dict(state), host, running, gaps

    state, host, running, gaps = with_state(look)
    background = unhandled_background(state)
    kept = failure_outputs(recent_failure_outputs(FAILURE_LISTED, fp_prefix))
    faults, records = recent_faults(limit), recent_records(limit, fp_prefix)
    cap, floor = config['max_slots'], min(config['min_slots'], config['max_slots'])
    unused_cpu = sum(h['unused'][0] for h in running)
    unused_mem = sum(h['unused'][1] for h in running)
    reserve = config['mem_reserve_gb'] * GIB
    free, avail = host['cpu_free_cores'], host['mem_available_bytes']
    host.update({'unused_reservation': {'cpu_cores': unused_cpu, 'mem_bytes': unused_mem},
        'mem_reserve_bytes': reserve, 'cpu_left_cores': None if free is None else free - unused_cpu,
        'mem_left_bytes': None if avail is None else avail - unused_mem - reserve})
    waiting = []
    for waiter in state['waiters']:
        cpu, mem, source = reservation_of(waiter, config)
        waiting.append(dict(waiter, reservation={'cpu_cores': cpu, 'mem_bytes': mem, 'source': source}))
    cleanup = [dict(unit, median=cleanup_policy.cleanup_median(unit), due=cleanup_policy.cleanup_due(unit))
               for unit in state.get('cleanup', {}).values()]
    if as_json:
        shown = [{k: v for k, v in h.items() if k != 'unused'} for h in running]
        # What a named fingerprint is judged by, apart from the page of records shown.
        evidence = {'evidence': fingerprint_evidence(fp_prefix)} if fp_prefix else {}
        print(json.dumps({**evidence, 'min_slots': floor, 'max_slots': cap, 'config': config,
                          'host': host, 'running': shown, 'waiting': waiting,
                          'remote': state.get('remote') or [],
                          'remote_gaps': gaps, 'environment_faults': faults, 'locks': state['locks'], 'records': records, 'cleanup': cleanup,
                          'failure_outputs': kept, 'background_failures': background,
                          'reclaims': state.get('reclaims') or []}, ensure_ascii=False,
                         indent=1 if sys.stdout.isatty() else None))
        return 0
    from .output import failure_text
    from .parser import env_error_text
    from .remote_legacy import GAP_HINT
    from .runner import describe_purpose, failed_first, rerun_only_text
    now = time.time()
    brake, pressure = host['brake'], host['pressure']
    waits = ', '.join(f'{name} wait {"?" if pressure[key] is None else fmt_num(pressure[key])}%'
                      for key, name in (('io', 'disk'), ('cpu', 'CPU')))
    cpu_text = ('CPU unreadable' if free is None else f"CPU {fmt_num(free)} of {host['cores']} cores idle, "
                f"{fmt_num(host['cpu_left_cores'])} left after unused reservations")
    mem_text = ('memory unreadable' if avail is None else f'memory {fmt_num(avail / GIB)} GiB available, '
                f"{fmt_num(host['mem_left_bytes'] / GIB)} GiB left after unused reservations "
                f'and the {fmt_num(config["mem_reserve_gb"])} GiB reserve')
    print(f"Host: {cpu_text}; {mem_text}; brake {'on' if brake['on'] else 'off'} ({waits}); "
          f'{floor} start regardless of load, at most {cap} run')
    for path in host['unreadable']['load'] + host['unreadable']['pressure']:
        print(f'  cannot read {path}' + (': the brake ignores it' if '/pressure/' in path
                                         else f': only {floor} start until it can be read'))
    print(f"Running ({len(running)}/{cap} host slots):")
    for h in running:
        note = ''
        if not gate_alive(h):
            left = ('its group still has processes' if h.get('cgroup')
                    else 'test session still alive')
            note = (f' (gate gone, {left}; reclaimed in {reclaim_due(h, config, now)} '
                    'if still there)')
        cores, mem = h['usage']['cpu_cores'], h['usage']['mem_bytes']
        usage = (f"cpu {'-' if cores is None else f'{cores:.1f} cores'}, "
                 f"mem {'-' if mem is None else fmt_bytes(mem)}")
        quiet = ('' if h['quiet_s'] is None else f"  last output {fmt_seconds(h['quiet_s'])} ago")
        print(f"  {h['agent']}  {fmt_seconds(now - h['since'])}{quiet}  {fmt_reservation(h)}  "
              f"{usage}  fp {(h.get('fingerprint') or '-')[:12]}  {h['cwd']}  "
              f"{h['command']}{note}")
    if not running:
        print('  none')
    remote = state.get('remote') or []
    if remote or config['hosts']:
        print(f"On other hosts ({len(remote)} running; hosts: "
              f"{', '.join(h['host'] for h in config['hosts']) or 'none usable'}):")
        for h in remote:
            print(f"  {h.get('host')}  {h.get('phase')}  {h['agent']}  "
                  f"{fmt_seconds(now - h['since'])}  fp {(h.get('fingerprint') or '-')[:12]}  "
                  f"{h['cwd']}  {h['command']}")
        if not remote:
            print('  none')
    if gaps:
        print(f'Gaps on other hosts ({len(gaps)}; that host gets no run of the directory until '
              f"its needs change or {fmt_num(config['remote_gap_hours'])}h pass; {GAP_HINT}):")
        for g in gaps:
            where = g['project'] + ('' if g['dir'] == '.' else f"/{g['dir']}")
            print(f"  {g['host']}  {where}  since {g['first']} "
                  f"(last {g['last']})  missing: {g['missing']}"
                  + (f"  its output: {g['output']}" if g.get('output') else ''))
    print('Waiting:')
    for h in sorted(waiting, key=lambda w: w['since']):
        if h.get('kind') == 'slot':
            why = f"host slot: {h.get('reason') or 'not checked yet'}  {fmt_reservation(h)}"
        else:
            why = 'same content running'
        print(f"  {h['agent']}  {fmt_seconds(now - h['since'])}  {why}  "
              f"fp {(h.get('fingerprint') or '-')[:12]}  {h['cwd']}  {h['command']}")
        for host, reason in (h.get('remote') or {}).items():
            print(f'    not on {host}: {reason}')
    if not waiting:
        print('  none')
    if faults:
        print(f'Environment faults ({len(faults)}):')
        for event in faults:
            print(f"  {event['time']}  {event['project']}  {event['host']}  "
                  f"{event['envversion'] or '-'}  {event['stage']}: {event['summary']}")
    print(f'Recent records ({len(records)}):')
    for r in records:
        if r.get('kind') == 'affected-summary':
            print_affected_summary(r)
            continue
        if r.get('reusable'):
            result = 'PASS'
        elif r.get('exit_code') == 0:
            result = 'PASS (not reusable: ' + (
                'content changed' if r.get('content_changed') else 'not in Git') + ')'
        else:
            result = f"FAIL exit {r.get('exit_code')}"
        if r.get('kind') == 'reuse':
            result = f"REUSED pass of {r.get('reused_time')}"
        elif r.get('kind') == 'affected':
            result = ('PASS' if r.get('exit_code') == 0 else f"FAIL exit {r.get('exit_code')}") \
                + ' (affected tests)'
        if r.get('exit_code') and isinstance(r.get('env_error'), dict):
            affected = ' (affected tests)' if r.get('kind') == 'affected' else ''
            result = (f"FAIL exit {r.get('exit_code')}{affected}: "
                      f"{env_error_text(r['env_error'])}" if r['env_error'].get('on_rerun')
                      else f"{env_error_text(r['env_error'])}, exit {r.get('exit_code')}, not a "
                      f'test failure{affected}')
        if r.get('environment_fault'):
            result = f'環境故障，已改本機跑：{result}'
        files = r.get('reused_failed_first') if r.get('kind') == 'reuse' else failed_first(r)
        if files:
            result += ' ' + rerun_only_text(files)
        if r.get('skipped'):
            result += f" ({r['skipped']} skipped)"
        if r.get('timed_out'):
            result += f" TIMED OUT after {fmt_seconds(r['timed_out'].get('limit_s') or 0)}"
            if r['timed_out'].get('reason'):
                result += f" ({r['timed_out']['reason']})"
        rerun = f"  rerun: {r['rerun_reason']}" if r.get('rerun_reason') else ''
        if r.get('selected_tests_total'):  # the list kept is cut, its count is not
            r = dict(r, selected_tests=range(r['selected_tests_total']))
        purpose = f"  purpose: {describe_purpose(r)}" if r.get('purpose') else ''
        print(f"  {r.get('time')}  {result}  fp {(record_fingerprint(r) or '-')[:12]}  "
              f"{r.get('agent')}  {r.get('duration_s')}s  {r.get('cwd')}  "
              f"{r.get('command')}{rerun}{purpose}")
        if (r.get('timed_out') or {}).get('unfinished_files'):
            where = r['timed_out'].get('dir')
            print(f"    not finished{' in ' + where if where else ''}: "
                  f"{', '.join(r['timed_out']['unfinished_files'])}")
        if isinstance(r.get('failure_output'), dict):
            print(f"    full output: {failure_text(r['failure_output'])}")
        retry = r.get('rerun')
        if isinstance(retry, dict) and retry.get('skipped'):
            print(f"    failed tests not rerun: {retry['skipped']}")
        elif isinstance(retry, dict):
            print(f"    failed tests rerun once (first run exit {retry.get('first_exit_code')}): "
                  f"exit {retry.get('exit_code')} in {retry.get('duration_s')}s")
            for run in retry.get('runs') or []:
                print(f"      {run.get('dir')}: exit {run.get('exit_code')} in "
                      f"{run.get('duration_s')}s  {run.get('command')}")
    print(f'Failed runs with a kept full output ({len(kept)}, newest last; a later pass does '
          'not remove them):')
    for entry in kept:
        print(f"  {entry['time']}  {entry['command']}  {failure_text(entry)}")
    flaky = [(r, f) for r in records for f in r.get('flaky') or []]
    print(f'Flaky tests in these records (failed first, passed on the rerun): {len(flaky)}')
    for r, f in flaky:
        print(f"  {r.get('time')}  {f.get('file')}: {', '.join(f.get('tests') or [])}")
    reclaim = (state.get('reclaims') or [None])[-1]
    if reclaim:
        print(f"Latest reclaim: {reclaim['time']} stopped {reclaim['process_count']} "
              f"process(es) left by {reclaim['agent']}  {reclaim['cwd']}  {reclaim['command']}")
        for process in reclaim['processes']:
            print(f"  {process['pid']} {process['command']}")
    print(f'Test cleanup ({len(cleanup)} suites):')
    for unit in cleanup:
        print(f"  {'DUE' if unit['due'] else 'not due'}: `{unit['command']}` in "
              f"{unit['project']}/{unit['rel_cwd']}")
        # The first two lines name the project and suite, already on the heading line.
        for line in cleanup_policy.cleanup_numbers(unit)[2:] + [f'- Due: {why}' for why in unit['due']]:
            print(f'    {line[2:]}')
    print(f'Background full-suite failures without a ticket ({len(background)}):')
    for a in background:
        print(f"  {a['time']}  exit {a['exit_code']}  {a['project']}/{a['rel_cwd']}  "
              f"{a['command']}  commit {a['commit'][:12]}  fp {a['fingerprint'][:12]}")
    return 0


def print_affected_summary(r):
    from .affected import failed_group
    from .output import failure_text
    from .parser import ENV_ERROR, env_error_only, env_missing, is_env_error
    from .runner import rerun_only_text
    notes = [why for why, on in (('nothing selected', r.get('nothing_selected')),
                                 ('interrupted', r.get('interrupted')),
                                 ('content changed', r.get('content_changed'))) if on]
    rerun_only = r.get('rerun_only') or []
    if rerun_only:
        notes.append(f'{len(rerun_only)} group(s) PASSED ONLY ON RERUN')
    groups = r.get('groups') or []
    for subset, label in (([g for g in groups if is_env_error(g)], f'not run: {ENV_ERROR}'),
                          ([g for g in groups if g.get('rerun_blocked')], f'failed, rerun hit an {ENV_ERROR}')):
        if subset:
            missing = env_missing(subset)
            detail = f" (missing program {', '.join(missing)})" if missing else ''
            notes.append(f'{len(subset)} group(s) {label}{detail}')
    verdict = 'PASS' if r.get('passed') else ENV_ERROR if env_error_only(r) else 'FAIL'
    print(f"  {r.get('time')}  {verdict} ({r.get('purpose')} summary"
          f"{': ' + ', '.join(notes) if notes else ''})  run {(r.get('run_id') or '-')[:12]}  "
          f"{r.get('agent')}  {r.get('repo')}  base {(r.get('base') or '-')[:12]}  "
          f"commit {(r.get('commit') or '-')[:12]}  tree {(r.get('tree') or '-')[:12]}  "
          f"{r.get('changed_files_total') or len(r.get('changed_files') or [])} changed file(s)")
    if r.get('groups_total'):
        print(f"    the first {len(groups)} of {r['groups_total']} groups:")
    for g in groups:
        if g.get('not_run'):
            outcome = f"not run ({g['not_run']})"
        elif g.get('interrupted'):
            outcome = 'interrupted'
        elif g.get('reused'):
            run = g['reused'].get('run_id')
            outcome = (f"REUSED pass of {g['reused'].get('time')} by {g['reused'].get('agent')}"
                       + (f" (run {run[:12]})" if run else ''))
        else:
            outcome = 'PASS' if g.get('exit_code') == 0 else f"FAIL exit {g.get('exit_code')}"
        if g.get('environment_fault'):
            outcome = f'環境故障，已改本機跑：{outcome}'
        if g.get('skipped'):
            outcome += f" ({g['skipped']} skipped)"
        if rerun := g.get('rerun_only'):
            outcome += f" {rerun_only_text(rerun['failed_first'])}  fp {(rerun['fingerprint'] or '-')[:12]}"
        if g.get('rerun_blocked'):
            outcome += f": {g['rerun_blocked']}"
        print(f"    {g.get('kind')} in {g.get('dir')}: {outcome}  {g.get('command')}")
        if failed_group(g):  # summaries written before #980 have neither field
            if g.get('record_id'):
                print(f"      record: {g['record_id']}")
            if g.get('failure_output'):
                print(f"      full output: {failure_text(g['failure_output'])}")


def reclaim_due(holder, config, now):
    left = config['reclaim_grace_seconds'] - (now - holder.get('leftover_since', now))
    return fmt_seconds(max(0.0, left))


def fmt_reservation(holder):
    reservation = holder['reservation']
    return (f"reserves {fmt_num(reservation['cpu_cores'])} cores, "
            f"{fmt_num(reservation['mem_bytes'] / GIB)} GiB ({reservation['source']})")
