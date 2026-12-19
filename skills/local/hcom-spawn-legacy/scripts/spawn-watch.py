#!/usr/bin/env python3
"""Background check started by spawn-guard.py for one `hcom N claude|codex|agy` launch.

Finds the launch batch, subscribes the spawner to each new agent's approval-blocked status,
renames each new agent's Herdr tab to <spawner>-<agent>, compares model, effort and
permission on the agent's screen with the launch command, tells the spawner about any
mismatch or anything it could not confirm, and removes the subscriptions once the agents
stop. Until then it also types Continue once when a Codex agent stops on model capacity
and tells the spawner once when one stops on another API error or its usage limit (see
capacity_step). When the launch fails (hcom's launch_failed event, or the agent never shows
up in `hcom list`), it closes the Herdr pane hcom opened for the agent once nothing runs in it
and says so in its notice (see failed_launch).
"""
import argparse
import contextlib
import fcntl
import importlib.util
import json
import os
import re
import subprocess
import sys
import termios
import threading
import time
from pathlib import Path

_spec = importlib.util.spec_from_file_location(
    'spawn_guard', Path(__file__).resolve().parent / 'spawn-guard.py')
guard = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(guard)

NAME = re.compile(r'^[A-Za-z0-9_-]+$')
SENDER = 'hcom-spawn'
BATCH_WAIT = 90        # seconds to wait for the launch to show up in hcom events
ARGS_WAIT = 10         # seconds to wait for a new agent's command line to be readable
SCREEN_WINDOW = 20     # seconds of screen reading before the session log fills the gaps
LIST_RETRY = 5         # seconds between `hcom list` lookups of a session log path not known yet
DEADLINE = 180         # seconds after the launch to give up on confirming
POLL = 0.3
STOP_POLL = 5
LABEL_WAIT = 180       # seconds to keep looking up new agents' panes for tab labels
LABEL_POLL = 1
EXPECTED_PERMISSION = {'claude': 'bypass permissions on', 'codex': 'YOLO',
                       'antigravity': 'auto-approving all tool permissions'}
# agy shows no permission state on its screen; it writes these lines to its own log as it starts.
AGY_APPROVED = '--dangerously-skip-permissions: ' + EXPECTED_PERMISSION['antigravity']
AGY_STARTED = 'Starting CLI program'
EFFORTS = 'none|minimal|low|medium|high|xhigh|max'
CLAUDE_BANNER = re.compile(r'\b([A-Z][a-z]+ \d+(?:\.\d+)?) with (\w+) effort')
# Claude's status bar, e.g. `  Opus 5.5 M · ~/work`: only the model name is read, and only for
# known model families, so a conversation line like `  Step 2 A · ...` is never taken for a
# model; other models come from the session log. The effort initial (L, M, H, X...) is too
# short to tell levels apart and is ignored.
CLAUDE_STATUS = re.compile(r'^\s*((?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)?) [A-Z] · ')
CLAUDE_EFFORT = re.compile(rf'\b({EFFORTS}) · /effort')
CLAUDE_MODES = re.compile(r'(bypass permissions on|auto mode on|accept edits on|plan mode on)')
CODEX_STATUS = re.compile(rf'^\s*([^\s:│•]+(?: [^\s:│•]+){{0,1}}?) ({EFFORTS}) · ')
CODEX_BANNER = re.compile(rf'model:\s+(\S+)\s+({EFFORTS})\b')
CODEX_PERMISSION = re.compile(r'permissions:\s+(.+?)\s*(?:│|$)')
CAPACITY_POLL = 5          # seconds between capacity checks of the watched Codex agents
CAPACITY_NOTICE = 5 * 60   # seconds after Continue before telling the spawner
CAPACITY_CONTINUE = 'Continue'
CAPACITY_ERROR = re.compile(r'^■\s+Selected model is at capacity\b', re.IGNORECASE)
API_ERROR = re.compile(r'^■\s+\{"type":\s*"error"')
USAGE_LIMIT = re.compile(r"^■\s+You['’]ve hit your usage limit\b", re.IGNORECASE)
ERROR_CHARS = 1000         # longest error text quoted to the spawner
STOP_NOTICE = {
    'api': ('hcom-spawn: {full} (codex) stopped on an API error: {error} It was not retried. '
            'Look at it with `hcom term {full}` and report the error; for an upstream stop '
            'follow "Codex 額度與 CPA 恢復" in references/troubleshooting.md.'),
    'usage': ('hcom-spawn: {full} (codex) stopped on its usage limit: {error} It was not '
              'retried. Look at it with `hcom term {full}`; follow "Codex 額度與 CPA 恢復" '
              'in the hcom-spawn skill\'s references/troubleshooting.md.'),
}
TRANSCRIPT_TAIL_BYTES = 256 * 1024
UNREADABLE_ARGS = 'its command line could not be read'
PATTERN_GRACE = 5      # seconds a watch with a --tag pattern leaves a batch to exact-tag watches
SHELLS = {'bash', 'sh', 'dash', 'zsh', 'fish', 'ksh', 'tcsh', 'csh'}
LOGIN_FLAGS = {'-l', '-i', '--login'}
PROMPT_WAITS = {'do_select', 'do_sys_poll'}  # kernel waits of a shell's line editor at its prompt
VARIABLE = re.compile(r'\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?!$-]|\{[^}]*\})')

clock, sleep = time.monotonic, time.sleep
PROC = Path('/proc')
episodes = {}            # agent base name -> current capacity episode
stop_errors = {}         # agent base name -> error texts already told to the spawner
last_capacity_check = [None]
recorded = {}            # agent full name -> launch_context seen in `hcom list` during this watch


def hcom(*args, timeout=30):
    """Run hcom; return (exit code, stdout). Identity comes from the explicit flags only."""
    env = {k: v for k, v in os.environ.items()
           if k not in ('HCOM_INSTANCE_NAME', 'HCOM_PROCESS_ID')}
    try:
        done = subprocess.run(['hcom', *args], capture_output=True, text=True,
                              timeout=timeout, env=env)
    except (OSError, subprocess.SubprocessError) as error:
        return 1, str(error)
    return done.returncode, done.stdout


