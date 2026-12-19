"""LAT 2 controller. Session actions: activate, deactivate, hook, install."""
from contextlib import contextmanager, redirect_stdout
import io
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile
import time

# agy (Antigravity CLI) reaches the router through host-guard's agy-hook.py adapter (#945).
CLIENTS = {'codex': 'CODEX_THREAD_ID', 'claude': 'CLAUDE_CODE_SESSION_ID', 'agy': 'ANTIGRAVITY_CONVERSATION_ID'}
EVENTS = {'SessionStart': '^(compact|resume)$', 'Stop': None, 'UserPromptSubmit': None,
          'PreToolUse': 'Bash|Write|Edit|MultiEdit|NotebookEdit|apply_patch|Agent|Task', 'PostToolUse': 'Write|Edit|MultiEdit|apply_patch'}
LEGACY = Path.home() / '.agents/skills/lat-legacy/scripts/lat-session.py'


def serialize(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode()


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(serialize(value))
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, path)
    directory = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def session_path(client, sid):
    if not isinstance(sid, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', sid):
        raise ValueError(f'Provide a valid session ID via {CLIENTS[client]} or hook payload')
    root = os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state'
    return Path(root) / 'lat2/sessions' / f'{client}-{sid}.json'


def clear_start(path):
    """Activation or deactivation answers the hook's start instruction (#933)."""
    (path.parents[1] / 'autostart' / path.name).unlink(missing_ok=True)


def _bindings():
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'herdr-panel'))
    import bindings
    return bindings


def board_bind(client, sid, agent, workspace, hint=True):
    """Register the controller in the board's binding list; never fail the caller."""
    ids = [os.environ.get(name) for name in ('HERDR_WORKSPACE_ID', 'HERDR_TAB_ID', 'HERDR_PANE_ID')]
    if not all(ids):
        if hint:
            print('Not inside Herdr, so the board will not list this controller. Run lat_panel.py bind '
                  '--help inside Herdr to register it.', file=sys.stderr)
        return
    try:
        _bindings().bind_controller(agent, client, sid, workspace, *ids)
    except Exception as error:  # A damaged binding file must not undo an activation.
        print(f'Active, but board binding failed: {error!r}', file=sys.stderr)


def board_unbind(sid):
    """Drop a retired controller from the board list; never fail the caller."""
    try:
        _bindings().unbind_controller(sid)
    except Exception as error:
        print(f'Retired, but board unbinding failed: {error!r}', file=sys.stderr)


def session(args):
    if args.action == 'install':
        return install(args)
    if args.action == 'hook':
        return hook(args.client)
    sid = os.environ.get(CLIENTS[args.client])
    path = session_path(args.client, sid)
    import lat_ledger
    record = json.loads(path.read_text()) if path.exists() else {}
    import lat_duty
    if args.action == 'duty':
        if (record.get('status'), record.get('workspace'), record.get('session_id'), record.get('client')) != (
                'active', str(args.workspace.resolve()), sid, args.client):
            raise ValueError('Activate this workspace first')
        print(lat_duty.save(sid, *lat_duty.checked(args.text, args.expected)))
        return
    if args.action == 'activate':
        pair = getattr(args, 'duty_text', None), getattr(args, 'duty_expected', None)
        duty = lat_duty.checked(*pair) if pair != (None, None) else None
        workspace = args.workspace.resolve(strict=True)
        if record.get('status') != 'active':
            agent = os.environ.get('HCOM_INSTANCE_NAME', sid)
            if args.client == 'agy' and getattr(args, 'legacy', False):
                raise ValueError('Legacy LAT has no agy client; activate LAT 2 instead')
            if args.client != 'agy' and (getattr(args, 'legacy', False)
                                         or (path.parents[1] / 'legacy-only').exists()):
                from lat_rollback import activate_legacy
                activate_legacy(args.client, workspace, agent)
                return clear_start(path)
            number, ledger = lat_ledger.activate(workspace, sid, agent, args.integration_branch)
            write(path, dict(version=2, client=args.client, session_id=sid, status='active',
                             workspace=str(workspace), agent=agent, round=number, ledger=ledger,
                             started_at_utc=lat_ledger.now()))
            clear_start(path)
        elif record['workspace'] != str(workspace) or getattr(args, 'legacy', False):
            raise ValueError('Deactivate the current workspace first')
        else:
            agent = record['agent']
        board_bind(args.client, sid, agent, workspace)
        if duty:
            try:
                lat_duty.save(sid, *duty)
            except (OSError, ValueError) as error:
                print(f'Active, but duty write failed: {error}', file=sys.stderr)
                duty = None
        if not duty:
            print(f'Register board duty with session duty --client {args.client} --workspace '
                  f'{shlex.quote(str(workspace))} --text TEXT --expected RESULT', file=sys.stderr)
    elif record.get('status') == 'active':
        if args.force_unfinished and not (args.reason or '').strip():
            raise ValueError('Give --force-unfinished --reason TEXT')
        with delivery(record) as reason:
            if reason and not args.force_unfinished:
                raise ValueError(f'{reason}\nFinish the work or use --force-unfinished --reason TEXT')
            if ask := sys.modules.get('lat_ask'):
                ask.close_grant(Path(record['workspace']), sid, record['round'], args.reason or 'deactivate')
            write(path, dict(record, status='inactive', force_reason=args.reason, delivery_error=reason))
            clear_start(path)
            board_unbind(sid)
    print(path)


