"""Plan, dispatch or resume an HCOM agent."""
import argparse
import importlib.util
import json
import re
import shlex
from pathlib import Path
import subprocess
import sys

from codex_use import codex_use
from hcom_events import event_rows
from launch import launch, resume as resume_placed
from routing import LEVELS, PERMISSION, REASONS, ROUTES, TABLE, check_reason, client, route, settings

spec = importlib.util.spec_from_file_location('guard', Path(__file__).with_name('spawn-guard.py'))
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


QUOTA_FLOOR = 10  # percent left, checked for Codex launches only; launches at 4% and under 10% stopped mid-task (retro #258)


def quota_left(tool):
    """(percent left, accounts under the floor, accounts counted) as the board last read it, each
    account by its tightest window. The account in use decides when lat-quota marks one; otherwise
    the best account that is not disabled, since a proxy moves on from an exhausted one. None when
    lat-quota is missing, stale or unreadable: never a refusal."""
    try:
        result = subprocess.run(['lat-quota', '--json'], capture_output=True, text=True, timeout=10)
        data = json.loads(result.stdout)
        accounts = data[tool]['accounts']
        usable = [a for a in accounts if not a.get('unreadable') and a.get('windows')
                  and a.get('state') != 'disabled']
        left = [min(w['remainingPercent'] for w in a['windows'])
                for a in [a for a in usable if a.get('current')] or usable]
        if data.get('stale') or not left:
            return None
        return max(left), sum(x < QUOTA_FLOOR for x in left), len(left)
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        return None


def quota_way_out(args, brief, left):
    """How to do the same work on Claude. A LAT row names its model and client, so it is dispatched
    again; elsewhere the same spawn command runs without the Codex model and effort, which the Claude
    route may not have."""
    row = re.fullmatch(r'row-\d+-.*\.brief\.md', brief.name) and re.search(
        r'^(.+ ledger) start (\d+) --ledger (.+) --by "\$HCOM_INSTANCE_NAME"', brief.read_text(), re.M)
    if row:
        cli, number, ledger = row.groups()
        return (f'Claude has {left:g}% left: cancel this row with `{cli} cancel {number} --ledger {ledger} '
                f'--by {shlex.quote(args.name)} --reason "Codex is out of quota"`, then run the same lat.py '
                'dispatch command again with --vendor claude and without --model, --skill-model or --effort. ')
    command = ['uv', 'run', '--no-project', 'python', str(Path(__file__).resolve()), 'spawn', args.task,
               '--vendor', 'claude', '--cap', args.cap, '--name', args.name, '--tag', args.tag,
               '--brief', str(brief)]
    for key in ('qa', 'complex_reason'):
        if value := getattr(args, key):
            command += ['--' + key.replace('_', '-'), value]
    if args.unavailable:
        command.append('--unavailable')
    return f'Claude has {left:g}% left: run `{shlex.join(command)}`. '


def check_recorded(args, brief, model):
    """A LAT row records its model at dispatch; a switch changed since must not launch another client
    under that record."""
    if args.vendor or args.model or args.skill_model or not re.fullmatch(r'row-\d+-.*\.brief\.md', brief.name):
        return
    recorded = re.search(r'^- model: (\S+)$', brief.read_text(), re.M)
    if recorded and client(recorded[1]) != client(model):
        raise ValueError(f'This row records {recorded[1]}, but the Codex switch now gives {model}. Cancel the '
                         'row and run the same lat.py dispatch command again')


def recorded_route(a, brief):
    """The route dispatch wrote beside the brief: what the row records, whatever the settings say now.
    Only Codex switched off since then stops it."""
    again = 'Cancel the row and run the same lat.py dispatch command again'
    try:
        steps = [(model, level) for model, level in json.loads(Path(f'{brief}.route.json').read_text())]
        model, level = steps[0]
        tool = client(model, a.vendor)
        if level not in LEVELS:
            raise ValueError
    except (OSError, ValueError, TypeError, IndexError):
        raise ValueError(f'Cannot read the route recorded in {brief}.route.json. {again}') from None
    if (a.model or model) != model or (a.effort or level) != level or LEVELS.index(level) > LEVELS.index(a.cap):
        raise ValueError(f'This row records {model} {level}, not what --model, --effort or --cap ask for. {again} '
                         'with them')
    if tool == 'codex' and not codex_use()['advisor' if is_advisor(a.task) else 'worker']:
        raise ValueError(f'This row records {model}, but Codex has been turned off since. {again}')
    return steps