def herdr(*args):
    """Run herdr; return (exit code, output)."""
    try:
        done = subprocess.run(['herdr', *args], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError) as error:
        return 1, str(error)
    return done.returncode, done.stdout if done.returncode == 0 else done.stdout + done.stderr


def log(text):
    """Write to watch.log (spawn-guard points this process's stderr there)."""
    print(f'hcom-spawn watch: {text}', file=sys.stderr, flush=True)


def events(*filters):
    _, out = hcom('events', '--last', '50', *filters)
    found = []
    for line in out.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict) and 'id' in event:
            found.append(event)
    return found


def state_dir():
    base = Path(os.environ.get('XDG_STATE_HOME', Path.home() / '.local/state'))
    path = base / 'hcom-spawn'
    (path / 'subs').mkdir(parents=True, exist_ok=True)
    (path / 'claims').mkdir(parents=True, exist_ok=True)
    (path / 'capacity').mkdir(parents=True, exist_ok=True)
    return path


def claim(batch_id):
    try:
        os.close(os.open(state_dir() / 'claims' / batch_id, os.O_CREAT | os.O_EXCL))
        return True
    except FileExistsError:
        return False


def process_ids():
    """hcom process id of each running agent, by base name.

    An agent that joined with `hcom start` lists no process id and is left out.
    """
    _, out = hcom('list', '--json')
    try:
        return {agent['base_name']: process_id for agent in json.loads(out)
                if (process_id := (agent.get('launch_context') or {}).get('process_id'))}
    except (ValueError, KeyError, TypeError, AttributeError):
        return {}


def launched_with(tool, process_id):
    """(model, effort) on the command line of the agent process hcom started, or None.

    hcom puts HCOM_PROCESS_ID in the agent's environment, so the agent's own process
    tells which launch it came from.
    """
    for _, argv in agent_processes(process_id):
        names = [word.rsplit('/', 1)[-1] for word in argv]
        command = 'agy' if tool == 'antigravity' else tool  # the program's name
        if command in names:
            launch = guard.read_launch(tool, argv[names.index(command) + 1:])
            if launch and (launch['model'] or tool == 'antigravity'):
                return launch['model'], launch['effort'].lower()
    return None


def agent_processes(process_id):
    """(/proc folder, argv) of each process with this hcom process id in its environment."""
    if not process_id:
        return
    marker = f'HCOM_PROCESS_ID={process_id}'.encode()
    for proc in PROC.glob('[0-9]*'):
        try:
            if marker not in (proc / 'environ').read_bytes().split(b'\0'):
                continue
            argv = (proc / 'cmdline').read_bytes().decode(errors='replace').split('\0')
        except OSError:
            continue
        yield proc, argv


def read_agy_log(process_id, seen):
    """Record agy's permission state from the log its process writes to (its stdout)."""
    for proc, argv in agent_processes(process_id):
        if argv[0].rsplit('/', 1)[-1] != 'agy':
            continue
        try:
            path = (proc / 'fd' / '1').resolve(strict=True)
            text = path.read_text(errors='replace') if path.is_file() else ''
        except OSError:
            continue
        if AGY_APPROVED in text:
            seen.setdefault('permission', (EXPECTED_PERMISSION['antigravity'], 'agy log'))
        elif AGY_STARTED in text:
            seen.setdefault('permission', ('approvals still on', 'agy log'))


def tag_pattern(tag):
    """Regex for a --tag the guard read unexpanded, or None when the shell expands nothing in
    it. $var, ${var}, $(cmd), $((expr)) and `cmd` each match any text."""
    parts, index, expanded = [], 0, False
    while index < len(tag):
        if match := VARIABLE.match(tag, index):
            end = match.end()
        elif tag.startswith('$(', index):
            end, depth = index + 2, 1
            while end < len(tag) and depth:
                depth += {'(': 1, ')': -1}.get(tag[end], 0)
                end += 1
        elif tag[index] == '`':
            end = tag.find('`', index + 1) + 1 or len(tag)
        else:
            parts.append(re.escape(tag[index]))
            index += 1
            continue
        parts.append('.*')
        index, expanded = end, True
    return ''.join(parts) if expanded else None


def tag_matches(tag, actual):
    """True when a batch's tag fits the --tag the guard read (see tag_pattern). No tag
    matches every batch."""
    pattern = tag_pattern(tag)
    if pattern is None:
        return not tag or actual == tag
    return bool(re.fullmatch(pattern, actual))


def full_name(data, name):
    return f"{data['tag']}-{name}" if data.get('tag') else name


def tab_label(spawner, name):
    """Herdr tab label for an agent: last segment of its spawner's name, then its own."""
    return f"{spawner.rsplit('-', 1)[-1]}-{name}"


def label_tabs(spawner, agents):
    """Rename each agent's Herdr tab to tab_label; return the agents (base name -> full
    name) whose pane is not known yet. Failures only go to watch.log.

    The pane is the agent's launch_context.pane_id in `hcom list`, found by full name since
    base names can repeat under other tags; agents launched in another terminal
    (terminal_preset_effective other than herdr) are skipped.
    """
    _, listing = hcom('list', '--json')
    try:
        contexts = {agent['name']: agent.get('launch_context') or {}
                    for agent in json.loads(listing)}
    except (ValueError, KeyError, TypeError, AttributeError):
        contexts = {}
    waiting = {}
    for name, full in agents.items():
        context, label = contexts.get(full, {}), tab_label(spawner, name)
        if context.get('pane_id') or context.get('terminal_preset_effective'):
            recorded[full] = context
        preset, pane = context.get('terminal_preset_effective'), context.get('pane_id')
        if preset and preset != 'herdr':
            log(f'tab {label} not set: launched in {preset}, not herdr')
            continue
        if not pane:
            waiting[name] = full
            continue
        code, out = herdr('pane', 'get', pane)
        try:
            tab = json.loads(out)['result']['pane']['tab_id'] if code == 0 else None
        except (ValueError, KeyError, TypeError):
            tab = None
        if not tab:
            log(f'tab {label} not set: herdr pane get {pane}: {out.strip()[:200]}')
            continue
        code, out = herdr('tab', 'rename', tab, label)
        if code:
            log(f'tab {label} not set: herdr tab rename {tab}: {out.strip()[:200]}')
    return waiting


