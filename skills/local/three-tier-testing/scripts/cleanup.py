"""Evaluate cleanup triggers without opening tickets. Pipe suite-gate.py status --json here."""
import json
import os
from datetime import date, datetime, timezone
from pathlib import Path
import sys

CLEANUP_DAYS = 30        # due when the last cleanup is more than this many days ago
CLEANUP_GROWTH = 1.3     # due when the median of later passes reaches baseline x this
CLEANUP_MIN_SAMPLES = 3  # later passes needed before the speed is judged
CLEANUP_RATIO_STEP = 0.2  # a comment again when the median ratio rose this much since the last


def today():
    """Today's date. SUITE_GATE_TEST_TODAY (YYYY-MM-DD) replaces it; for tests only."""
    fake = os.environ.get('SUITE_GATE_TEST_TODAY')
    return date.fromisoformat(fake) if fake else datetime.now(timezone.utc).date()


def secs(value):
    return f'{round(value, 2)}s'


def cleanup_median(unit):
    """Median of the latest later passes, or None until enough of them exist."""
    if not unit['baseline'] or unit['sample_count'] < CLEANUP_MIN_SAMPLES:
        return None
    samples = sorted(unit['samples'])  # the statistics module takes longer to load than all else here
    low, high = samples[(len(samples) - 1) // 2], samples[len(samples) // 2]
    return high if len(samples) % 2 else (low + high) / 2


def cleanup_triggers(unit):
    """[(kind, reason)] why this unit is due for a cleanup; empty when it is not."""
    reasons = []
    days = (today() - date.fromisoformat(unit['last_cleanup'])).days
    if days > CLEANUP_DAYS:
        reasons.append(('days', f"{days} days since the last cleanup ({unit['last_cleanup']}), "
                                f'more than {CLEANUP_DAYS}'))
    median = cleanup_median(unit)
    if median is not None and median >= unit['baseline'] * CLEANUP_GROWTH:
        reasons.append(('speed', f"median {secs(median)} of the latest {len(unit['samples'])} "
                                 f"passes is {median / unit['baseline']:.0%} of the baseline "
                                 f"{secs(unit['baseline'])}, at least {CLEANUP_GROWTH:.0%}"))
    return reasons


def cleanup_due(unit):
    """The reasons this unit is due for a cleanup; empty when it is not."""
    return [reason for _, reason in cleanup_triggers(unit)]


def comment_snapshot(unit):
    """What a comment on a cleanup ticket says about this unit: the trigger kinds, the
    median as a share of the baseline (None before it is judged), the flaky tests listed."""
    median = cleanup_median(unit)
    return {'kinds': sorted(kind for kind, _ in cleanup_triggers(unit)),
            'ratio': median / unit['baseline'] if median is not None else None,
            'flaky': sorted((unit.get('flaky') or {}))}


def comment_needed(unit, number):
    """Whether this unit has something new for the open cleanup ticket `number`: it never
    commented there, a trigger kind is new, the median ratio rose CLEANUP_RATIO_STEP or more
    since the last comment, or a flaky test was not listed then."""
    last = (unit.get('commented') or {}).get(str(number))
    if last is None:
        return True
    now = comment_snapshot(unit)
    rose = (now['ratio'] is not None and last['ratio'] is not None
            and now['ratio'] - last['ratio'] >= CLEANUP_RATIO_STEP - 1e-9)
    return bool(set(now['kinds']) - set(last['kinds']) or rose
                or set(now['flaky']) - set(last['flaky']))


def cleanup_numbers(unit):
    """The unit's cleanup state as Markdown list lines."""
    median = cleanup_median(unit)
    if unit['baseline'] is None:
        speed = 'no baseline yet (set by the next passing run)'
    elif median is None:
        speed = (f"{unit['sample_count']} pass(es) after the baseline; "
                 f'{CLEANUP_MIN_SAMPLES} needed before the speed is judged')
    else:
        speed = (f"{secs(median)}, median of the latest {len(unit['samples'])} passes "
                 f"({median / unit['baseline']:.0%} of the baseline)")
    return [f"- Project: {unit['project']}",
            f"- Suite: `{unit['command']}` in `{unit['rel_cwd']}`",
            f"- Last cleanup: {unit['last_cleanup']} (window since {unit['window_start']})",
            "- Baseline: " + (f"{secs(unit['baseline'])} ({unit['baseline_source']})"
                               if unit['baseline'] is not None else 'none yet'),
            f'- Current: {speed}']


def cleanup_leads(unit):
    """Markdown lines with the slowest test files and the window's flaky tests."""
    slowest = unit.get('slowest')
    if slowest:
        lines = [f"Slowest test files (the pass of {slowest['time']}):",
                 *(f'- `{path}` {secs(seconds)}' for path, seconds in slowest['files'])]
    else:
        lines = ['Slowest test files: no pass in this window recorded per-file times '
                 '(bun test lists them unless run by an AI agent; pytest only with '
                 '`--durations=0`; unittest never).']
    flaky = sorted((unit.get('flaky') or {}).values(), key=lambda f: (-f['count'], f['file']))
    lines.append('')
    if flaky:
        lines += ['Flaky tests in this window (failed first, passed on the rerun):',
                  *(f"- `{f['file']}`: {f['test']} ({f['count']} time(s), last {f['last']})"
                    for f in flaky)]
    else:
        lines.append('Flaky tests in this window: none.')
    return lines


def cleanup_ticket(unit, reasons):
    """(title, body, comment) for a cleanup ticket of this unit's project."""
    numbers = [f'- Due ({today().isoformat()}): ' + '; '.join(reasons), *cleanup_numbers(unit),
               '', *cleanup_leads(unit)]
    title = f"Test cleanup: {Path(unit['project']).name}"
    body = '\n'.join([
        'The suite gate found this project due for a test cleanup.', '', *numbers, '',
        'Steps:',
        '1. Reproduce the slow files and flaky tests above separately and fix their causes.',
        '2. Keep coverage when combining fixtures or dropping redundant cases.',
        '3. Verify the changed suite with `suite-gate.py run --reason "cleanup verification" -- <command>`.',
        '4. When closing this ticket, run `suite-gate.py cleanup-done --command "<command>"` '
        'in the project to start a new window.'])
    comment = '\n'.join(['Updated numbers from the suite gate:', '', *numbers])
    return title, body, comment


if __name__ == '__main__':
    for unit in json.load(sys.stdin)['cleanup']:
        for reason in cleanup_due(unit):
            print(f"{unit['project']}/{unit['rel_cwd']} {unit['command']}: {reason}")
