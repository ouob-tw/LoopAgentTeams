"""Plan, dispatch or resume an HCOM agent."""
import argparse
import importlib.util
import json
import re
from pathlib import Path
import subprocess
import sys

from launch import launch
from routing import LEVELS, PERMISSION, REASONS, ROUTES, TABLE, check_reason, client, route

spec = importlib.util.spec_from_file_location('guard', Path(__file__).with_name('spawn-guard.py'))
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


def resume(target, name):
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]*', target):
        raise ValueError('Specify a stopped agent name or session ID')
    # Stopped events store the base name in instance. --agent FULL-TAG-NAME misses them.
    lookup = (f"(instance = '{target}' OR json_extract(data, '$.snapshot.tag') || '-' || "
              f"instance = '{target}' OR json_extract(data, '$.snapshot.session_id') = '{target}')")
    event = subprocess.check_output(['hcom', 'events', '--sql', lookup, '--type', 'life', '--action',
                                     'stopped', '--full', '--last', '1', '--name', name],
                                    text=True, timeout=30)
    snapshot = json.loads(event)['data']['snapshot']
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
    return subprocess.call(['hcom', 'r', target, '--go', '--name', name])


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
        p.add_argument('--skill-model', help='model requested by the calling skill')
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
    p = sub.add_parser('resume')
    p.add_argument('target')
    p.add_argument('--name', required=True)
    a = parser.parse_args()
    try:
        if a.action == 'resume':
            return resume(a.target, a.name)
        check_reason(a.task, a.complex_reason)
        steps = route(a.task, vendor=a.vendor, model=a.model, skill_model=a.skill_model,
                      effort=a.effort, cap=a.cap, qa=a.qa, unavailable=a.unavailable)
        if a.action == 'plan':
            print(json.dumps(steps))
            return 0
        brief = a.brief.resolve(strict=True)
        if not brief.is_file():
            parser.error('Pass a task file with --brief')
        skill = Path(__file__).resolve().parents[1]
        lat = skill.parent / 'lat/scripts'
        if (lat / 'lat_dispatch.py').is_file():
            sys.path.insert(0, str(lat))
            from lat_dispatch import before_spawn
            before_spawn(a.name)
        Path(str(brief) + '.route.json').write_text(json.dumps(steps) + '\n')
        model, level = steps[0]
        tool = client(model, a.vendor)
        flags = ['--effort', level] if tool != 'codex' else ['-c', f'model_reasoning_effort="{level}"']
        permission = [PERMISSION[tool]]
        if tool == 'antigravity' and not guard.agy_guarded():
            permission = []
            print(f'Launching agy with approvals on: {guard.AGY_UNGUARDED}', file=sys.stderr)
        args = ['--tag', a.tag, '--go', '--name', a.name, '--model', model, *flags,
                *permission, '--hcom-prompt', f'Your task from {a.name} is in {brief}. Read that file and follow it.']
        return launch(['hcom', '1', tool, *args], tool=tool, tag=a.tag, event_id=guard.latest_event_id,
                      start_watch=lambda after: guard.start_watch(guard.read_launch(tool, args), after))
    except (ValueError, OSError, KeyError, TypeError, subprocess.SubprocessError) as error:
        parser.error(f'Check the task or HCOM launch record: {error}')


if __name__ == '__main__':
    sys.exit(main())