def start_labels(spawner, agents):
    """Retry label_tabs on its own thread until every pane is known or LABEL_WAIT
    seconds pass, so slow herdr calls never hold up the launch check."""
    def run():
        pending, end = agents, time.monotonic() + LABEL_WAIT
        while pending := label_tabs(spawner, pending):
            if time.monotonic() >= end:
                log(f"tabs not set: no herdr pane in hcom list for {', '.join(pending.values())}")
                return
            time.sleep(LABEL_POLL)

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return thread


def watch_blocked(event, watched):
    """Subscribe the batch's spawner to its agents' approval prompts, once per batch and
    as soon as any watcher sees it, whether or not the batch is attributed yet."""
    data = event['data']
    if not claim(f"{data.get('batch_id') or event['id']}.blocked"):
        return
    spawner = data.get('by')
    if not spawner or not NAME.match(spawner):
        return
    for name in data['instances']:
        if NAME.match(name):
            full = full_name(data, name)
            watched[name] = (subscribe(name, spawner, event['id']), event['id'], full, spawner,
                             data.get('tool'))
            if data.get('tool') == 'codex':
                mark_covered(full)
            if (not stopped_since(name, event['id'])
                    and events('--type', 'status', '--status', 'blocked', '--agent', name,
                               '--sql', f"id > {event['id']}")):
                notify(spawner, f'{full_name(data, name)} is waiting for approval (blocked); '
                                f'look at it with `hcom term {full_name(data, name)}`.')


def find_batch(spawner, tool, tag, after_id, model, effort, watched):
    """The batch this command launched, why it could not be attributed (None if it was), and
    the model and effort its agent was started with (None when unreadable).

    Every candidate seen also gets its approval-prompt subscription (watch_blocked).

    Candidates are batches by this spawner with this tool (and tag, when given) after
    after_id that no other watcher has taken. One whose agent was started with this model
    and effort is ours. One whose agent's command line stays unreadable for ARGS_WAIT
    seconds, or that no watcher has taken by the end of BATCH_WAIT, is taken unattributed:
    its approval prompts and permission are still checked, but its model and effort are
    not compared with this command's (main compares them with the readable started ones
    when this command's model or effort is a shell variable).
    Before the last pass, a watch whose tag has shell expansions (tag_pattern) leaves each
    batch PATTERN_GRACE seconds to an exact-tag watch of another command first.

    hcom records the spawner by base name, so `--name <tag>-<base>` matches `by: <base>`.
    """
    start, first_seen, seen_at, last = clock(), {}, {}, False
    pattern = tag_pattern(tag) is not None
    while not last:
        last = clock() - start >= BATCH_WAIT
        batches = sorted((event for event in events(
                              '--type', 'life', '--action', 'batch_launched',
                              '--sql', f"id > {after_id} AND (life_by = '{spawner}' "
                                       f"OR '{spawner}' LIKE '%-' || life_by)")
                          if event.get('data', {}).get('tool') == tool
                          and event['data'].get('instances')
                          and tag_matches(tag, event['data'].get('tag') or '')),
                         key=lambda event: event['id'])
        processes = process_ids() if batches else {}
        for event in batches:
            watch_blocked(event, watched)
            batch_id = str(event['data'].get('batch_id') or event['id'])
            if (state_dir() / 'claims' / batch_id).exists():
                continue
            args = launched_with(tool, processes.get(event['data']['instances'][0], ''))
            if args == (model, effort.lower()):
                why = None
            elif args is None and clock() - first_seen.setdefault(batch_id, clock()) >= ARGS_WAIT:
                why = UNREADABLE_ARGS
            elif last and args is not None:
                why = f'it was started with model {args[0]}, effort {args[1]}'
            else:
                continue
            # an exact-tag watch of a separate command may own it: give that one time first
            if (pattern and not last
                    and clock() - seen_at.setdefault(batch_id, clock()) < PATTERN_GRACE):
                continue
            if claim(batch_id):
                return event, why, args
        check_capacity(watched)
        if not last:
            sleep(POLL)
    return None, None, None


def stopped_since(name, after_id):
    return bool(events('--type', 'life', '--action', 'stopped', '--agent', name,
                       '--sql', f'id > {after_id}'))


def subscribe(name, spawner, launch_id):
    code, out = hcom('events', 'sub', '--blocked', name, '--for', spawner)
    match = re.search(r'\b(sub-[0-9a-f]+)\b', out)
    if code or not match:
        return None
    sub = match.group(1)
    record = {'sub': sub, 'agent': name, 'spawner': spawner, 'launch_id': launch_id}
    (state_dir() / 'subs' / f'{sub}.json').write_text(json.dumps(record))
    return sub


def unsubscribe(sub):
    """Remove the subscription; keep its record for the next sweep if hcom still has it."""
    code, _ = hcom('events', 'unsub', sub)
    if code:
        code, listed = hcom('events', 'sub', 'list')
        if code or re.search(rf'^{re.escape(sub)}\s', listed, re.M):
            return
    (state_dir() / 'subs' / f'{sub}.json').unlink(missing_ok=True)


def sweep():
    """Remove subscriptions left by a watcher that died before its agents stopped, and
    batch claims older than a day."""
    for path in (state_dir() / 'claims').iterdir():
        try:
            if path.stat().st_mtime < time.time() - 86400:
                path.unlink()
        except OSError:
            continue
    for path in (state_dir() / 'subs').glob('*.json'):
        try:
            record = json.loads(path.read_text())
            agent, launch_id, sub = record['agent'], int(record['launch_id']), record['sub']
        except FileNotFoundError:  # another watcher removed it meanwhile
            continue
        except (OSError, ValueError, KeyError, TypeError):
            path.unlink(missing_ok=True)
            continue
        if NAME.match(str(agent)) and stopped_since(agent, launch_id):
            unsubscribe(sub)