@contextmanager
def delivery(record):
    """Hold the lock from final verification through deactivation."""
    import lat_ledger
    import _journal
    path = Path(record['ledger'])
    try:
        doc = lat_ledger.read(Path(record['ledger']))
        if preauth := sys.modules.get('lat_preauth'):
            for line in preauth.delivery_check(record):
                print(line, file=sys.stderr)
        lat_ledger.warnings(doc)
    except (OSError, ValueError) as error:
        yield str(error)
        return
    with _journal.locked(path):
        reason = None
        try:
            doc = lat_ledger.verified(path)
            lat_ledger.check(doc)
            if handover := sys.modules.get('lat_handover'):
                reason = handover.retro_gate(record, doc)
        except (OSError, ValueError) as error:
            reason = str(error)
        yield reason


def recover(record):
    import fcntl
    import lat_watch
    here = Path(__file__).resolve()
    parts = [(here.parents[1] / 'SKILL.md').read_text()]
    try:
        result = subprocess.run([sys.executable, here.with_name('lat.py'), 'ledger', 'show',
                                 '--ledger', record['ledger']], text=True, capture_output=True, timeout=15)
        parts.extend(filter(None, [result.stdout, result.stderr]))
    except (OSError, subprocess.TimeoutExpired) as error:
        parts.append(f"Retry ledger show --ledger {record['ledger']}: {error}")
    try:
        directory = Path(record['workspace']) / '.lat/v2/watch' / lat_watch.name(record['agent'])
        directory.mkdir(parents=True, exist_ok=True)
        with (directory / 'run.lock').open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                pass
            else:
                fcntl.flock(lock, fcntl.LOCK_UN)
                lat_watch.ensure_running(record)
    except (OSError, ValueError) as error:
        parts.append(f'Restart watch run manually: {error}')
    print(json.dumps(dict(hookSpecificOutput=dict(hookEventName='SessionStart',
                                                  additionalContext='\n'.join(parts))), ensure_ascii=False))


def legacy_session(client, sid, cwd, state):
    """Look in the shared checkout, older local records and the v1 workspace index."""
    from lat_ask import shared
    reports = Path(os.environ.get('LAT_REPORTS_DIR') or state / 'lat/reports')
    index = reports / f'{sid}.workspace.json'
    roots = []
    if cwd and Path(cwd).is_absolute():
        start = Path(cwd).resolve()
        roots.append(next((p for p in (start, *start.parents) if (p / '.git').exists()), start))
    try:
        entry = json.loads(index.read_text())
        if entry.get('client') == client and entry.get('session_id') == sid:
            roots.append(Path(entry['workspace']))
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    for root in roots:
        if not root.is_absolute():
            continue
        for folder in (shared(root), root / '.lat'):
            try:
                old = json.loads((folder / 'sessions' / f'{sid}.json').read_text())
            except FileNotFoundError:
                continue
            except (OSError, ValueError):
                return True  # Let v1 report a damaged recovery record.
            if not isinstance(old, dict):
                return True
            return old if (old.get('client'), old.get('session_id')) == (client, sid) else False
    return False