def is_advisor(task):
    return task.startswith('advisor-') or task == 'analyst'


def model_note(model):
    """The note for this model, with a leading space, or nothing: a launch never fails over it."""
    try:
        notes = json.loads(Path(__file__).with_name('model-notes.json').read_text())
        return ' ' + notes[model.split('[')[0]]
    except (OSError, ValueError, KeyError, TypeError):
        return ''


def switched_route(a):
    """The route under the board's two Codex switches (ouob-tw/LoopAgentTeams-work#1073). With worker
    agents off, a task that did not name Codex takes its Claude route; anything that still asks for
    Codex is refused."""
    advisor = is_advisor(a.task)
    on = codex_use()['advisor' if advisor else 'worker']
    vendor = a.vendor
    if not (on or advisor or vendor or a.model or a.skill_model):
        vendor = 'claude'
    steps = route(a.task, vendor=vendor, model=a.model, skill_model=a.skill_model, effort=a.effort,
                  cap=a.cap, qa=a.qa, unavailable=a.unavailable)
    if not on and any(client(model, vendor) == 'codex' for model, _ in steps):
        raise ValueError(f'Codex is turned off for {"advisors" if advisor else "worker agents"} (board 額度 tab, '
                         f'Codex 帳號設定, {"參謀" if advisor else "工作 Agent"}). To use Claude, run the same command '
                         'with --vendor claude and without --model, --skill-model, --effort or --unavailable')
    return steps