def norm_model(text):
    text = re.sub(r'\[.*?\]', '', text.lower().strip())
    return re.sub(r'[\s._]+', '-', re.sub(r'^claude-', '', text))


def read_screen(tool, lines, seen):
    """Record model, effort and permission shown on one screen; first value seen wins."""
    def note(item, value):
        seen.setdefault(item, (value, 'screen'))

    for line in lines:
        if tool == 'claude':
            if match := CLAUDE_BANNER.search(line):
                note('model', match.group(1))
                note('effort', match.group(2))
            if match := CLAUDE_STATUS.search(line):
                note('model', match.group(1))
            if match := CLAUDE_EFFORT.search(line):
                note('effort', match.group(1))
            if match := CLAUDE_MODES.search(line):
                note('permission', match.group(1))
        elif tool == 'codex':
            if match := CODEX_STATUS.search(line) or CODEX_BANNER.search(line):
                note('model', match.group(1))
                note('effort', match.group(2))
            if match := CODEX_PERMISSION.search(line):
                note('permission', match.group(1))


def read_session_log(tool, path, seen):
    """Fill items the screen did not show from the agent's session log."""
    found = {}
    try:
        with open(path) as log:
            for line in log:
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if tool == 'claude':
                    if entry.get('type') == 'permission-mode' and entry.get('permissionMode'):
                        found['permission'] = entry['permissionMode']
                    if entry.get('type') == 'assistant':
                        found['model'] = entry.get('message', {}).get('model') or found.get('model')
                        found['effort'] = entry.get('effort') or found.get('effort')
                elif entry.get('type') == 'turn_context':
                    payload = entry.get('payload', {})
                    approval = payload.get('approval_policy')
                    sandbox = (payload.get('sandbox_policy') or {}).get('type')
                    found['model'] = payload.get('model')
                    found['effort'] = payload.get('effort')
                    found['permission'] = ('YOLO' if (approval, sandbox) == ('never', 'danger-full-access')
                                           else f'approval {approval}, sandbox {sandbox}')
    except OSError:
        return
    for item, value in found.items():
        if value:
            seen.setdefault(item, (value, 'session log'))


def matches(tool, item, expected, actual):
    if item == 'model':
        return norm_model(actual) == norm_model(expected)
    if item == 'effort':
        return actual.lower() == expected.lower()
    if tool == 'claude':
        return actual in ('bypass permissions on', 'bypassPermissions')
    if tool == 'antigravity':
        return actual == expected
    return 'YOLO' in actual


def report(tool, full, expected, seen, reason, unattributed=None):
    """Message text for the spawner, or None when there is nothing to tell.

    Unattributed agents expect no model or effort (listed as seen, a finding when the
    command line was readable), or, for a command with a shell variable in them, the ones
    they were started with. Being unattributed alone is no finding, so without problems it
    only goes to watch.log. An item missing from expected is not checked at all.
    """
    unknown, problems, differs = [], [], False
    for item in expected:
        if expected[item] is None:
            value, source = seen.get(item, ('nothing', 'screen'))
            unknown.append(f'{item}: launch command unknown, {source} shows {value}')
        elif item not in seen:
            problems.append(f'{item}: expected {expected[item]}, could not confirm ({reason})')
        elif not matches(tool, item, expected[item], seen[item][0]):
            value, source = seen[item]
            problems.append(f'{item}: expected {expected[item]}, {source} shows {value}')
            differs = True
    if unattributed and not problems and (unattributed == UNREADABLE_ARGS or not unknown):
        log(f'{full} ({tool}): {unattributed}.' + (f" {'; '.join(unknown)}" if unknown else ''))
        return None
    problems = unknown + problems
    if not problems:
        return None
    if unattributed:
        return (f'hcom-spawn launch check: could not tell which launch command started {full} '
                f'({tool}): {unattributed}. ' + '; '.join(problems)
                + f'. Look at it with `hcom term {full}`; it was not stopped.')
    verdict = ('does not match its launch command' if differs
               else 'could not be checked against its launch command')
    return (f'hcom-spawn launch check: {full} ({tool}) {verdict}. '
            + '; '.join(problems)
            + f'. Look at it with `hcom term {full}`; it was not stopped.')


def release_stopped(watched):
    """Unsubscribe watched agents that stopped since their launch."""
    for name, (sub, launch_id, full, *_) in list(watched.items()):
        if stopped_since(name, launch_id):
            if sub:
                unsubscribe(sub)
            release(name, full)
            del watched[name]


def release(name, full):
    """Stop covering an agent's capacity and stop errors: lat-watch takes capacity over again."""
    episodes.pop(name, None)
    stop_errors.pop(name, None)
    (state_dir() / 'capacity' / f'{full}.json').unlink(missing_ok=True)
    (state_dir() / 'capacity' / f'{full}.continued.json').unlink(missing_ok=True)