GIT_WORD = re.compile(r'(?<![\w./-])git(?![\w.-])')


def branch_drift(record, payload, path):
    """Before a git command, remind the controller once per drift when the main checkout is
    not on the integration branch; another controller may have switched it (#938)."""
    tool_input = payload.get('tool_input')
    command = tool_input.get('command') if isinstance(tool_input, dict) else None
    if (not isinstance(command, str) or not GIT_WORD.search(command)
            or re.search(r'\bgh\b.*\bissue\b', command, re.DOTALL)):
        return  # close_check may print its own hook output; one JSON object per hook.
    import lat_preauth
    main = lat_preauth.shared_lat_dir(record['workspace']).parent
    found = lat_preauth.integration_branch(lat_preauth.round_ledger(main, record['session_id']),
                                           lat_preauth.load_layers(main)[0])
    if not found:
        return
    branch, head = found[0], lat_preauth.git(main, 'rev-parse', '--short', 'HEAD')
    if not head:
        return  # Not a Git checkout, or no commit yet.
    current = lat_preauth.git(main, 'symbolic-ref', '--quiet', '--short', 'HEAD')
    marker = path.with_name(f'{path.stem}.branch-drift')
    if current == branch:
        marker.unlink(missing_ok=True)
        return
    now = current or f'a detached HEAD ({head})'
    try:
        if marker.read_text().strip() == now:
            return
    except FileNotFoundError:
        pass
    marker.write_text(now + '\n')
    print(json.dumps({'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'additionalContext': (
        f'LAT branch reminder: the main checkout {main} is on `{now}`, not the integration branch '
        f'`{branch}`. Another controller may have switched it. Find out who before merging; '
        '`preauth do --action merge` refuses to merge on another branch.')}}))


def hook(client):
    raw = sys.stdin.buffer.read()
    payload = json.loads(raw)
    if payload.get('hook_event_name') != 'Stop':
        return route(client, raw, payload)
    import lat_links
    path = session_path(client, payload.get('session_id'))
    marker = path.parents[1] / 'links' / path.name
    if lat_links.added(marker, payload):
        return  # The reply before it passed every check and was recorded.
    with redirect_stdout(io.StringIO()) as answer:
        code = route(client, raw, payload)
    output = answer.getvalue()
    if not code:
        try:
            needed = lat_links.line(client, payload, lambda: stop_workspace(client, payload, path), path.parents[1])
            output = lat_links.merge(output, needed, marker) if needed else output
        except Exception as error:  # noqa: BLE001 - a broken link check never holds the reply
            print(f'LAT ticket link check skipped: {error}', file=sys.stderr)
    print(output, end='')
    return code


def stop_workspace(client, payload, path):
    """The controller's workspace, else the project this session was opened in."""
    from lat_autostart import root
    try:
        record = json.loads(path.read_text())
    except FileNotFoundError:
        record = {}
    if record.get('status') != 'active':
        record = legacy_session(client, payload['session_id'], payload.get('cwd'), path.parents[2])
    if isinstance(record, dict) and record.get('workspace'):
        return record['workspace']
    return root(client == 'claude' and os.environ.get('CLAUDE_PROJECT_DIR') or payload.get('cwd'))


