"""Harvest two smaller sets from local transcripts. Read-only on sources; prints only counts.

- briefs: lat-dispatch refusals of a brief input or task card, and whether the next dispatch
  call in the same session went through (the agent filled the gap itself).
- tools: host-guard blocks of a shell command, the guard's class (it names the right tool),
  and whether the agent's next command was blocked again (it picked the wrong tool twice).

    uv run --no-project python harvest_other.py OUT_DIR [--home DIR]
"""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import subprocess

from harvest import SHELL_TOOLS, command_of, session_of, stamp, text_of

DISPATCH = re.compile(r'lat-dispatch(?:\.py)?\S*\s+(brief|card|done|start)\b')
REFUSAL = re.compile(r'lat-dispatch: (.+)')
GUARD_CLASSES = (
    # (class, the tool the guard points to, pattern of its message); first match wins
    ('container-env', 'an ignore file that keeps env files out of the image',
     r'container build could put'),
    ('heavy-command', 'the project runner with its resource limits', r'runs a heavy command'),
    ('hcom-listen-discard', 'hcom listen without discarding output', r'`hcom listen` throws'),
    ('affected-map', 'the affected-test runner', r'has an affected-test map'),
    ('suite-gate', 'suite-gate', r'full test suite outside the suite gate'),
    ('gh-close', 'the close check', r'gh issue close'),
    ('hcom-launch-flags', 'hcom launch with the required flags', r'launch is missing'),
    ('hcom-broadcast', 'hcom send @name', r'without a recipient broadcasts'),
    ('acceptance-unchecked', 'tick acceptance items first', r'unchecked acceptance items'),
    ('secret-read', 'load-env loader or pd run', r'secret file|holds keys|secrets? '),
    ('filesystem-scan', 'search a narrower path', r'scans the whole filesystem'),
    ('cpu-load', 'taskset -c to pin cores', r'generates CPU load'),
    ('tests-unbounded', 'systemd-run scope with MemoryMax and timeout', r'runs tests without a memory'),
    ('heredoc', "quoted heredoc or the Write tool", r'the heredoc <<\S+ is unquoted'),
    ('delete-empty', '${name:?} guard', r'ends in a substitution'),
    ('delete-protected', 'delete single files or ask the user', r'holds agent conversation'),
    ('skills-install', 'the install script', r'installs skills straight from'),
    ('kill-by-name', 'pgrep then kill <PID>', r'reaches every process that matches'),
    ('vm', 'the vm command', r'host VM|vm state|vm command|adb'),
)


def guard_class(text):
    for name, tool, pattern in GUARD_CLASSES:
        if re.search(pattern, text):
            return name, tool
    return 'other', None


def shell_steps(path):
    """Yield (time, command, output, is_error) for each shell call with its result, in order."""
    pending = {}
    with path.open('rb') as stream:
        for line in stream:
            if not any(k in line for k in (b'tool_use', b'tool_result', b'function_call')):
                continue
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if event.get('type') == 'response_item':
                items = [event.get('payload', {})]
            else:
                items = (event.get('message') or {}).get('content', [])
            for item in items if isinstance(items, list) else []:
                if not isinstance(item, dict):
                    continue
                kind = item.get('type')
                if kind in ('tool_use', 'function_call', 'custom_tool_call'):
                    if item.get('name') in SHELL_TOOLS:
                        pending[item.get('id') or item.get('call_id')] = command_of(item)
                elif kind in ('tool_result', 'function_call_output', 'custom_tool_call_output'):
                    cmd = pending.pop(item.get('tool_use_id') or item.get('call_id'), None)
                    if cmd is not None:
                        yield (stamp(event.get('timestamp')), cmd,
                               text_of(item.get('content', item.get('output', ''))),
                               bool(item.get('is_error')))


def files_with(home, needle):
    roots = [str(home / b) for b in ('.claude/projects', '.codex/sessions') if (home / b).exists()]
    if not roots:
        return []
    out = subprocess.run(['rg', '-l', '--no-messages', '-F', needle, '-g', '*.jsonl', *roots],
                         capture_output=True, text=True).stdout
    return sorted(Path(line) for line in out.splitlines())


def briefs(home):
    rows = []
    for path in files_with(home, 'lat-dispatch: '):
        steps = [s for s in shell_steps(path) if DISPATCH.search(s[1])]
        for i, (when, cmd, out, err) in enumerate(steps):
            refusal = REFUSAL.search(out)
            if not refusal or 'Traceback' in out:
                continue
            sub = DISPATCH.search(cmd)[1]
            later = [s for s in steps[i + 1:] if DISPATCH.search(s[1])[1] == sub]
            fixed = bool(later) and not REFUSAL.search(later[0][2])
            rows.append(dict(session=session_of(path), at=when and when.isoformat(), sub=sub,
                             reason=refusal[1][:600], next_ok=fixed if later else None))
    return rows


def tools(home):
    rows = []
    for path in files_with(home, 'Blocked: '):
        steps = list(shell_steps(path))
        for i, (when, cmd, out, err) in enumerate(steps):
            # A hook refusal starts the output; grep hits on source code do not.
            if 'Blocked: ' not in out[:300] or 'Blocked: (' in out or '{issue}' in out:
                continue
            message = out[out.index('Blocked: '):][:600]
            name, tool = guard_class(message)
            after = steps[i + 1] if i + 1 < len(steps) else None
            rows.append(dict(session=session_of(path), at=when and when.isoformat(),
                             guard=name, tool=tool, command=cmd[:4000], message=message[:200],
                             blocked_again=None if after is None else 'Blocked: ' in after[2]))
    return rows


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('out_dir', type=Path)
    parser.add_argument('--home', type=Path, default=Path.home())
    args = parser.parse_args()
    os.umask(0o077)
    for name, rows, key in (('briefs', briefs(args.home), 'next_ok'),
                            ('tools', tools(args.home), 'guard')):
        target = args.out_dir / f'{name}.jsonl'
        with target.open('w') as file:
            for row in rows:
                print(json.dumps(row, ensure_ascii=False), file=file)
        os.chmod(target, 0o600)
        print(name, len(rows), dict(Counter(str(r[key]) for r in rows)))


if __name__ == '__main__':
    main()