@contextlib.contextmanager
def capacity_lock():
    """Lock shared with lat-watch, which checks coverage and types Continue while holding it."""
    fd = os.open(state_dir() / 'capacity', os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def process_start(pid):
    """Start time of a process (field 22 of /proc/<pid>/stat), or None."""
    try:
        stat = (PROC / str(pid) / 'stat').read_text()
        return int(stat.rsplit(')', 1)[1].split()[19])
    except (OSError, ValueError, IndexError):
        return None


def mark_covered(full):
    """Record that this process handles the agent's capacity, so lat-watch skips it.

    lat-watch trusts the record while the process with this pid and start time runs.
    """
    pid = os.getpid()
    record = {'agent': full, 'pid': pid, 'start': process_start(pid)}
    with capacity_lock():
        (state_dir() / 'capacity' / f'{full}.json').write_text(json.dumps(record))


def lat_continue(full, transcript):
    """(clock() time, transcript size) of a Continue lat-watch typed into this transcript
    before this watcher covered the agent, or None. lat-watch writes
    <agent>.continued.json while holding capacity_lock, so it exists by the time
    mark_covered returns; a record for another transcript is left over from an earlier
    agent with the same name."""
    path = state_dir() / 'capacity' / f'{full}.continued.json'
    try:
        record = json.loads(path.read_text())
        at, size = float(record['at']), record.get('size')
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None
    path.unlink(missing_ok=True)
    if record.get('transcript') not in (None, transcript):
        return None
    return clock() - max(0.0, time.time() - at), size if isinstance(size, int) else None


def check_capacity(watched):
    """Run capacity_step for the watched Codex agents at most every CAPACITY_POLL seconds."""
    if last_capacity_check[0] is not None and clock() - last_capacity_check[0] < CAPACITY_POLL:
        return
    last_capacity_check[0] = clock()
    for name, (_, launch_id, full, spawner, tool) in list(watched.items()):
        if tool == 'codex' and not stopped_since(name, launch_id):
            capacity_step(name, full, spawner)


def capacity_on_screen(lines, input_text=''):
    """True when the last error on a Codex screen is the model-capacity error."""
    for index in range(len(lines) - 1, -1, -1):
        if CAPACITY_ERROR.search(lines[index]):
            return capacity_is_current(lines, index, input_text)
    return False


def stop_error_on_screen(lines, input_text=''):
    """(kind, text) of the last `■` error on a Codex screen that is an API error
    (`■ {"type":"error",...}`) or the usage limit, when it is still current
    (capacity_is_current), else None. Rows the error wrapped onto are joined until an API
    error's JSON is complete, a blank row or the next prompt, reply or error."""
    for index in range(len(lines) - 1, -1, -1):
        kind = ('api' if API_ERROR.search(lines[index])
                else 'usage' if USAGE_LIMIT.search(lines[index]) else None)
        if kind:
            if not capacity_is_current(lines, index, input_text):
                return None
            text = lines[index].strip()
            for line in lines[index + 1:]:
                try:
                    json.loads(text[1:])
                    break
                except ValueError:
                    pass
                if not line.strip() or line.lstrip().startswith(('› ', '• ', '■ ', 'Working (')):
                    break
                text += ' ' + line.strip()
            return kind, text[:ERROR_CHARS]
    return None


def capacity_is_current(lines, index, input_text=''):
    """Same rule as lat-watch: any later reply, error, work or submitted prompt replaces it.

    The last prompt row showing the unsent input_text is the input box, not a new prompt.
    """
    prompts = [i for i in range(index + 1, len(lines)) if lines[i].startswith('› ')]
    typed = (input_text or '').strip().split('\n')[0].strip()
    for i, line in enumerate(lines[index + 1:], index + 1):
        stripped = line.strip()
        if stripped.startswith('Working (') or line.startswith(('• ', '■ ')):
            return False
        if line.startswith('› ') and stripped != '› Ask Codex to do anything':
            shown = stripped[2:].strip()
            if not (typed and shown and i == prompts[-1]
                    and (typed.startswith(shown) or shown.startswith(typed))):
                return False
    return True


def transcript_records(transcript, offset, size):
    """Complete records of the transcript between offset and size (at most the last
    TRANSCRIPT_TAIL_BYTES); unreadable is none."""
    if not transcript or size <= offset:
        return []
    start = max(offset, size - TRANSCRIPT_TAIL_BYTES)
    try:
        with Path(transcript).open('rb') as stream:
            stream.seek(start)
            lines = stream.read(size - start).split(b'\n')
    except OSError:
        return []
    # The last piece is empty or a record still being written; a cut first line is partial.
    lines = lines[1:-1] if start > offset else lines[:-1]
    records = []
    for raw in lines:
        try:
            record = json.loads(raw)
        except (ValueError, RecursionError):
            continue
        if isinstance(record, dict) and isinstance(record.get('payload'), dict):
            records.append(record)
    return records


def is_output(record):
    """A complete Codex reply or tool record (same rule as lat-watch)."""
    payload = record['payload']
    if record.get('type') == 'response_item':
        return (payload.get('role') == 'assistant'
                or payload.get('type') not in ('message', 'reasoning'))
    item = payload.get('item')
    return record.get('type') == 'event_msg' and (
        payload.get('type') == 'agent_message'
        or (payload.get('type') == 'item_completed' and isinstance(item, dict)
            and item.get('type') == 'AgentMessage'))


def output_since(transcript, offset, size):
    """True only for a complete Codex reply or tool record after offset; unknown is False."""
    return any(is_output(record) for record in transcript_records(transcript, offset, size))


def capacity_step(name, full, spawner):
    """Handle one check of a Codex agent that may be stopped on model capacity, an API error
    or its usage limit.

    An episode starts when the last error on the screen is the capacity error. With an
    empty input box Continue + Enter is typed once; with text in it the spawner is told at
    once instead. Still on capacity CAPACITY_NOTICE seconds after Continue, the spawner is
    told once. Only a complete agent reply or tool call in the transcript after the episode
    began ends it. A Continue lat-watch typed before this watcher covered the agent starts
    the episode instead of a new one. When the last error is another API error
    (`■ {"type":"error",...}`) or the usage limit (`■ You've hit your usage limit...`) the
    spawner is told once per distinct error text, with nothing typed. Inactive agents are
    left alone; failed sends are retried next check.
    """
    code, out = hcom('list', full, '--json')
    try:
        info = json.loads(out) if code == 0 else None
    except ValueError:
        info = None
    if not isinstance(info, dict) or info.get('status') == 'inactive':
        return
    transcript = info.get('transcript_path') or ''
    try:
        size = Path(transcript).stat().st_size if transcript else 0
    except OSError:
        size = 0
    episode = episodes.get(name)
    if episode and output_since(transcript, episode['offset'], size):
        del episodes[name]
        episode = None
    if episode is None and (handed := lat_continue(full, transcript)) is not None:
        # lat-watch typed Continue for this episode; the 5 minutes count from then, and
        # output written since then already ended it.
        at, offset = handed
        offset = size if offset is None else offset
        if not output_since(transcript, offset, size):
            episode = episodes[name] = {'offset': offset, 'at': at, 'continued': True}
    code, out = hcom('term', full, '--json', timeout=10)
    try:
        screen = json.loads(out) if code == 0 else None
    except ValueError:
        screen = None
    if not isinstance(screen, dict):
        return
    lines = [str(line) for line in screen.get('lines') or []]
    if not capacity_on_screen(lines, screen.get('input_text')):
        found = stop_error_on_screen(lines, screen.get('input_text'))
        kind, error = found or (None, '')
        # Rows rewrap at another width; compare without whitespace so it is still one error.
        key = re.sub(r'\s+', '', error)
        if found and key not in stop_errors.get(name, set()) and notify(
                spawner, STOP_NOTICE[kind].format(full=full, error=error)) == 0:
            stop_errors.setdefault(name, set()).add(key)
        return
    where = f'{full} (codex) stopped on "Selected model is at capacity".'
    if episode is None:
        if screen.get('prompt_empty') is not True or screen.get('input_text'):
            if notify(spawner, f'hcom-spawn: {where} Continue was not typed because its input '
                               f'box has text. Look at it with `hcom term {full}`; switch '
                               'model or hand the work to another agent.') == 0:
                episodes[name] = {'offset': size, 'at': clock(), 'continued': False}
            return
        code, out = hcom('term', 'inject', full, CAPACITY_CONTINUE, '--enter')
        if code:
            log(f'Continue not typed into {full}: {out.strip()[:200]}')
            return
        episodes[name] = {'offset': size, 'at': clock(), 'continued': True}
    elif (episode['continued'] and not episode.get('notified')
          and clock() - episode['at'] >= CAPACITY_NOTICE):
        if notify(spawner, f'hcom-spawn: {where} Continue was sent '
                           f"{int((clock() - episode['at']) // 60)} minutes ago with no "
                           f'reaction. Switch model or hand the work to another agent '
                           f'(`hcom term {full}`).') == 0:
            episode['notified'] = True


def check(tool, agents, expected, watched, launch_id, start, unattributed=None, batch=None):
    """Read screens (then session logs) until every item is known or time runs out.

    The session log fills what the screen did not show once the screen has been readable for
    SCREEN_WINDOW (ready or busy alike), and for every agent in the last SCREEN_WINDOW before
    the deadline. The reason given for unconfirmed items is the latest state: "could not be
    read" only while no screen read has succeeded.
    Agents that stop meanwhile get no report, unless hcom recorded their launch as failed;
    a failed launch, or an agent that never got ready and is not in a readable `hcom list`
    at the end, gets failed_launch's notice instead of the check result.
    """
    seen = {name: {} for name in agents}
    reasons = {name: 'agent did not become ready' for name in agents}
    ready_at, readable_at, logs, looked_up = {}, {}, {}, {}
    pending, stopped = set(agents), set()
    while pending and clock() - start < DEADLINE:
        release_stopped(watched)
        check_capacity(watched)
        stopped |= {name for name in pending if stopped_since(name, launch_id)}
        pending -= stopped
        for name in sorted(pending):
            full = agents[name]
            code, out = hcom('term', full, '--json', timeout=10)
            try:
                screen = json.loads(out) if code == 0 else None
            except ValueError:
                screen = None
            if screen:
                read_screen(tool, [str(line) for line in screen.get('lines', [])], seen[name])
                readable_at.setdefault(name, clock())
                reasons[name] = 'not shown on the screen or in the session log'
                if screen.get('ready'):
                    ready_at.setdefault(name, clock())
            elif name not in readable_at:
                reasons[name] = 'screen could not be read: ' + (out.strip() or 'no output')[:120]
            if ((name in readable_at and clock() - readable_at[name] > SCREEN_WINDOW)
                    or clock() - start > DEADLINE - SCREEN_WINDOW):
                if not logs.get(name) and clock() - looked_up.get(name, -LIST_RETRY) >= LIST_RETRY:
                    looked_up[name] = clock()
                    _, listed = hcom('list', full, '--json')
                    try:
                        logs[name] = json.loads(listed).get('transcript_path') or ''
                    except (ValueError, AttributeError):
                        logs[name] = ''
                if logs.get(name):
                    read_session_log(tool, logs[name], seen[name])
            if tool == 'antigravity' and 'permission' not in seen[name]:
                read_agy_log(process_ids().get(name, ''), seen[name])
            if all(item in seen[name] for item in expected):
                pending.discard(name)
        sleep(POLL)
    stopped |= {name for name in agents if stopped_since(name, launch_id)}
    rows = listing() if set(agents) - set(ready_at) - stopped else None
    reports = {}
    for name, full in agents.items():
        if name in stopped:
            why = launch_failure(name, launch_id)
        elif name not in ready_at and rows is not None and full not in rows:
            why = f'it did not show up in hcom list within {DEADLINE}s'
        else:
            why = None
        if why:
            reports[name] = failed_launch(tool, name, full, why, batch or {})
        elif name not in stopped:
            reports[name] = report(tool, full, expected, seen[name],
                                   f'{reasons[name]} within {DEADLINE}s', unattributed)
    return reports


def listing():
    """`hcom list --json` rows by full name, or None when hcom cannot be read."""
    _, out = hcom('list', '--json')
    try:
        return {row['name']: row for row in json.loads(out)}
    except (ValueError, KeyError, TypeError):
        return None


def launch_failure(name, launch_id):
    """Why hcom says the agent's launch failed (its launch_failed event after the launch),
    or None. hcom's row_finalized duplicate is used only when nothing else is there."""
    found = events('--type', 'life', '--action', 'launch_failed', '--agent', name,
                   '--sql', f'id > {launch_id}')
    found = [event for event in found if isinstance(event.get('data'), dict)]
    for event in sorted(found, key=lambda event: event['data'].get('reason') == 'row_finalized'):
        data = event['data']
        detail = ' / '.join(line.strip() for line in str(data.get('detail') or '').splitlines()
                            if line.strip())
        return (detail or str(data.get('reason') or 'launch failed'))[:300]
    return None


def environ(proc):
    return dict(item.split('=', 1) for item in
                (proc / 'environ').read_bytes().decode(errors='replace').split('\0')
                if '=' in item)


def hcom_dir():
    return Path(os.environ.get('HCOM_DIR') or Path.home() / '.hcom')


def exported(script, name):
    """Value a launch script exports for name, or None."""
    match = re.search(rf"export {name}=(?:'([^']*)'|([^;\s]*))", script)
    return None if match is None else match.group(1) or match.group(2)


def launch_pane(name, tool, batch):
    """Herdr pane hcom opened for this agent's launch, or None, from hcom's launch records.

    hcom writes a runner script `<HCOM_DIR>/.tmp/launch/<tool>_<name>_*.sh` that exports the
    launch's HCOM_LAUNCH_BATCH_ID and HCOM_PROCESS_ID and keeps it after the agent exits,
    and `<HCOM_DIR>/.tmp/terminal_ids/<process id>` holding the pane until the agent binds.
    The script with this batch id gives the process id, whose file gives the pane.
    """
    batch_id = (batch.get('data') or {}).get('batch_id')
    if not batch_id:
        return None
    panes = set()
    for path in (hcom_dir() / '.tmp' / 'launch').glob(f'{tool}_{name}_*.sh'):
        try:
            script = path.read_text(errors='replace')
        except OSError:
            continue
        process_id = exported(script, 'HCOM_PROCESS_ID')
        if (exported(script, 'HCOM_LAUNCH_BATCH_ID') != batch_id
                or exported(script, 'HCOM_INSTANCE_NAME') != name
                or not process_id or not NAME.match(process_id)):
            continue
        try:
            pane = (hcom_dir() / '.tmp' / 'terminal_ids' / process_id).read_text().strip()
        except OSError:
            continue
        if pane:
            panes.add(pane)
    return panes.pop() if len(panes) == 1 else None


def line_mode(pid):
    """True when the terminal on the process's stdin is in line mode (ICANON), False when
    not, None when it cannot be read. Reading the settings changes nothing."""
    try:
        fd = os.open(PROC / str(pid) / 'fd' / '0', os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        return bool(termios.tcgetattr(fd)[3] & termios.ICANON)
    except termios.error:
        return None
    finally:
        os.close(fd)


def idle_shell(pid):
    """Why the process is not a shell waiting idle at its prompt, or None when it is.

    It must be a bare login or interactive shell (no script, no -c) with no child
    processes, asleep in its line editor's select or poll (PROMPT_WAITS in
    /proc/<pid>/wchan) with its terminal out of line mode, as the line editor sets it while
    it waits for a key. A `read` builtin or a sourced script waiting for input (`read -t`
    also waits in select) leaves the terminal in line mode and counts as busy."""
    proc = PROC / str(pid)
    try:
        argv = (proc / 'cmdline').read_bytes().decode(errors='replace').rstrip('\0').split('\0')
        state = (proc / 'stat').read_text().rsplit(')', 1)[1].split()[0]
        wait = (proc / 'wchan').read_text().strip()
        children = ''.join(path.read_text() for path in (proc / 'task').glob('*/children'))
    except (OSError, IndexError):
        return f'process {pid} could not be read'
    if (argv[0].rsplit('/', 1)[-1].lstrip('-') not in SHELLS
            or not set(argv[1:]) <= LOGIN_FLAGS):
        command = ' '.join(argv)[:80]
        return f'`{command}` runs in it'
    if state != 'S' or children.split() or wait not in PROMPT_WAITS:
        return f'its shell (process {pid}) is busy'
    if line_mode(pid) is not False:
        return f'its shell (process {pid}) is not waiting at its prompt'
    return None


def leftover_of(pid):
    """(name, tool) of the agent whose hcom launch left this shell, or None.

    hcom runs the agent from a launch script in the pane with HCOM_INSTANCE_NAME and
    HCOM_TOOL set; when the agent exits the script unsets the launch ids (HCOM_PROCESS_ID
    among them) and execs `bash -l`, which keeps the name and tool."""
    try:
        env = environ(PROC / str(pid))
    except OSError:
        return None
    if not env.get('HCOM_INSTANCE_NAME') or 'HCOM_PROCESS_ID' in env:
        return None
    return env['HCOM_INSTANCE_NAME'], env.get('HCOM_TOOL', '')


def idle_leftover(pid, name, tool):
    """Why the process is not this agent's idle leftover launch shell (leftover_of, then
    idle_shell), or None when it is."""
    if leftover_of(pid) != (name, tool):
        return f'process {pid} is not the shell hcom left for this agent'
    return idle_shell(pid)


def guarded_close(pane, accept, owner=None):
    """Close a Herdr pane only if it is still empty; return (outcome, reason).

    outcome is 'closed', 'gone' (Herdr no longer has it), 'kept' (reason says why) or
    'stuck' (closed, but Herdr still shows it). The slow reads come first: what runs in the
    pane (`herdr pane process-info`), then `hcom list`, where no agent other than owner may
    have the pane recorded (the tie close-agent.py uses). Then, with nothing awaited before
    `herdr pane close`, the one foreground process must pass accept(pid), which returns why
    not or None.
    """
    code, out = herdr('pane', 'process-info', '--pane', pane)
    try:
        processes = json.loads(out)['result']['process_info']['foreground_processes']
        pids = [int(process['pid']) for process in processes]
    except (ValueError, KeyError, TypeError, AttributeError):
        if 'pane_not_found' in out:
            return 'gone', None
        return 'kept', f'herdr pane process-info failed: {out.strip()[:200]}'
    rows = listing()
    if rows is None:
        return 'kept', 'hcom list could not be read'
    sharers = sorted(other for other, row in rows.items() if other != owner
                     and (row.get('launch_context') or {}).get('pane_id') == pane)
    if sharers:
        return 'kept', f"it is {'also ' if owner else ''}recorded for {', '.join(sharers)}"
    if len(pids) != 1:
        return 'kept', f'{len(pids)} foreground processes instead of one idle shell'
    if busy := accept(pids[0]):
        return 'kept', busy
    code, out = herdr('pane', 'close', pane)
    if code:
        return 'kept', f'herdr pane close failed: {out.strip()[:200]}'
    code, out = herdr('pane', 'get', pane)
    if code == 0 or 'pane_not_found' not in out:
        return 'stuck', None
    return 'closed', None


def close_pane(full, name, tool, pane):
    """Close a failed agent's Herdr pane (guarded_close, accepting only this agent's idle
    leftover shell, so a launch that still runs, the spawner's own pane or anything typed
    into the shell is left alone); return the sentence for the notice."""
    outcome, reason = guarded_close(pane, lambda pid: idle_leftover(pid, name, tool), full)
    return {'closed': f'Its Herdr pane {pane} was closed.',
            'gone': f'Its Herdr pane {pane} is already gone.',
            'stuck': f'herdr pane close {pane} was run but Herdr still shows the pane.',
            'kept': f'Its Herdr pane {pane} was not closed: {reason}.'}[outcome]


def failed_launch(tool, name, full, why, batch):
    """Close the Herdr pane of an agent whose launch failed; return the notice for the
    spawner.

    The pane is the one hcom recorded for the agent in `hcom list` during this watch, else
    the one in hcom's launch records (launch_pane), since an agent that dies at once often
    leaves `hcom list` before it is read. Panes in other terminals are left alone.
    """
    rows = listing()
    context = recorded.get(full) or ((rows or {}).get(full) or {}).get('launch_context') or {}
    preset = context.get('terminal_preset_effective')
    head = f'hcom-spawn launch check: {full} ({tool}) failed to start: {why}. '
    if preset and preset != 'herdr':
        return head + f'It was launched in {preset}, not herdr, so no pane was closed.'
    pane = context.get('pane_id') or launch_pane(name, tool, batch)
    if not pane:
        return head + ('No Herdr pane was found for it in hcom list or in hcom\'s launch '
                       'records, so no pane was closed.')
    outcome = close_pane(full, name, tool, pane)
    log(f'{full}: launch failed ({why}); {outcome}')
    return head + outcome


def notify(spawner, text):
    return hcom('send', f'@{spawner}', '--intent', 'inform', '--from', SENDER, '--', text)[0]


def hand_on(args):
    """Start the next watch of a launch loop; it looks for the batch after this one."""
    try:
        subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), '--spawner', args.spawner,
             '--tool', args.tool, '--model', args.model, '--effort', args.effort,
             '--after-id', str(args.after_id)] + (['--tag', args.tag] if args.tag else [])
            + (['--approvals-on'] if args.approvals_on else [])
            + ['--repeat', '--found', str(args.found + 1)],
            stdin=subprocess.DEVNULL, start_new_session=True)
    except OSError as error:
        log(f'launch loop: next watch not started, later launches go unchecked: {error}')