def route(client, raw, payload):
    sid = payload.get('session_id')
    path = session_path(client, sid)
    try:
        record = json.loads(path.read_text())
    except FileNotFoundError:
        record = {}
    if (record.get('version'), record.get('client'), record.get('session_id'),
            record.get('status')) != (2, client, sid, 'active'):
        import lat_autostart
        event = payload.get('hook_event_name')
        # Legacy hooks only ever saw Bash here; edits reach the router for the start guard (#933).
        legacy_edit = event == 'PreToolUse' and payload.get('tool_name', 'Bash') != 'Bash'
        # Legacy LAT predates agy and has no agy client, so agy sessions only use LAT 2 (#945).
        legacy_only = client != 'agy' and (path.parents[1] / 'legacy-only').exists()
        legacy = client != 'agy' and legacy_session(client, sid, payload.get('cwd'), path.parents[2])
        # An ended legacy controller ignores prompts, so `/lat` there starts a new one (#933).
        restart = (event == 'UserPromptSubmit' and lat_autostart.command(payload.get('prompt'))
                   and lat_autostart.user_facing(payload) and legacy is not True
                   and not (legacy and legacy.get('status') == 'active'))
        if (legacy or legacy_only) and not restart:
            if legacy_edit:
                return 0
            result = subprocess.run([sys.executable, LEGACY, 'hook', '--client', client], input=raw,
                                    stdout=subprocess.PIPE)
            print(result.stdout.decode(), end='')
            return result.returncode
        # A fresh session has no controller duties until activation; `/lat` activates it here.
        if event == 'UserPromptSubmit':
            return lat_autostart.prompt(client, payload, path, legacy_only)
        if event == 'PreToolUse':
            return lat_autostart.guard(client, payload, path)
        return
    if payload.get('hook_event_name') == 'SessionStart' and payload.get('source') in ('compact', 'resume'):
        # A resumed session may sit in a new Herdr pane; keep the board pointing at it.
        board_bind(client, sid, record['agent'], record['workspace'], hint=False)
        return recover(record)
    if payload.get('hook_event_name') == 'PreToolUse' and payload.get('tool_name', 'Bash') == 'Bash':
        from lat_close import close_check
        try:
            branch_drift(record, payload, path)
        except Exception as error:  # noqa: BLE001 - a reminder never blocks the command
            print(f'LAT branch reminder skipped: {error}', file=sys.stderr)
        return close_check(record, payload)
    if payload.get('hook_event_name') == 'Stop':
        try:
            reason = stop_reason(payload.get('last_assistant_message'), record, payload.get('stop_hook_active'))
        except (OSError, ValueError) as error:
            reason = str(error)
        if reason:
            print(json.dumps(dict(decision='block', reason=reason), ensure_ascii=False))


# Wording in a `NO REPLY:` summary line that asks the user to act (#813): `請…` opening a
# clause, alone or after a "now / next" adverb (elsewhere mid-clause `請你` is mostly a plan, as
# in 審完會請你確認), `告訴我` not yet happened, or waiting on you and not negated.
USER_REQUEST = re.compile(
    r'(?:^|[，。；：！？、,;:!?（(])\s*(?:現在|目前|下一步|接下來|另外|所以|因此|麻煩|也|先)?請(?:你|您|把|核准|回覆|確認|看過|看完|到|在(?!請)|先|有空|用手機)'
    r'|請告訴我|(?<![會已])告訴我'
    r'|(?<!沒有)(?<!沒)(?<!不需要)(?<!不需)(?<!不用)(?<!不必)(?<!無需)(?:等|待)[你您][^，。；,;]{0,6}?(?:看|確認|回覆|回答|答|核准|決定|選|處理|解鎖)')


def unannounced(summary, record):
    from lat_ask import fields, records
    announced = record.get('announced', {})
    named = set(re.findall(r'(?<![\w.-])(D[0-9]+)(?![\w-])', summary, re.ASCII))
    workspace = Path(record['workspace'])
    current = dict(records(workspace, record['session_id']))
    for path in (workspace / '.lat/v2/decisions').glob('*.md'):
        data = fields(path.read_text())
        if data.get('session') == record['session_id']:
            current.setdefault(path.stem, data)
    for key in current:
        if re.search(rf'(?<![\w.-]){re.escape(key)}(?![\w-]|\.\w)', summary, re.ASCII):
            named.add(key)
    for key in named:
        matches = re.findall(rf'(?<![\w.-]){re.escape(key)}(?![\w-]|\.\w)(?:[ \t]+(r\d+))?', summary, re.ASCII)
        data = current.get(key, {})
        if (not announced.get(key)
                or any((rev or data.get('version')) != announced[key] for rev in matches)
                or data.get('version') != announced[key]):
            return f'Announce the pending question first with DECIDE: {key} r<N>.'
    if USER_REQUEST.search(summary) and not any(current[key].get('status') == 'pending' for key in named):
        return 'Ask the user with DECIDE: <ID> r<N>, or name the previously announced pending question.'