def resume(target, name):
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]*', target):
        raise ValueError('Specify a stopped agent name or session ID')
    # Stopped events store the base name in instance. --agent FULL-TAG-NAME misses them.
    lookup = (f"(instance = '{target}' OR json_extract(data, '$.snapshot.tag') || '-' || "
              f"instance = '{target}' OR json_extract(data, '$.snapshot.session_id') = '{target}')")
    event = subprocess.check_output(['hcom', 'events', '--sql', lookup, '--type', 'life', '--action',
                                     'stopped', '--full', '--last', '1', '--name', name],
                                    text=True, timeout=30)
    event = next(event_rows(event), None)
    if event is None:
        raise ValueError('No stopped HCOM event found')
    snapshot = event['data']['snapshot']
    snapshot.setdefault('name', event.get('instance'))
    tool, flags = snapshot['tool'], snapshot['launch_args']
    if isinstance(flags, str):
        flags = json.loads(flags)
    if tool not in PERMISSION or not isinstance(flags, list) or not all(isinstance(x, str) for x in flags):
        raise ValueError('No usable launch arguments in the stopped snapshot')
    saved = guard.read_launch(tool, flags)
    if tool == 'antigravity':
        if not saved:
            raise ValueError('Cannot read the saved launch arguments')
        if saved['permission'] and not guard.agy_guarded():
            raise ValueError('hcom would replay --dangerously-skip-permissions. ' + guard.AGY_UNGUARDED)
    elif not saved or not saved['model']:
        raise ValueError('Cannot verify the original model. Inspect the stopped session.')
    # hcom r already replays launch_args. Duplicating options breaks Codex.
    return resume_placed(['hcom', 'r', target, '--go', '--name', name], snapshot)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='action', required=True)
    for action in ('plan', 'spawn'):
        p = sub.add_parser(action)
        p.add_argument('task', choices=ROUTES)
        p.add_argument('--vendor', choices=PERMISSION,
                       type=lambda name: guard.CLIENTS.get(name, name),
                       help='antigravity (agy) also needs --model')
        p.add_argument('--model', help='explicit user selection, including verified off-table IDs')
        p.add_argument('--skill-model', help='model requested by the calling skill: an alias such as opus')
        p.add_argument('--effort', choices=LEVELS)
        p.add_argument('--cap', choices=LEVELS, default='xhigh')
        p.add_argument('--qa', choices=TABLE['qa_sol'])
        p.add_argument('--unavailable', action='store_true', help='analyst fallback only')
        p.add_argument('--complex-reason', choices=REASONS,
                       help='required for backend-complex: modules = 3+ modules, interface = data or '
                            'interface change, unknown-cause = cause unknown after one attempt')
    p.add_argument('--name', required=True)
    p.add_argument('--tag', required=True)
    p.add_argument('--brief', required=True, type=Path)
    p.add_argument('--recorded', action='store_true',
                   help='launch the route lat.py dispatch saved beside the brief, not the one the settings give now')
    p.add_argument('--low-quota-ok', action='store_true',
                   help='launch Codex although it is nearly out of quota')
    p = sub.add_parser('resume')
    p.add_argument('target')
    p.add_argument('--name', required=True)
    a = parser.parse_args()
    try:
        if a.action == 'resume':
            return resume(a.target, a.name)
        check_reason(a.task, a.complex_reason)
        recorded = a.action == 'spawn' and a.recorded
        if not recorded:
            steps = switched_route(a)
            for notice in settings().notices:
                print(notice, file=sys.stderr)
        if a.action == 'plan':
            print(json.dumps(steps))
            return 0
        brief = a.brief.resolve(strict=True)
        if not brief.is_file() or not brief.stat().st_size:
            parser.error(f'{brief} is empty or not a file; write the task there before launching')
        skill = Path(__file__).resolve().parents[1]
        lat = skill.parent / 'lat/scripts'
        if (lat / 'lat_dispatch.py').is_file():
            sys.path.insert(0, str(lat))
            from lat_dispatch import before_spawn
            before_spawn(a.name)
        if recorded:
            steps = recorded_route(a, brief)
        else:
            check_recorded(a, brief, steps[0][0])
            Path(str(brief) + '.route.json').write_text(json.dumps(steps) + '\n')
        model, level = steps[0]
        tool = client(model, a.vendor)
        quota = quota_left(tool) if tool == 'codex' and not a.low_quota_ok else None
        if quota and quota[0] < QUOTA_FLOOR:
            there = quota_left('claude')
            switch = quota_way_out(a, brief, there[0]) if there and there[0] >= QUOTA_FLOOR else ''
            raise ValueError(f'{tool} has {quota[0]:g}% of its quota left (lat-quota), too little to finish '
                             f'a task. {switch}{"Or run" if switch else "Run"} the same command with '
                             '--low-quota-ok for a short task')
        if quota and quota[1]:
            print(f'Warning: {quota[1]} of {quota[2]} {tool} accounts are under {QUOTA_FLOOR}% (lat-quota); '
                  'this launch counts on the provider moving to another account.', file=sys.stderr)
        flags = ['--effort', level] if tool != 'codex' else ['-c', f'model_reasoning_effort="{level}"']
        permission = [PERMISSION[tool]]
        if tool == 'antigravity' and not guard.agy_guarded():
            permission = []
            print(f'Launching agy with approvals on: {guard.AGY_UNGUARDED}', file=sys.stderr)
        args = ['--tag', a.tag, '--go', '--name', a.name, '--model', model, *flags,
                *permission, '--hcom-prompt',
                f'Your task from {a.name} is in {brief}. Read that file and follow it.{model_note(model)}']
        return launch(['hcom', '1', tool, *args], tool=tool, tag=a.tag, event_id=guard.latest_event_id,
                      start_watch=lambda after: guard.start_watch(guard.read_launch(tool, args), after))
    except (ValueError, OSError, KeyError, TypeError, subprocess.SubprocessError) as error:
        parser.error(f'Check the task or HCOM launch record: {error}')


if __name__ == '__main__':
    sys.exit(main())