def not_found(args):
    tag = f' with tag {args.tag}' if args.tag else ''
    if args.found:
        log(f"launch loop: {args.found} launch{'es' if args.found > 1 else ''} found; no "
            f'further {args.tool} launch by {args.spawner}{tag} within {BATCH_WAIT}s; a later '
            f'one goes unchecked')
    else:
        log(f'no {args.tool} launch by {args.spawner}{tag} after event {args.after_id} '
            f'within {BATCH_WAIT}s: tab not renamed, model and permission not checked')


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--spawner', required=True)
    parser.add_argument('--tool', required=True, choices=sorted(EXPECTED_PERMISSION))
    parser.add_argument('--model', required=True)
    parser.add_argument('--effort', required=True)
    parser.add_argument('--after-id', required=True, type=int)
    parser.add_argument('--tag', default='')
    parser.add_argument('--repeat', action='store_true',
                        help='the launch runs in a loop: hand on to a watch for the next batch')
    parser.add_argument('--found', type=int, default=0,
                        help='batches earlier watches of the same loop already took')
    parser.add_argument('--approvals-on', action='store_true',
                        help='launched without its permission flag: do not check the permission')
    args = parser.parse_args(argv)
    if not NAME.match(args.spawner):
        return 1
    sweep()
    watched = {}
    batch, unattributed, started = find_batch(args.spawner, args.tool, args.tag, args.after_id,
                                              args.model, args.effort, watched)
    if not batch:
        not_found(args)
    else:
        if args.repeat:
            hand_on(args)
        start = clock()
        data, launch_id = batch['data'], batch['id']
        spawner = data.get('by') or args.spawner
        agents = {name: full_name(data, name) for name in data['instances'] if NAME.match(name)}
        labels = start_labels(spawner, agents)
        model, effort = args.model, args.effort
        if unattributed:
            # a shell variable in the command's model or effort is checked against what the
            # agent was started with; otherwise an unattributed agent has nothing to expect
            model_varies, effort_varies = (tag_pattern(value) is not None
                                           for value in (model, effort))
            if started and (model_varies or effort_varies):
                model = started[0] if model_varies else model
                effort = started[1] if effort_varies else effort
            else:
                model, effort = None, None
        expected = {'model': model, 'effort': effort,
                    'permission': EXPECTED_PERMISSION[args.tool]}
        if args.tool == 'antigravity':
            # agy shows its model only by display name, so only its permission is checked
            del expected['model'], expected['effort']
        if args.approvals_on:
            del expected['permission']
        for text in check(args.tool, agents, expected, watched, launch_id, start,
                          unattributed, batch).values():
            if text:
                notify(spawner, text)
    try:
        while watched:
            sleep(STOP_POLL)
            release_stopped(watched)
            check_capacity(watched)
    finally:
        for name, (_, _, full, *_) in watched.items():
            release(name, full)
    if batch:
        labels.join()
    return 0

if __name__ == '__main__':
    sys.exit(main())