def stop_reason(message, record, repeat):
    lines = message.rstrip().splitlines() if isinstance(message, str) else []
    tag, separator, summary = lines[-1].partition(':') if lines else ('', '', '')
    if not separator or tag not in ('DONE', 'DECIDE', 'NO REPLY'):
        return 'End the last nonblank line with a labeled report (DONE:, DECIDE: or NO REPLY:).'
    state = Path(record['workspace']) / '.lat/v2'
    if tag == 'DECIDE':
        reason = check_questions(state, record, summary, repeat, message)
    elif tag == 'NO REPLY':
        reason = check_wait(state, record) or unannounced(summary, record)
    else:
        with delivery(record) as reason:
            if reason:
                return reason
    if reason:
        return reason
    if tag in ('DECIDE', 'DONE') and not repeat:
        from lat_duty import duty_path
        if not duty_path(record['session_id']).is_file():
            return (f"Register the board duty with session duty --client {record['client']} "
                    f"--workspace {shlex.quote(record['workspace'])} --text TEXT --expected RESULT")
    if ask := sys.modules.get('lat_ask'):
        if reason := ask.stop_reason(message, record):
            return reason
    if tag == 'DECIDE':
        write(session_path(record['client'], record['session_id']), record)


def check_questions(state, record, summary, repeat, message):
    from lat_ask import fields
    from lat_consensus import is_spec
    announced = record.setdefault('announced', {})
    sid, workspace = record['session_id'], Path(record['workspace'])
    seen = set(record.get('sent', []))
    for item in re.split(r'[,，、]', summary):
        pair = re.fullmatch(r'([A-Za-z0-9_.-]+)[ \t]+(r[0-9]+)', item.strip())
        if not pair:
            return 'List every pending ID with its revision, e.g. DECIDE: D1 r1, D2 r2.'
        identifier, revision = pair.groups()
        ask = sys.modules.get('lat_ask')
        path = ask.decision(workspace, identifier) if ask else state.parent / 'decisions' / f'{identifier}.md'
        if not path.exists():
            path = state / 'decisions' / f'{identifier}.md'
        try:
            header = path.read_text().split('\n## ', 1)[0]
        except FileNotFoundError:
            header = ''
        data = fields(header)
        if (data.get('status'), data.get('session'), data.get('version')) != ('pending', sid, revision):
            return f'Check {identifier} {revision} against this session’s pending records in {path.parent}.'
        if data.get('kind') == 'help' and not data.get('tried', '').strip():
            return f'Add - tried: <steps and result> to {identifier} before asking for help.'
        if is_spec(data):
            receipts = re.findall(r'^- consensus:.*$', header, re.M | re.I)
            receipt = len(receipts) == 1 and re.fullmatch(r'- consensus: (v[1-9][0-9]*) [0-9a-f]{64}', receipts[0])
            if not receipt:
                return f'Run consensus --spec FILE --decisions {path.parent} --decision-id {identifier}.'
            if set(re.findall(r'共識 (v[1-9][0-9]*)(?![0-9A-Za-z_])', message)) != {receipt[1]}:
                return f'Include only 共識 {receipt[1]} in the message for {identifier}.'
        if preauth := sys.modules.get('lat_preauth'):
            sent = identifier in seen or bool(ask and ask.sent(workspace, sid, identifier))
            block, warning = preauth.recheck(path, workspace, sid, sent)
            if block and not repeat:
                return block
            if block:
                print(block, file=sys.stderr)
            if warning:
                print(warning, file=sys.stderr)
        seen.add(identifier)
        announced[identifier] = revision
    record['sent'] = sorted(seen)


def check_wait(state, record):
    path = state / 'watch/waits' / f"{record['client']}-{record['session_id']}.json"
    try:
        wait = json.loads(path.read_text())
    except (FileNotFoundError, ValueError):
        wait = None
    if isinstance(wait, dict) and wait.get('active') is True:
        kind, due = wait.get('kind'), wait.get('due_at')
        if kind == 'alarm' and isinstance(due, (int, float)) and due > time.time():
            return
        if kind in ('agent', 'decision') and isinstance(wait.get('target'), str) and wait['target'].strip():
            return
    return 'Declare an active agent or decision wait or a future alarm before NO REPLY:.'


def lat_handler(handler):
    if handler.get('type') != 'command':
        return False
    try:
        words = shlex.split(handler.get('command', ''))
    except ValueError:
        return False
    if len(words) < 6 or words[:4] != ['uv', 'run', '--no-project', 'python']:
        return False
    name, action = Path(words[4]).name, words[5:]
    if action[-2:] in (['--client', 'claude'], ['--client', 'codex']):
        action = action[:-2]
    return (name in ('lat-session.py', 'codex-lat-session.py') and action == ['hook']
            or name == 'lat.py' and action == ['session', 'hook'])


def install(args):
    if args.client == 'agy':
        raise ValueError('Install agy hooks with host-guard/scripts/agy-hook.py install')
    if not LEGACY.is_file():
        raise ValueError(f'Install legacy LAT at {LEGACY} before enabling the router')
    path = (args.codex_home / 'hooks.json' if args.client == 'codex'
            else args.claude_settings).expanduser()
    original = path.read_bytes() if path.exists() else None
    config = json.loads(original) if original is not None else {}
    hooks = config.setdefault('hooks', {})
    command = shlex.join(['uv', 'run', '--no-project', 'python', str(Path(__file__).resolve().with_name("lat.py")),
                          'session', 'hook', '--client', args.client])
    for event, matcher in EVENTS.items():
        groups = hooks.setdefault(event, [])
        owned = [(g, h) for g in groups for h in g['hooks'] if lat_handler(h)]
        if len(owned) > 1:
            raise ValueError(f'Remove duplicate LAT handlers from {event} in {path} and retry')
        if owned:
            group, handler = owned[0]
            if group.get('matcher') == 'Bash' and event == 'PreToolUse':
                # Before #933 only Bash went through the router; leave other handlers on Bash.
                if len(group['hooks']) > 1:
                    group['hooks'].remove(handler)
                    group = dict(matcher=matcher, hooks=[handler])
                    groups.append(group)
                group['matcher'] = matcher
            if group.get('matcher') != matcher:
                raise ValueError(f'Check the LAT matcher for {event} in {path} and retry')
            handler['command'] = command
        else:
            group = dict(hooks=[dict(type='command', command=command)])
            if matcher:
                group['matcher'] = matcher
            groups.append(group)
    if (path.read_bytes() if path.exists() else None) != original:
        raise ValueError(f'{path} changed during setup. Inspect it and retry')
    if original is None or config != json.loads(original):
        write(path, config)
    print(f'Check the router in /hooks after restarting {args.client}')


def register(groups):
    actions = groups.add_parser('session', help='activate, deactivate, hook, install').add_subparsers(
        dest='action', required=True)
    start = actions.add_parser('activate', help='Enable LAT 2 for the current client session')
    start.add_argument('--workspace', type=Path, default=Path.cwd())
    start.add_argument('--integration-branch')
    start.add_argument('--duty-text')
    start.add_argument('--duty-expected')
    start.add_argument('--legacy', action='store_true', help='Activate legacy LAT instead (as /lat-legacy does)')
    duty = actions.add_parser('duty', help='Update the active controller’s board duty')
    duty.add_argument('--workspace', type=Path, default=Path.cwd())
    duty.add_argument('--text', required=True)
    duty.add_argument('--expected', required=True)
    stop = actions.add_parser('deactivate', help='End this activation')
    stop.add_argument('--force-unfinished', action='store_true')
    stop.add_argument('--reason')
    actions.add_parser('hook', help='Route a client hook payload from stdin')
    setup = actions.add_parser('install', help='Replace legacy hook commands with the router')
    setup.add_argument('--codex-home', type=Path, default=os.environ.get('CODEX_HOME', '~/.codex'))
    setup.add_argument('--claude-settings', type=Path, default='~/.claude/settings.json')
    for action in actions.choices.values():
        action.add_argument('--client', choices=CLIENTS, default='codex')
        action.set_defaults(func=session)
